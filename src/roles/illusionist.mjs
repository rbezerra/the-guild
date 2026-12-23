import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureFreshContextPack } from "../core/context-pack.mjs";
import {
  archiveAndRollback,
  assertUnchangedRepo,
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
import { addUsage, summarizeUsageForScope } from "../core/usage.mjs";
import {
  DEFAULT_RETRY_LIMITS,
  DEFAULT_TIMEOUTS_SEC,
  findUnresolvedCheckpoints,
  validateMarkdownArtifact,
} from "../core/validators.mjs";

/**
 * @param {string} status
 * @returns {"PAUSED_QUOTA" | "BLOCKED_DM"}
 */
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

function isSubstepCompleted(questDir, record) {
  if (!record || typeof record.path !== "string" || typeof record.sha256 !== "string") {
    return false;
  }
  const absPath = path.join(questDir, record.path);
  if (!fs.existsSync(absPath)) {
    return false;
  }
  try {
    return computeSha256(absPath) === record.sha256;
  } catch {
    return false;
  }
}

function chooseSafeFence(text) {
  const matches = String(text ?? "").match(/`{3,}/g);
  let maxLen = 2;
  if (matches) {
    for (const m of matches) {
      if (m.length > maxLen) {
        maxLen = m.length;
      }
    }
  }
  return "`".repeat(Math.max(3, maxLen + 1));
}

function resolveDesignFeedback(questDir, rev, callerFeedback) {
  if (typeof callerFeedback === "string" && callerFeedback.trim().length > 0) {
    return callerFeedback.trim();
  }

  const revNum = Number(rev);
  if (Number.isInteger(revNum) && revNum > 1) {
    const diffPath = path.join(questDir, "artifacts", "design-diff.patch");
    if (fs.existsSync(diffPath)) {
      const diffText = fs.readFileSync(diffPath, "utf8").replace(/\r\n/g, "\n").trim();
      if (diffText.length > 0) {
        const sections = [];
        const diffFence = chooseSafeFence(diffText);
        sections.push(
          "Apply the Dungeon Master's visual design edits below while keeping untouched sections consistent with the specification:",
          "",
          "### Unified Diff (`artifacts/design-diff.patch`)",
          `${diffFence}diff`,
          diffText,
          diffFence
        );

        const prevDesignPath = path.join(questDir, "artifacts", `design-rev-${revNum - 1}.md`);
        if (fs.existsSync(prevDesignPath)) {
          const prevDesign = fs.readFileSync(prevDesignPath, "utf8").replace(/\r\n/g, "\n").trim();
          if (prevDesign.length > 0) {
            const mdFence = chooseSafeFence(prevDesign);
            sections.push(
              "",
              `### DM-Edited Visual Spec (Revision ${revNum - 1})`,
              `${mdFence}markdown`,
              prevDesign,
              mdFence
            );
          }
        }
        return sections.join("\n");
      }
    }
  }

  return "None (initial visual specification).";
}

function buildArchiveDirPath(questDir, rev) {
  const baseName = `aborted-DESIGNING-rev${rev}-${Date.now()}`;
  let candidate = path.join(questDir, "artifacts", baseName);
  if (fs.existsSync(candidate)) {
    candidate = path.join(
      questDir,
      "artifacts",
      `${baseName}-${crypto.randomBytes(2).toString("hex")}`
    );
  }
  return candidate;
}

/**
 * Execute the opt-in read-only Illusionist UI/UX design stage (`DESIGNING`),
 * producing validated `design.md` and `design.baseline.md` artifacts inside `questDir`
 * with defense-in-depth read-only repository enforcement, bounded Markdown retries,
 * SHA-256 sub-step checkpointing, and `illusionist_completed` chronicle emission.
 *
 * @param {object} params
 * @returns {Promise<
 *   | { ok: true, state: object, designPath: string, baselinePath: string, designMarkdown: string, unresolvedCheckpoints: string[], durationMs?: number, skipped?: boolean, usage: object | null, taskBreakdown: Record<string, object> }
 *   | { ok: false, pauseOrBlock: "PAUSED_QUOTA" | "BLOCKED_DM", reason: string, state: object, archivedDir?: string }
 * >}
 */
export async function runIllusionistDesign({
  guildRoot,
  questDir,
  state,
  manifest,
  repoPath,
  gitGlobalArgs = [],
  designFeedback = "",
  invokeAdapter,
  secretValues = [],
  persistState,
  recordEvent,
  onProgress = null,
}) {
  if (typeof invokeAdapter !== "function") {
    throw new TypeError("runIllusionistDesign requires an invokeAdapter callback.");
  }

  const persist = typeof persistState === "function"
    ? async (nextState) => persistState(nextState)
    : async (nextState) => writeState(questDir, nextState);

  const emitEvent = typeof recordEvent === "function"
    ? async (event) => recordEvent(event)
    : async (event) => appendEvent(questDir, event, secretValues);

  const rev = String(state.specRevision ?? 1);
  if (!state.substeps || typeof state.substeps !== "object") {
    state.substeps = {};
  }
  if (!state.substeps[rev] || typeof state.substeps[rev] !== "object") {
    state.substeps[rev] = { lenses: {} };
  }

  const specPath = path.join(questDir, "spec.md");
  if (!fs.existsSync(specPath)) {
    return {
      ok: false,
      pauseOrBlock: "BLOCKED_DM",
      reason: "Missing spec.md in quest directory; cannot run Illusionist design stage.",
      state,
    };
  }

  const stepId = rev === "1" ? "illusionist" : `illusionist-rev${rev}`;
  const designPath = path.join(questDir, "design.md");
  const baselinePath = path.join(questDir, "design.baseline.md");
  if (
    isSubstepCompleted(questDir, state.substeps[rev].illusionist) &&
    fs.existsSync(designPath) &&
    fs.existsSync(baselinePath)
  ) {
    safeNotify(
      onProgress,
      {
        type: "step_completed",
        persona: "illusionist",
        stage: "DESIGNING",
        step: stepId,
        label: "Conjured design.md",
        detail: `rev ${rev}`,
        cached: true,
      },
      secretValues
    );
    const existingDesign = fs.readFileSync(designPath, "utf8").replace(/\r\n/g, "\n");
    const scope = summarizeUsageForScope(state.tokenUsage, {
      persona: "illusionist",
      revision: Number(rev),
    });
    return {
      ok: true,
      state,
      designPath,
      baselinePath,
      designMarkdown: existingDesign,
      unresolvedCheckpoints: findUnresolvedCheckpoints(existingDesign),
      durationMs: undefined,
      skipped: true,
      usage: scope.usage,
      taskBreakdown: scope.byTask,
    };
  }

  const specText = fs.readFileSync(specPath, "utf8").replace(/\r\n/g, "\n");
  const contextPackInfo = await ensureFreshContextPack(
    questDir,
    repoPath,
    manifest,
    state.issueSnapshot,
    secretValues
  );
  const contextPackText = fs.readFileSync(contextPackInfo.absPath, "utf8").replace(/\r\n/g, "\n");
  const effectiveFeedback = resolveDesignFeedback(questDir, rev, designFeedback);

  const gitOpts = { guildRoot, gitGlobalArgs, secretValues };
  const expectedHeadSha = await getHeadSha(repoPath, gitOpts);
  const preIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);

  const timeoutMs = (manifest?.timeoutsSec?.illusionist ?? DEFAULT_TIMEOUTS_SEC.illusionist) * 1000;
  const retryLimit =
    (manifest?.retryLimits?.illusionist ?? DEFAULT_RETRY_LIMITS.illusionist) +
    (state.grantedRetries?.illusionist ?? 0);

  const templatePath = path.join(guildRoot, "prompts", "roles", "illusionist.md");
  const startLabel = Number(rev) > 1 ? "Revising design.md" : "Conjuring design.md";
  safeNotify(
    onProgress,
    {
      type: "step_started",
      persona: "illusionist",
      stage: "DESIGNING",
      step: stepId,
      label: startLabel,
      detail: `rev ${rev}`,
    },
    secretValues
  );
  let validationFeedback = "";
  let stepUsage = null;

  while (true) {
    let promptBody = renderPromptTemplate(templatePath, {
      REPO_SLUG: state.repoSlug,
      ISSUE_NUMBER: String(state.issueSnapshot?.number ?? ""),
      ISSUE_TITLE: String(state.issueSnapshot?.title ?? ""),
      SPEC_MD: specText,
      CONTEXT_PACK: contextPackText,
      DESIGN_FEEDBACK: effectiveFeedback,
    });
    if (validationFeedback) {
      promptBody = `${promptBody.trimEnd()}\n\n${validationFeedback}\n`;
    }
    const redactedPrompt = redact(promptBody, secretValues);
    const promptArtifact = writeArtifact(questDir, `logs/prompt-${stepId}.md`, redactedPrompt);

    let adapterRes;
    let adapterErr = null;
    try {
      adapterRes = await invokeAdapter({
        role: "illusionist",
        promptFile: promptArtifact.absPath,
        cwd: repoPath,
        permissionMode: "read_only",
        timeoutMs,
        stage: "DESIGNING",
        revision: Number(rev),
        step: stepId,
      });
    } catch (err) {
      adapterErr = err;
    }

    stepUsage = addUsage(stepUsage, adapterRes?.usage);
    const singleUsage = adapterRes?.usage;
    const model = adapterRes?.resolvedModel ?? null;
    const effort = adapterRes?.resolvedEffort ?? null;

    // Unconditional defense-in-depth read-only boundary check (runs even if adapter threw or failed)
    try {
      await assertUnchangedRepo(repoPath, expectedHeadSha, { ...gitOpts, preIgnoredSet });
    } catch (mutationErr) {
      const archiveDir = buildArchiveDirPath(questDir, rev);
      try {
        await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);
      } catch {
        // Best-effort rollback if repo mutation check failed
      }
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "DESIGNING",
        toState: "DESIGNING",
        stage: "DESIGNING",
        actor: "illusionist",
        adapter: state.adapter ?? null,
        step: stepId,
        attempt: Number(rev),
        status: "rollback",
        model,
        effort,
        durationMs: adapterRes?.durationMs ?? 0,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        ...(singleUsage ? { usage: singleUsage } : {}),
        summary: mutationErr.message,
      });
      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "illusionist",
          stage: "DESIGNING",
          step: stepId,
          label: startLabel,
          summary: mutationErr.message,
          durationMs: adapterRes?.durationMs ?? 0,
          ...(singleUsage ? { usage: singleUsage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
        },
        secretValues
      );
      return {
        ok: false,
        pauseOrBlock: "BLOCKED_DM",
        reason: mutationErr.message,
        archivedDir: archiveDir,
        state,
      };
    }

    if (adapterErr) {
      const reason = `illusionist adapter invocation threw an error during ${stepId}: ${adapterErr?.message || String(adapterErr)}`;
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "DESIGNING",
        toState: "DESIGNING",
        stage: "DESIGNING",
        actor: "illusionist",
        adapter: state.adapter ?? null,
        step: stepId,
        attempt: Number(rev),
        status: "crash",
        model: null,
        effort: null,
        durationMs: 0,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        summary: reason,
      });
      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "illusionist",
          stage: "DESIGNING",
          step: stepId,
          label: startLabel,
          summary: reason,
          ...(stepUsage ? { stepUsage } : {}),
        },
        secretValues
      );
      return {
        ok: false,
        pauseOrBlock: "BLOCKED_DM",
        reason,
        state,
      };
    }

    if (!adapterRes || adapterRes.status !== "ok") {
      const status = adapterRes?.status ?? "crash";
      const detail = adapterRes?.error ? `: ${adapterRes.error}` : "";
      const reason = `illusionist step "${stepId}" failed with adapter status "${status}"${detail}`;
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "DESIGNING",
        toState: "DESIGNING",
        stage: "DESIGNING",
        actor: "illusionist",
        adapter: state.adapter ?? null,
        step: stepId,
        attempt: Number(rev),
        status,
        model,
        effort,
        durationMs: adapterRes?.durationMs ?? 0,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        ...(singleUsage ? { usage: singleUsage } : {}),
        summary: reason,
      });
      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "illusionist",
          stage: "DESIGNING",
          step: stepId,
          label: startLabel,
          summary: reason,
          durationMs: adapterRes?.durationMs,
          ...(singleUsage ? { usage: singleUsage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
        },
        secretValues
      );
      return {
        ok: false,
        pauseOrBlock: mapAdapterFailureToPauseOrBlock(status),
        reason,
        state,
      };
    }

    const validation = validateMarkdownArtifact(adapterRes.resultText);
    if (validation.ok) {
      const cleanMarkdown = redact(validation.markdown, secretValues);
      const designWritten = writeArtifact(questDir, "design.md", cleanMarkdown);
      const baselineWritten = writeArtifact(questDir, "design.baseline.md", cleanMarkdown);

      state.substeps[rev].illusionist = {
        path: designWritten.path,
        sha256: designWritten.sha256,
      };
      state.updatedAt = new Date().toISOString();
      await persist(state);

      await emitEvent({
        questId: state.questId,
        eventType: "illusionist_completed",
        fromState: "DESIGNING",
        toState: "AWAITING_SPEC_APPROVAL",
        actor: "illusionist",
        adapter: state.adapter ?? null,
        step: stepId,
        attempt: Number(rev),
        status: "ok",
        model,
        effort,
        durationMs: adapterRes.durationMs ?? 0,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        ...(singleUsage ? { usage: singleUsage } : {}),
        summary: `Generated visual design spec (revision ${rev})`,
        artifactRefs: [{ name: "design", path: designWritten.path, sha256: designWritten.sha256 }],
      });

      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "illusionist",
          stage: "DESIGNING",
          step: stepId,
          label: "Conjured design.md",
          detail: `rev ${rev}`,
          durationMs: adapterRes.durationMs ?? 0,
          ...(singleUsage ? { usage: singleUsage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
        },
        secretValues
      );

      const scope = summarizeUsageForScope(state.tokenUsage, {
        persona: "illusionist",
        revision: Number(rev),
      });

      return {
        ok: true,
        state,
        designPath: designWritten.absPath,
        baselinePath: baselineWritten.absPath,
        designMarkdown: cleanMarkdown,
        unresolvedCheckpoints: findUnresolvedCheckpoints(cleanMarkdown),
        durationMs: adapterRes.durationMs ?? 0,
        usage: scope.usage,
        taskBreakdown: scope.byTask,
      };
    }

    if (!state.retryCounts || typeof state.retryCounts !== "object") {
      state.retryCounts = {
        spec: 0,
        illusionist: 0,
        gauntlet: 0,
        paladin: 0,
        artificerAttempts: 0,
      };
    }
    const nextRetryCount = (state.retryCounts.illusionist ?? 0) + 1;
    state.retryCounts.illusionist = nextRetryCount;
    state.updatedAt = new Date().toISOString();

    const invalidRaw = redact(String(adapterRes.resultText ?? ""), secretValues);
    writeArtifact(questDir, `logs/invalid-${stepId}-retry${nextRetryCount}.txt`, invalidRaw);
    await persist(state);

    const errorSummary = validation.errors.join("; ");
    const isCapExhausted = nextRetryCount >= retryLimit;
    const failSummary = isCapExhausted
      ? `Markdown validation failed in "${stepId}" (${errorSummary}); illusionist retry limit (${retryLimit}) reached.`
      : `Markdown validation failed in "${stepId}" (${errorSummary}); retry ${nextRetryCount}/${retryLimit}.`;

    await emitEvent({
      questId: state.questId,
      eventType: "invocation_failed",
      fromState: "DESIGNING",
      toState: "DESIGNING",
      stage: "DESIGNING",
      actor: "illusionist",
      adapter: state.adapter ?? null,
      step: stepId,
      attempt: Number(rev),
      status: "invalid_markdown",
      model,
      effort,
      durationMs: adapterRes.durationMs ?? 0,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: expectedHeadSha,
      ...(singleUsage ? { usage: singleUsage } : {}),
      summary: failSummary,
    });

    if (isCapExhausted) {
      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "illusionist",
          stage: "DESIGNING",
          step: stepId,
          label: startLabel,
          summary: failSummary,
          durationMs: adapterRes.durationMs ?? 0,
          ...(singleUsage ? { usage: singleUsage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
        },
        secretValues
      );
      return {
        ok: false,
        pauseOrBlock: "BLOCKED_DM",
        reason: failSummary,
        state,
      };
    }

    safeNotify(
      onProgress,
      {
        type: "step_retry",
        persona: "illusionist",
        stage: "DESIGNING",
        step: stepId,
        label: startLabel,
        detail: `Markdown retry ${nextRetryCount}/${retryLimit}`,
        retryAttempt: nextRetryCount,
        retryMax: retryLimit,
        durationMs: adapterRes.durationMs ?? 0,
        ...(singleUsage ? { usage: singleUsage } : {}),
        ...(stepUsage ? { stepUsage } : {}),
      },
      secretValues
    );

    validationFeedback = [
      "## Previous Output Validation Failure",
      `Your previous output was rejected because: ${errorSummary}`,
      "Return ONLY valid raw Markdown starting with a `# ` top-level heading and containing at least 40 non-whitespace characters.",
    ].join("\n");
  }
}
