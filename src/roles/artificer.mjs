import fs from "node:fs";
import path from "node:path";
import { ensureFreshContextPack } from "../core/context-pack.mjs";
import {
  archiveAndRollback,
  auditWriteChanges,
  createCheckpointCommit,
  getHeadSha,
  snapshotIgnoredFiles,
} from "../core/git.mjs";
import { safeNotify } from "../core/progress.mjs";
import { redact } from "../core/redactor.mjs";
import {
  appendEvent,
  computeSha256,
  writeArtifact,
  writeState,
} from "../core/store.mjs";
import { DEFAULT_RETRY_LIMITS, DEFAULT_TIMEOUTS_SEC } from "../core/validators.mjs";

function mapAdapterFailureToPauseOrBlock(status) {
  if (status === "quota_exhausted" || status === "rate_limited") {
    return "PAUSED_QUOTA";
  }
  return "BLOCKED_DM";
}

function renderPromptTemplate(templatePath, vars) {
  let content = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n");
  for (const [key, value] of Object.entries(vars)) {
    const token = `{{${key}}}`;
    const replacement = value === null || value === undefined ? "" : String(value);
    content = content.split(token).join(replacement);
  }
  return content;
}

/**
 * Execute a single sandboxed Artificer implementation attempt:
 * refresh context pack, snapshot ignored files, invoke workspace_write adapter,
 * audit working tree/commit/secret invariants, and either create a checkpoint commit
 * or archive & rollback safely.
 *
 * @param {object} params
 * @returns {Promise<
 *   | { ok: true, attempt: number, checkpointSha: string, patchPath: string, filesChanged: string[], modifiedPreexistingTests: string[] }
 *   | { ok: false, pauseOrBlock?: "PAUSED_QUOTA" | "BLOCKED_DM", reason: string, zeroDiff?: boolean, archivedDir?: string, attempt: number }
 * >}
 */
export async function runArtificerAttempt({
  guildRoot,
  questDir,
  state,
  manifest,
  repoPath,
  gitGlobalArgs = [],
  feedback = "",
  invokeAdapter,
  secretValues = [],
  persistState,
  recordEvent,
  onProgress = null,
  onWarning = null,
}) {
  if (typeof invokeAdapter !== "function") {
    throw new TypeError("runArtificerAttempt requires an invokeAdapter callback.");
  }

  const persist = typeof persistState === "function"
    ? async (nextState) => persistState(nextState)
    : async (nextState) => writeState(questDir, nextState);

  const emitEvent = typeof recordEvent === "function"
    ? async (event) => recordEvent(event)
    : async (event) => appendEvent(questDir, event, secretValues);

  const gitOpts = { guildRoot, gitGlobalArgs, secretValues };
  const attempt = (state.retryCounts?.artificerAttempts ?? 0) + 1;
  const expectedHeadSha = state.lastCheckpointSha || (await getHeadSha(repoPath, gitOpts));

  safeNotify(
    onProgress,
    {
      type: "step_started",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: `artificer-${attempt}`,
      label: `Forging attempt #${attempt}`,
      detail:
        typeof feedback === "string" && feedback.trim().length > 0
          ? "Addressing prior feedback"
          : "Implementing spec + tests",
      attempt,
    },
    secretValues
  );

  await emitEvent({
    questId: state.questId,
    eventType: "attempt_started",
    fromState: "IMPLEMENTING",
    toState: "IMPLEMENTING",
    actor: "guild",
    adapter: state.adapter ?? null,
    attempt,
    status: "started",
    durationMs: 0,
    gitShaBefore: expectedHeadSha,
    gitShaAfter: expectedHeadSha,
    summary: `Starting Artificer attempt ${attempt}`,
    artifactRefs: [],
  });

  const contextPackInfo = await ensureFreshContextPack(
    questDir,
    repoPath,
    manifest,
    state.issueSnapshot,
    secretValues
  );
  const contextPackText = fs.readFileSync(contextPackInfo.absPath, "utf8").replace(/\r\n/g, "\n");
  const specText = fs.readFileSync(path.join(questDir, "spec.md"), "utf8").replace(/\r\n/g, "\n");
  const designPath = path.join(questDir, "design.md");
  const designText = fs.existsSync(designPath)
    ? fs.readFileSync(designPath, "utf8").replace(/\r\n/g, "\n")
    : "None (Illusionist stage was not enabled for this quest).";

  const preIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);

  const feedbackText =
    typeof feedback === "string" && feedback.trim().length > 0
      ? feedback.trim()
      : "None (initial implementation attempt).";

  const assembledPrompt = renderPromptTemplate(
    path.join(guildRoot, "prompts", "roles", "artificer.md"),
    {
      REPO_SLUG: state.repoSlug,
      ATTEMPT: String(attempt),
      BRANCH_NAME: state.branchName,
      SPEC_MD: specText,
      DESIGN_MD: designText,
      CONTEXT_PACK: contextPackText,
      FEEDBACK: feedbackText,
    }
  );
  const promptArtifact = writeArtifact(
    questDir,
    `logs/prompt-artificer-${attempt}.md`,
    redact(assembledPrompt, secretValues)
  );

  const timeoutMs = (manifest?.timeoutsSec?.artificer ?? DEFAULT_TIMEOUTS_SEC.artificer) * 1000;
  let adapterRes;
  let adapterErr = null;
  try {
    adapterRes = await invokeAdapter({
      role: "artificer",
      promptFile: promptArtifact.absPath,
      cwd: repoPath,
      permissionMode: "workspace_write",
      model: state.model ?? undefined,
      effort: state.effort ?? undefined,
      timeoutMs,
      step: `artificer-${attempt}`,
    });
  } catch (err) {
    adapterErr = err;
  }

  let summaryText = "";
  if (adapterRes?.resultText !== undefined) {
    const prose = redact(String(adapterRes.resultText || ""), secretValues);
    summaryText = prose;
    if (prose.trim().length > 0) {
      writeArtifact(questDir, `artifacts/artificer-attempt-${attempt}.md`, prose);
    }
  }

  if (adapterErr || !adapterRes || adapterRes.status !== "ok") {
    const status = adapterErr ? "crash" : (adapterRes?.status ?? "crash");
    const reason = adapterErr
      ? `Artificer attempt ${attempt} adapter threw: ${adapterErr.message}`
      : `Artificer attempt ${attempt} failed with status "${status}"${adapterRes?.error ? `: ${adapterRes.error}` : ""}`;

    const archiveDir = path.join(questDir, "artifacts", `aborted-IMPLEMENTING-${attempt}`);
    await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);

    safeNotify(
      onProgress,
      {
        type: "step_failed",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step: `artificer-${attempt}`,
        label: `Attempt #${attempt}`,
        summary: reason,
        durationMs: adapterRes?.durationMs,
        attempt,
      },
      secretValues
    );

    return {
      ok: false,
      attempt,
      pauseOrBlock: mapAdapterFailureToPauseOrBlock(status),
      reason,
      archivedDir: archiveDir,
    };
  }

  let auditResult;
  try {
    auditResult = await auditWriteChanges(
      repoPath,
      state.baseSha,
      expectedHeadSha,
      manifest?.protectedPaths ?? [],
      manifest?.testFilePatterns ?? [],
      preIgnoredSet,
      gitOpts
    );
  } catch (auditErr) {
    if (auditErr?.code === "ZERO_DIFF") {
      if (!state.retryCounts || typeof state.retryCounts !== "object") {
        state.retryCounts = { spec: 0, illusionist: 0, gauntlet: 0, paladin: 0, artificerAttempts: 0 };
      }
      state.retryCounts.artificerAttempts = attempt;
      state.updatedAt = new Date().toISOString();
      await persist(state);

      const diagnostic = `Warning: Artificer attempt ${attempt} produced zero file changes.`;
      writeArtifact(questDir, `logs/artificer-zero-diff-${attempt}.log`, `${diagnostic}\n`);
      if (typeof onWarning === "function") {
        onWarning(diagnostic, "stderr");
      } else {
        process.stderr.write(`${diagnostic}\n`);
      }

      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "artificer",
          stage: "IMPLEMENTING",
          step: `artificer-${attempt}`,
          label: `Attempt #${attempt} (zero diff)`,
          summary: auditErr.message,
          durationMs: adapterRes.durationMs ?? 0,
          attempt,
        },
        secretValues
      );

      const maxAttempts =
        (manifest?.retryLimits?.maxArtificerAttempts ?? DEFAULT_RETRY_LIMITS.maxArtificerAttempts) +
        (state.grantedRetries?.artificerAttempts ?? 0);

      return {
        ok: false,
        attempt,
        zeroDiff: true,
        ...(attempt >= maxAttempts ? { pauseOrBlock: "BLOCKED_DM" } : {}),
        reason: auditErr.message,
      };
    }

    const archiveDir = path.join(questDir, "artifacts", `aborted-IMPLEMENTING-${attempt}`);
    await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);
    safeNotify(
      onProgress,
      {
        type: "step_failed",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step: `artificer-${attempt}`,
        label: `Attempt #${attempt}`,
        summary: auditErr.message,
        durationMs: adapterRes.durationMs ?? 0,
        attempt,
      },
      secretValues
    );
    return {
      ok: false,
      attempt,
      pauseOrBlock: "BLOCKED_DM",
      reason: auditErr.message,
      archivedDir: archiveDir,
    };
  }

  const patchRelPath = `artifacts/attempt-${attempt}.patch`;
  const patchAbsPath = path.join(questDir, patchRelPath);
  const { sha: checkpointSha } = await createCheckpointCommit(
    repoPath,
    attempt,
    patchAbsPath,
    gitOpts
  );

  if (!state.retryCounts || typeof state.retryCounts !== "object") {
    state.retryCounts = { spec: 0, illusionist: 0, gauntlet: 0, paladin: 0, artificerAttempts: 0 };
  }
  state.lastCheckpointSha = checkpointSha;
  state.retryCounts.artificerAttempts = attempt;
  state.updatedAt = new Date().toISOString();
  await persist(state);

  const patchSha256 = computeSha256(patchAbsPath);
  await emitEvent({
    questId: state.questId,
    eventType: "attempt_checkpointed",
    fromState: "IMPLEMENTING",
    toState: "GAUNTLET",
    actor: "artificer",
    adapter: state.adapter ?? null,
    attempt,
    status: "ok",
    durationMs: adapterRes.durationMs ?? 0,
    gitShaBefore: expectedHeadSha,
    gitShaAfter: checkpointSha,
    summary: `Checkpointed Artificer attempt ${attempt} (${auditResult.filesChanged.length} file(s) changed)`,
    artifactRefs: [{ name: `attempt_${attempt}_patch`, path: patchRelPath, sha256: patchSha256 }],
  });

  safeNotify(
    onProgress,
    {
      type: "step_completed",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: `artificer-${attempt}`,
      label: `Checkpointed attempt #${attempt} (${auditResult.filesChanged.length} file(s))`,
      durationMs: adapterRes.durationMs ?? 0,
      attempt,
    },
    secretValues
  );

  return {
    ok: true,
    attempt,
    checkpointSha,
    patchPath: patchAbsPath,
    filesChanged: auditResult.filesChanged,
    modifiedPreexistingTests: auditResult.modifiedPreexistingTests,
    summaryText,
    durationMs: adapterRes.durationMs ?? 0,
  };
}
