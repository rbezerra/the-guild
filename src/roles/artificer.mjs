import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/index.mjs";
import { resolveRoleModelEffort } from "../config/manifest.mjs";
import { ensureFreshContextPack } from "../core/context-pack.mjs";
import {
  applyWorktreeChanges,
  archiveAndRollback,
  assertUnchangedRepo,
  auditWriteChanges,
  createCheckpointCommit,
  createWorktree,
  getDiffStat,
  getHeadSha,
  listChangedFiles,
  listModifiedPreexistingTests,
  removeWorktree,
  snapshotIgnoredFiles,
  writeRangePatch,
} from "../core/git.mjs";
import { ensureRuntimeDirs } from "../core/process.mjs";
import { safeNotify } from "../core/progress.mjs";
import { redact } from "../core/redactor.mjs";
import {
  appendEventSerialized,
  computeSha256,
  computeStringSha256,
  withRepoGitLock,
  writeArtifact,
  writeStateSerialized,
} from "../core/store.mjs";
import { addUsage, summarizeUsageForScope } from "../core/usage.mjs";
import {
  DEFAULT_ARTIFICER_PARALLEL,
  DEFAULT_RETRY_LIMITS,
  DEFAULT_TIMEOUTS_SEC,
  estimateSpecTargetFiles,
  extractSpecSections,
  getEffectiveProtectedPaths,
  validateWavePlan,
} from "../core/validators.mjs";

const SECURITY_AUDIT_CODES = new Set([
  "PROTECTED_PATH_VIOLATION",
  "SECRET_FILE_VIOLATION",
  "UNAUTHORIZED_COMMIT",
  "OWNED_PATH_VIOLATION",
]);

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

function ensureRetryCounts(state) {
  if (!state.retryCounts || typeof state.retryCounts !== "object") {
    state.retryCounts = {
      spec: 0,
      illusionist: 0,
      gauntlet: 0,
      paladin: 0,
      artificerAttempts: 0,
    };
  }
}

function formatCompletedWavesSummary(artificerState) {
  const wavesObj = artificerState?.waves;
  if (!wavesObj || typeof wavesObj !== "object") {
    return "None (this is the first wave).";
  }
  const completed = Object.values(wavesObj)
    .filter((w) => w && (w.status === "completed" || w.status === "noop"))
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (completed.length === 0) {
    return "None (this is the first wave).";
  }

  const lines = [
    "Note: All files created or modified by the completed prior waves below already exist on disk in your current working directory (`cwd`), even if they do not appear in the pre-Wave-1 `context-pack.md` file tree.",
    "",
  ];
  for (const w of completed) {
    const filesList =
      Array.isArray(w.filesChanged) && w.filesChanged.length > 0
        ? w.filesChanged.map((f) => `\`${f}\``).join(", ")
        : "_none (noop)_";
    lines.push(`- **Wave ${w.index} (${w.name}, ${w.kind}):** ${w.status} — files: ${filesList}`);
  }
  return lines.join("\n");
}

function formatProtectedPathsList(protectedPaths) {
  const list = Array.isArray(protectedPaths) ? protectedPaths : [];
  if (list.length === 0) {
    return "- _(None configured)_";
  }
  return list.map((p) => `- \`${p}\``).join("\n");
}

function formatOwnedPathsList(ownedPaths) {
  const list = Array.isArray(ownedPaths) ? ownedPaths : [];
  if (list.length === 0) {
    return "- _(None)_";
  }
  return list.map((p) => `- \`${p}\``).join("\n");
}

function formatWavePlanErrors(errors) {
  return (errors ?? []).map((e) => `${e.path}: ${e.message}`).join("; ");
}

const MAX_DIFF_STAT_CHARS = 4096;

function resolveSandboxPromptDir(effective, state, localConfig) {
  const sandboxCfg = effective?.artificerSandbox ?? null;
  if (sandboxCfg?.enabled !== true) {
    return null;
  }
  const adapterName = state?.adapter ?? effective?.adapter ?? localConfig?.defaultAdapter ?? "agy";
  try {
    const adapter = getAdapter(adapterName, localConfig ?? {});
    if (adapter.supportsContainerSandbox !== true) {
      return null;
    }
  } catch {
    return null;
  }
  return sandboxCfg.containerPromptDir || "/guild-prompt";
}

function writeReadOnlyPromptRefs(
  questDir,
  promptInputs,
  secretValues,
  { containerPromptDir = null } = {}
) {
  const specRef = writeArtifact(
    questDir,
    "logs/spec-ref.md",
    redact(promptInputs.specText, secretValues)
  );
  const contextPackRef = writeArtifact(
    questDir,
    "logs/context-pack-ref.md",
    redact(promptInputs.contextPackText, secretValues)
  );
  const normPromptDir =
    typeof containerPromptDir === "string" && containerPromptDir.length > 0
      ? containerPromptDir.replace(/\/+$/, "")
      : null;

  const specRefPath = normPromptDir ? `${normPromptDir}/spec-ref.md` : specRef.absPath;
  const contextPackRefPath = normPromptDir
    ? `${normPromptDir}/context-pack-ref.md`
    : contextPackRef.absPath;

  const hostRefs = [
    { hostPath: specRef.absPath, containerPath: specRefPath },
    { hostPath: contextPackRef.absPath, containerPath: contextPackRefPath },
  ];

  let designRefPath = null;
  if (promptInputs.hasDesign) {
    const designRef = writeArtifact(
      questDir,
      "logs/design-ref.md",
      redact(promptInputs.designText, secretValues)
    );
    designRefPath = normPromptDir ? `${normPromptDir}/design-ref.md` : designRef.absPath;
    hostRefs.push({ hostPath: designRef.absPath, containerPath: designRefPath });
  } else {
    fs.rmSync(path.join(questDir, "logs", "design-ref.md"), { force: true });
  }
  return {
    specRefPath,
    contextPackRefPath,
    designRefPath,
    hostRefs,
  };
}

function formatSpecToc(specText) {
  const headings = extractSpecSections(specText, []).allHeadings.filter((h) => h.level <= 3);
  if (headings.length === 0) {
    return "_(No headings detected)_";
  }
  return headings
    .map((h) => `${"  ".repeat(h.level - 1)}- ${"#".repeat(h.level)} ${h.title}`)
    .join("\n");
}

function formatIssueHeader(issueSnapshot) {
  if (!issueSnapshot || typeof issueSnapshot !== "object") {
    return "Not available";
  }
  const num =
    issueSnapshot.number !== undefined && issueSnapshot.number !== null
      ? `#${issueSnapshot.number}`
      : "#?";
  const title =
    typeof issueSnapshot.title === "string" && issueSnapshot.title.trim().length > 0
      ? issueSnapshot.title.trim()
      : "Untitled issue";
  const lines = [`${num} — ${title}`];
  const meta = [];
  if (Array.isArray(issueSnapshot.labels) && issueSnapshot.labels.length > 0) {
    meta.push(`Labels: ${issueSnapshot.labels.join(", ")}`);
  }
  if (typeof issueSnapshot.url === "string" && issueSnapshot.url.trim().length > 0) {
    meta.push(`URL: ${issueSnapshot.url.trim()}`);
  }
  if (meta.length > 0) {
    lines.push(meta.join(" · "));
  }
  return lines.join("\n");
}

function buildCompactWorkerContext({ state, manifest, task, refs }) {
  const contextFiles = Array.isArray(manifest?.contextFiles) ? manifest.contextFiles : [];
  const lines = [
    "Compact context summary for `leaf` worker (read repository files directly from your worktree `cwd` as needed).",
    "",
    `- **Repository:** \`${state.repoSlug}\` (base: \`${state.baseBranch}\`, branch: \`${state.branchName}\`)`,
    `- **Issue:** ${formatIssueHeader(state.issueSnapshot).replace(/\n/g, " — ")}`,
    `- **Task:** \`${task.id}\` — ${task.title}`,
  ];
  if (contextFiles.length > 0) {
    lines.push(
      `- **Repository Context Files (read directly from \`cwd\`):** ${contextFiles.map((f) => `\`${f}\``).join(", ")}`
    );
  }
  lines.push(
    "",
    "### Read-Only Reference Files (On-Demand)",
    `- Full spec: \`${refs.specRefPath}\``,
    `- Full context pack: \`${refs.contextPackRefPath}\``
  );
  if (refs.designRefPath) {
    lines.push(`- Visual design spec: \`${refs.designRefPath}\``);
  }
  return lines.join("\n");
}

function normalizeSectionLookupKey(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^#{1,6}[ \t]+/, "")
    .replace(/[ \t]+#+[ \t]*$/, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function buildScopedWorkerSpec(specText, requestedSections, specRefPath) {
  const result = extractSpecSections(specText, requestedSections);
  if (result.fallbackToFull) {
    return specText;
  }

  const footerLines = ["", "---", ""];
  if (result.unmatched.length > 0) {
    footerLines.push(
      `> **Warning:** Requested specSections not found in spec.md: ${result.unmatched.join(", ")} — inspect the full read-only spec reference below if needed.`
    );
  }

  const matchedKeys = new Set(result.matched.map((m) => normalizeSectionLookupKey(m)));
  const strippedMatchedKeys = new Set(
    [...matchedKeys].map((k) => k.replace(/^\d+(?:\.\d+)*\.?\s+/, "").trim())
  );
  const firstH1 = result.allHeadings.find((h) => h.level === 1) ?? null;
  const omittedTopHeadings = result.allHeadings
    .filter((h) => h.level <= 2 && h !== firstH1)
    .filter((h) => {
      const norm = normalizeSectionLookupKey(h.title);
      const stripped = norm.replace(/^\d+(?:\.\d+)*\.?\s+/, "").trim();
      return !matchedKeys.has(norm) && !strippedMatchedKeys.has(stripped);
    })
    .map((h) => h.title);

  if (omittedTopHeadings.length > 0) {
    footerLines.push(`- **Omitted top-level spec sections:** ${omittedTopHeadings.join(", ")}`);
  }
  footerLines.push(`- **Full read-only spec reference (on-demand):** \`${specRefPath}\``);

  return `${result.text.trimEnd()}\n${footerLines.join("\n")}\n`;
}

function sanitizeTaskStem(taskId) {
  const cleaned = String(taskId ?? "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .slice(0, 16)
    .replace(/[-_]+$/, "");
  return cleaned || "task";
}

async function runWithConcurrencyCap(items, concurrency, workerFn, shouldStop) {
  const cap = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runSlot() {
    while (true) {
      if (typeof shouldStop === "function" && shouldStop()) {
        return;
      }
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) {
        return;
      }
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const slots = [];
  for (let s = 0; s < cap; s += 1) {
    slots.push(runSlot());
  }
  await Promise.allSettled(slots);
  return results;
}

function findExpectedResumedHeadSha(artificerState) {
  const wavesObj = artificerState?.waves ?? {};
  const completed = Object.values(wavesObj)
    .filter((w) => w && (w.status === "completed" || w.status === "noop") && w.checkpointSha)
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (completed.length > 0) {
    return completed[completed.length - 1].checkpointSha;
  }
  return artificerState?.attemptBaseSha ?? null;
}

/**
 * @param {any[]} failedWorkers
 * @returns {{ pauseOrBlock: "PAUSED_QUOTA" | "BLOCKED_DM", primary: any }}
 */
function pickFailureOutcome(failedWorkers) {
  const security = failedWorkers.find(
    (w) => w.failureKind === "security" || SECURITY_AUDIT_CODES.has(w.errorCode)
  );
  if (security) {
    return { pauseOrBlock: "BLOCKED_DM", primary: security };
  }
  const quota = failedWorkers.find(
    (w) => w.adapterStatus === "quota_exhausted" || w.adapterStatus === "rate_limited"
  );
  if (quota) {
    return { pauseOrBlock: "PAUSED_QUOTA", primary: quota };
  }
  const nonAborted = failedWorkers.find((w) => w.status !== "aborted");
  return { pauseOrBlock: "BLOCKED_DM", primary: nonAborted ?? failedWorkers[0] };
}

/**
 * Execute an Artificer implementation attempt in either classic single-Artificer mode
 * or contract-first parallel wave mode with isolated ephemeral `git worktree` sub-workers.
 *
 * @param {{ persistState?: import("../core/types.mjs").StatePersister, [key: string]: any }} params
 * @returns {Promise<
 *   | { ok: true, attempt: number, checkpointSha: string, patchPath: string, filesChanged: string[], modifiedPreexistingTests: string[], summaryText: string, durationMs: number, usage: object | null, taskBreakdown: object, waveSummary?: object }
 *   | { ok: false, pauseOrBlock?: "PAUSED_QUOTA" | "BLOCKED_DM", reason: string, zeroDiff?: boolean, archivedDir?: string, attempt: number }
 * >}
 */
export async function runArtificerAttempt({
  guildRoot,
  questDir,
  state,
  manifest,
  effective = null,
  localConfig = null,
  repoPath,
  mainRepoPath = null,
  withGitLock = null,
  gitGlobalArgs = [],
  feedback = "",
  hasCodeFeedback = false,
  invokeAdapter,
  secretValues = [],
  persistState,
  recordEvent,
  onProgress = null,
  onWarning = null,
  signalContext = null,
}) {
  if (typeof invokeAdapter !== "function") {
    throw new TypeError("runArtificerAttempt requires an invokeAdapter callback.");
  }

  const persist = async (stateOrUpdater) => {
    let saved;
    if (typeof stateOrUpdater === "function") {
      // Always keep in-memory `state` synchronized with updater mutations.
      stateOrUpdater(state);
      state.updatedAt = new Date().toISOString();
      if (typeof persistState === "function") {
        if (persistState.supportsUpdater) {
          saved = await persistState(stateOrUpdater);
        } else {
          saved = await persistState(state);
        }
      } else {
        saved = await writeStateSerialized(questDir, stateOrUpdater);
      }
    } else {
      stateOrUpdater.updatedAt = new Date().toISOString();
      if (typeof persistState === "function") {
        saved = await persistState(stateOrUpdater);
      } else {
        saved = await writeStateSerialized(questDir, stateOrUpdater);
      }
    }
    if (saved && typeof saved === "object" && saved.tokenUsage) {
      state.tokenUsage = structuredClone(saved.tokenUsage);
    }
    return saved;
  };

  const emitEvent =
    typeof recordEvent === "function"
      ? async (event) => recordEvent(event)
      : async (event) => appendEventSerialized(questDir, event, secretValues);

  const warn = (message) => {
    if (typeof onWarning === "function") {
      onWarning(message, "stderr");
    } else {
      process.stderr.write(`${message}\n`);
    }
  };

  const gitOpts = { guildRoot, gitGlobalArgs, secretValues };
  const worktreeOwnerRepoPath = mainRepoPath || repoPath;
  const runWithGitLock =
    typeof withGitLock === "function"
      ? withGitLock
      : guildRoot && state?.repoSlug
        ? (fn) => withRepoGitLock(guildRoot, state.repoSlug, fn)
        : (fn) => fn();
  const effectiveProtectedPaths = getEffectiveProtectedPaths(manifest);
  const allowedCommittedProtectedPaths =
    (state.publishing?.handoffHooksApplied === true ||
      Boolean(Array.isArray(state.pr?.pendingReviewIds) && state.pr.pendingReviewIds.length > 0)) &&
    Array.isArray(manifest?.handoffHooks) &&
    manifest.handoffHooks.length > 0
      ? manifest.handoffHooks.map((h) => h.path).filter((p) => typeof p === "string" && p.length > 0)
      : [];
  const attempt = (state.retryCounts?.artificerAttempts ?? 0) + 1;
  const expectedHeadSha = state.lastCheckpointSha || (await getHeadSha(repoPath, gitOpts));
  const attemptStartMs = Date.now();
  const sandboxPromptDir = resolveSandboxPromptDir(effective, state, localConfig);

  const rawParallel =
    effective?.artificerParallel ??
    state.artificerParallel ??
    manifest?.artificerParallel ??
    DEFAULT_ARTIFICER_PARALLEL;
  const effectiveParallel = {
    ...DEFAULT_ARTIFICER_PARALLEL,
    ...(rawParallel && typeof rawParallel === "object" ? rawParallel : {}),
  };
  const parallelActive = Boolean(effectiveParallel.enabled) && effectiveParallel.maxWorkers > 1;

  const artificerTimeoutMs =
    (manifest?.timeoutsSec?.artificer ?? DEFAULT_TIMEOUTS_SEC.artificer) * 1000;
  const plannerTimeoutMs =
    (effectiveParallel.plannerTimeoutSec ?? DEFAULT_ARTIFICER_PARALLEL.plannerTimeoutSec) * 1000;
  const workerTimeoutMs =
    (effectiveParallel.workerTimeoutSec ??
      manifest?.timeoutsSec?.artificer ??
      DEFAULT_TIMEOUTS_SEC.artificer) * 1000;

  const isResumingWaves = state.artificer?.activeAttempt === attempt;

  async function emitAttemptStartedOnce(shaBefore) {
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
      gitShaBefore: shaBefore,
      gitShaAfter: shaBefore,
      summary: `Starting Artificer attempt ${attempt}`,
      artifactRefs: [],
    });
  }

  async function loadPromptInputs() {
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
    const hasDesign = fs.existsSync(designPath);
    const designText = hasDesign
      ? fs.readFileSync(designPath, "utf8").replace(/\r\n/g, "\n")
      : "None (Illusionist stage was not enabled for this quest).";
    return { contextPackText, specText, designText, hasDesign };
  }

  async function finalizeAttempt({
    attemptBaseSha,
    finalCheckpointSha,
    mode,
    totalWaves,
    totalWorkers,
    maxWorkers,
    summaryText,
    durationMs,
    step = `artificer-${attempt}`,
    usage = undefined,
    model = null,
    effort = null,
  }) {
    const patchRelPath = `artifacts/attempt-${attempt}.patch`;
    const patchAbsPath = path.join(questDir, patchRelPath);
    await writeRangePatch(repoPath, attemptBaseSha, finalCheckpointSha, patchAbsPath, gitOpts);

    const filesChanged = await listChangedFiles(
      repoPath,
      attemptBaseSha,
      finalCheckpointSha,
      gitOpts
    );
    const modifiedPreexistingTests = await listModifiedPreexistingTests(
      repoPath,
      state.baseSha,
      finalCheckpointSha,
      manifest?.testFilePatterns ?? [],
      gitOpts
    );

    const cleanSummary = redact(String(summaryText || ""), secretValues);
    if (cleanSummary.trim().length > 0) {
      writeArtifact(questDir, `artifacts/artificer-attempt-${attempt}.md`, cleanSummary);
    }

    ensureRetryCounts(state);
    state.lastCheckpointSha = finalCheckpointSha;
    state.retryCounts.artificerAttempts = attempt;
    state.artificer = {
      ...(state.artificer ?? {}),
      activeAttempt: null,
      lastCompletedAttempt: {
        attempt,
        mode,
        totalWaves,
        totalWorkers,
        maxWorkers,
        completedAt: new Date().toISOString(),
      },
    };
    await persist(state);

    const patchSha256 = computeSha256(patchAbsPath);
    const hasUsage = usage !== undefined && usage !== null;
    await emitEvent({
      questId: state.questId,
      eventType: "attempt_checkpointed",
      fromState: "IMPLEMENTING",
      toState: "GAUNTLET",
      actor: "artificer",
      adapter: state.adapter ?? null,
      step,
      attempt,
      status: "ok",
      ...(hasUsage
        ? {
            usage,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          }
        : {}),
      durationMs,
      gitShaBefore: attemptBaseSha,
      gitShaAfter: finalCheckpointSha,
      summary: `Checkpointed Artificer attempt ${attempt} (${filesChanged.length} file(s) changed across ${totalWaves} wave(s))`,
      artifactRefs: [{ name: `attempt_${attempt}_patch`, path: patchRelPath, sha256: patchSha256 }],
    });

    safeNotify(
      onProgress,
      {
        type: "step_completed",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step,
        label: `Checkpointed attempt #${attempt} (${filesChanged.length} file(s), ${totalWaves} wave(s))`,
        durationMs,
        attempt,
        ...(hasUsage ? { usage } : {}),
      },
      secretValues
    );

    const artScope = summarizeUsageForScope(state.tokenUsage, {
      persona: "artificer",
      attempt,
    });

    return {
      ok: true,
      attempt,
      checkpointSha: finalCheckpointSha,
      patchPath: patchAbsPath,
      filesChanged,
      modifiedPreexistingTests,
      summaryText: cleanSummary,
      durationMs,
      usage: artScope.usage,
      taskBreakdown: artScope.byTask,
      waveSummary: {
        mode,
        totalWaves,
        totalWorkers,
        maxWorkers,
      },
    };
  }

  async function runSingleArtificer({
    promptInputs,
    continuation = false,
    attemptBaseSha = expectedHeadSha,
  }) {
    const stepId = continuation ? `artificer-${attempt}-continuation` : `artificer-${attempt}`;
    const isSurgicalFix = Boolean(hasCodeFeedback) && !continuation;
    const modelProfile = isSurgicalFix ? "fix" : "default";
    const singleRoleMeta = resolveRoleModelEffort({
      role: "artificer",
      profile: modelProfile,
      state,
      localConfig,
      cliModel: effective?.cliModel,
      cliEffort: effective?.cliEffort,
      workerModel: effectiveParallel.workerModel,
      workerEffort: effectiveParallel.workerEffort,
    });

    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step: stepId,
        label: continuation
          ? `Continuing attempt #${attempt} (single mode)`
          : `Forging attempt #${attempt}`,
        detail: continuation
          ? "Building on completed wave checkpoints"
          : typeof feedback === "string" && feedback.trim().length > 0
            ? "Addressing prior feedback"
            : "Implementing spec + tests",
        attempt,
      },
      secretValues
    );

    const preIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);
    const priorFeedback =
      typeof feedback === "string" && feedback.trim().length > 0 ? feedback.trim() : "";

    let feedbackText;
    if (continuation) {
      const wavesSummary = formatCompletedWavesSummary(state.artificer);
      const parts = [
        "### Completed Prior Waves (Already Committed on Current Branch)",
        wavesSummary,
      ];
      if (priorFeedback) {
        parts.push("", "### Prior Feedback", priorFeedback);
      }
      feedbackText = parts.join("\n");
    } else {
      feedbackText = priorFeedback || "None (initial implementation attempt).";
    }

    let assembledPrompt;
    let readOnlyRefFiles = null;
    if (isSurgicalFix) {
      const refs = writeReadOnlyPromptRefs(questDir, promptInputs, secretValues, {
        containerPromptDir: sandboxPromptDir,
      });
      readOnlyRefFiles = refs.hostRefs;
      const changedFiles = await listChangedFiles(repoPath, state.baseSha, expectedHeadSha, gitOpts);
      const rawDiffStat = await getDiffStat(repoPath, state.baseSha, expectedHeadSha, gitOpts);
      const diffStat =
        rawDiffStat.length > MAX_DIFF_STAT_CHARS
          ? `${rawDiffStat.slice(0, MAX_DIFF_STAT_CHARS)}\n... [truncated]`
          : rawDiffStat;

      assembledPrompt = renderPromptTemplate(
        path.join(guildRoot, "prompts", "roles", "artificer-fix.md"),
        {
          REPO_SLUG: state.repoSlug,
          BRANCH_NAME: state.branchName,
          ATTEMPT: String(attempt),
          FEEDBACK: feedbackText,
          CHANGED_FILES:
            changedFiles.length > 0
              ? changedFiles.map((f) => `- ${f}`).join("\n")
              : "None (no committed diff from baseSha yet).",
          DIFF_STAT: diffStat || "None (no diff stat available).",
          ISSUE_HEADER: formatIssueHeader(state.issueSnapshot),
          SPEC_TOC: formatSpecToc(promptInputs.specText),
          SPEC_REF_PATH: refs.specRefPath,
          DESIGN_REF_PATH:
            refs.designRefPath ?? "None (Illusionist stage was not enabled for this quest).",
          CONTEXT_PACK_REF_PATH: refs.contextPackRefPath,
        }
      );
    } else {
      assembledPrompt = renderPromptTemplate(
        path.join(guildRoot, "prompts", "roles", "artificer.md"),
        {
          REPO_SLUG: state.repoSlug,
          ATTEMPT: String(attempt),
          BRANCH_NAME: state.branchName,
          SPEC_MD: promptInputs.specText,
          DESIGN_MD: promptInputs.designText,
          CONTEXT_PACK: promptInputs.contextPackText,
          FEEDBACK: feedbackText,
        }
      );
    }
    const promptArtifact = writeArtifact(
      questDir,
      continuation
        ? `logs/prompt-artificer-${attempt}-continuation.md`
        : `logs/prompt-artificer-${attempt}.md`,
      redact(assembledPrompt, secretValues)
    );

    let adapterRes;
    let adapterErr = null;
    try {
      adapterRes = await invokeAdapter({
        role: "artificer",
        modelProfile,
        stage: "IMPLEMENTING",
        attempt,
        promptFile: promptArtifact.absPath,
        ...(readOnlyRefFiles ? { readOnlyRefFiles } : {}),
        cwd: repoPath,
        permissionMode: "workspace_write",
        timeoutMs: artificerTimeoutMs,
        step: stepId,
        logPrefix: continuation ? `artificer-a${attempt}-cont` : `artificer-a${attempt}`,
      });
    } catch (err) {
      adapterErr = err;
    }

    const singleModel = adapterRes?.resolvedModel ?? singleRoleMeta.model ?? null;
    const singleEffort = adapterRes?.resolvedEffort ?? singleRoleMeta.effort ?? null;

    let summaryText = "";
    if (adapterRes?.resultText !== undefined) {
      const prose = redact(String(adapterRes.resultText || ""), secretValues);
      summaryText = prose;
      if (!continuation && prose.trim().length > 0) {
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

      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "IMPLEMENTING",
        toState: "IMPLEMENTING",
        actor: "artificer",
        adapter: state.adapter ?? null,
        step: stepId,
        attempt,
        status,
        model: singleModel,
        effort: singleEffort,
        durationMs: adapterRes?.durationMs ?? 0,
        ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        summary: reason,
        artifactRefs: [],
      });

      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "artificer",
          stage: "IMPLEMENTING",
          step: stepId,
          label: `Attempt #${attempt}`,
          summary: reason,
          durationMs: adapterRes?.durationMs,
          attempt,
          ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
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
        effectiveProtectedPaths,
        manifest?.testFilePatterns ?? [],
        preIgnoredSet,
        {
          ...gitOpts,
          ...(allowedCommittedProtectedPaths.length > 0
            ? { allowedCommittedProtectedPaths }
            : {}),
          allowZeroDiff: continuation && expectedHeadSha !== attemptBaseSha,
        }
      );
    } catch (auditErr) {
      if (auditErr?.code === "ZERO_DIFF") {
        ensureRetryCounts(state);
        state.retryCounts.artificerAttempts = attempt;
        await persist(state);

        const diagnostic = `Warning: Artificer attempt ${attempt} produced zero file changes.`;
        writeArtifact(questDir, `logs/artificer-zero-diff-${attempt}.log`, `${diagnostic}\n`);
        warn(diagnostic);

        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "IMPLEMENTING",
          toState: "IMPLEMENTING",
          actor: "artificer",
          adapter: state.adapter ?? null,
          step: stepId,
          attempt,
          status: "zero_diff",
          model: singleModel,
          effort: singleEffort,
          durationMs: adapterRes.durationMs ?? 0,
          ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: auditErr.message,
          artifactRefs: [],
        });

        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: stepId,
            label: `Attempt #${attempt} (zero diff)`,
            summary: auditErr.message,
            durationMs: adapterRes.durationMs ?? 0,
            attempt,
            ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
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
          ...(attempt >= maxAttempts ? { pauseOrBlock: /** @type {"BLOCKED_DM"} */ ("BLOCKED_DM") } : {}),
          reason: auditErr.message,
        };
      }

      const archiveDir = path.join(questDir, "artifacts", `aborted-IMPLEMENTING-${attempt}`);
      await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);

      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "IMPLEMENTING",
        toState: "IMPLEMENTING",
        actor: "artificer",
        adapter: state.adapter ?? null,
        step: stepId,
        attempt,
        status: "audit_failed",
        model: singleModel,
        effort: singleEffort,
        durationMs: adapterRes.durationMs ?? 0,
        ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        summary: auditErr.message,
        artifactRefs: [],
      });

      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "artificer",
          stage: "IMPLEMENTING",
          step: stepId,
          label: `Attempt #${attempt}`,
          summary: auditErr.message,
          durationMs: adapterRes.durationMs ?? 0,
          attempt,
          ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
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

    if (continuation) {
      const existingWaves = Object.values(state.artificer?.waves ?? {});
      const maxExistingWaveIdx = existingWaves.reduce(
        (max, w) => (Number.isInteger(w?.index) && w.index > max ? w.index : max),
        0
      );
      const nextWaveIndex = maxExistingWaveIdx + 1;
      let finalCheckpointSha = expectedHeadSha;

      if (!auditResult.zeroDiff) {
        const wavePatchRel = `artifacts/attempt-${attempt}-wave-${nextWaveIndex}.patch`;
        const wavePatchAbs = path.join(questDir, wavePatchRel);
        const { sha } = await createCheckpointCommit(repoPath, attempt, wavePatchAbs, {
          ...gitOpts,
          waveNumber: nextWaveIndex,
        });
        finalCheckpointSha = sha;
        state.lastCheckpointSha = sha;
        if (!state.artificer.waves || typeof state.artificer.waves !== "object") {
          state.artificer.waves = {};
        }
        state.artificer.waves[String(nextWaveIndex)] = {
          index: nextWaveIndex,
          name: "single-continuation",
          kind: "integration",
          status: "completed",
          baseSha: expectedHeadSha,
          checkpointSha: sha,
          patchPath: wavePatchRel,
          patchSha256: computeSha256(wavePatchAbs),
          filesChanged: auditResult.filesChanged,
          completedAt: new Date().toISOString(),
          tasks: {},
        };
        await persist(state);
      }

      const completedWaveCount = Object.values(state.artificer?.waves ?? {}).filter(
        (w) => w?.status === "completed" || w?.status === "noop"
      ).length;
      let completedWorkersCount = 1;
      for (const w of existingWaves) {
        completedWorkersCount += Object.keys(w?.tasks ?? {}).length;
      }

      return await finalizeAttempt({
        attemptBaseSha,
        finalCheckpointSha,
        mode: "waves+single-continuation",
        totalWaves: Math.max(1, completedWaveCount),
        totalWorkers: completedWorkersCount,
        maxWorkers: 1,
        summaryText,
        durationMs: adapterRes.durationMs ?? Date.now() - attemptStartMs,
        step: stepId,
        usage: adapterRes.usage,
        model: singleModel,
        effort: singleEffort,
      });
    }

    const patchRelPath = `artifacts/attempt-${attempt}.patch`;
    const patchAbsPath = path.join(questDir, patchRelPath);
    const { sha: checkpointSha } = await createCheckpointCommit(
      repoPath,
      attempt,
      patchAbsPath,
      gitOpts
    );

    ensureRetryCounts(state);
    state.lastCheckpointSha = checkpointSha;
    state.retryCounts.artificerAttempts = attempt;
    await persist(state);

    const patchSha256 = computeSha256(patchAbsPath);
    await emitEvent({
      questId: state.questId,
      eventType: "attempt_checkpointed",
      fromState: "IMPLEMENTING",
      toState: "GAUNTLET",
      actor: "artificer",
      adapter: state.adapter ?? null,
      step: stepId,
      attempt,
      status: "ok",
      model: singleModel,
      effort: singleEffort,
      ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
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
        step: stepId,
        label: `Checkpointed attempt #${attempt} (${auditResult.filesChanged.length} file(s))`,
        durationMs: adapterRes.durationMs ?? 0,
        attempt,
        ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
      },
      secretValues
    );

    const artScope = summarizeUsageForScope(state.tokenUsage, {
      persona: "artificer",
      attempt,
    });

    return {
      ok: true,
      attempt,
      checkpointSha,
      patchPath: patchAbsPath,
      filesChanged: auditResult.filesChanged,
      modifiedPreexistingTests: auditResult.modifiedPreexistingTests,
      summaryText,
      durationMs: adapterRes.durationMs ?? 0,
      usage: artScope.usage,
      taskBreakdown: artScope.byTask,
    };
  }

  // -------------------------------------------------------------------------
  // Case A: Resuming an active wave attempt with --no-parallel (or maxWorkers === 1)
  // -------------------------------------------------------------------------
  if (isResumingWaves && !parallelActive) {
    if (!state.artificer.attemptStartedEmitted) {
      await emitAttemptStartedOnce(expectedHeadSha);
      state.artificer.attemptStartedEmitted = true;
      await persist(state);
    }
    const promptInputs = await loadPromptInputs();
    const attemptBaseSha = state.artificer.attemptBaseSha || state.baseSha || expectedHeadSha;
    return await runSingleArtificer({
      promptInputs,
      continuation: true,
      attemptBaseSha,
    });
  }

  let plan = null;
  let attemptBaseSha = expectedHeadSha;
  let promptInputs = null;

  // -------------------------------------------------------------------------
  // Case B: Resuming an active wave attempt in parallel mode
  // -------------------------------------------------------------------------
  if (isResumingWaves && parallelActive) {
    const planRelPath = state.artificer.planPath;
    const planAbsPath = planRelPath ? path.join(questDir, planRelPath) : null;
    if (!planAbsPath || !fs.existsSync(planAbsPath)) {
      return {
        ok: false,
        attempt,
        pauseOrBlock: "BLOCKED_DM",
        reason: `Cannot resume wave attempt ${attempt}: missing wave plan artifact at "${String(planRelPath)}".`,
      };
    }

    const actualPlanSha = computeSha256(planAbsPath);
    if (state.artificer.planSha256 && actualPlanSha !== state.artificer.planSha256) {
      return {
        ok: false,
        attempt,
        pauseOrBlock: "BLOCKED_DM",
        reason: `Cannot resume wave attempt ${attempt}: wave plan artifact "${planRelPath}" SHA-256 mismatch (expected ${state.artificer.planSha256}, found ${actualPlanSha}).`,
      };
    }

    let parsedPlan;
    try {
      parsedPlan = JSON.parse(fs.readFileSync(planAbsPath, "utf8"));
    } catch (err) {
      return {
        ok: false,
        attempt,
        pauseOrBlock: "BLOCKED_DM",
        reason: `Cannot resume wave attempt ${attempt}: invalid JSON in wave plan "${planRelPath}": ${err.message}`,
      };
    }

    const validation = validateWavePlan(parsedPlan, {
      protectedPaths: effectiveProtectedPaths,
    });
    if (!validation.ok || validation.value.mode !== "waves") {
      return {
        ok: false,
        attempt,
        pauseOrBlock: "BLOCKED_DM",
        reason: `Cannot resume wave attempt ${attempt}: wave plan failed validation (${formatWavePlanErrors(validation.errors)}).`,
      };
    }

    const expectedRecordedSha = findExpectedResumedHeadSha(state.artificer);
    if (expectedRecordedSha && expectedHeadSha !== expectedRecordedSha) {
      return {
        ok: false,
        attempt,
        pauseOrBlock: "BLOCKED_DM",
        reason: `Cannot resume wave attempt ${attempt}: expected lastCheckpointSha ${expectedRecordedSha} from completed waves, found ${expectedHeadSha}.`,
      };
    }

    plan = validation.value;
    attemptBaseSha = state.artificer.attemptBaseSha || expectedHeadSha;
    state.artificer.maxWorkers = effectiveParallel.maxWorkers;
    await persist(state);
    promptInputs = await loadPromptInputs();
  } else {
    // -----------------------------------------------------------------------
    // Case C: Fresh attempt
    // -----------------------------------------------------------------------
    await emitAttemptStartedOnce(expectedHeadSha);
    promptInputs = await loadPromptInputs();

    const shouldPlanWaves = parallelActive && attempt === 1 && !hasCodeFeedback;
    if (!shouldPlanWaves) {
      return await runSingleArtificer({ promptInputs, continuation: false });
    }

    if (
      Number.isInteger(effectiveParallel.minFilesForWaves) &&
      effectiveParallel.minFilesForWaves > 0
    ) {
      const estimatedFiles = estimateSpecTargetFiles(promptInputs.specText);
      if (estimatedFiles.length > 0 && estimatedFiles.length < effectiveParallel.minFilesForWaves) {
        const planStepId = `artificer-plan-${attempt}`;
        await emitEvent({
          questId: state.questId,
          eventType: "wave_plan_ready",
          fromState: "IMPLEMENTING",
          toState: "IMPLEMENTING",
          actor: "artificer",
          adapter: state.adapter ?? null,
          step: planStepId,
          attempt,
          status: "skipped_threshold",
          mode: "single",
          totalWaves: 0,
          maxWorkers: effectiveParallel.maxWorkers,
          durationMs: 0,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: `Skipped wave planner: estimated ${estimatedFiles.length} target file(s) < minFilesForWaves (${effectiveParallel.minFilesForWaves}); running single-Artificer mode.`,
          artifactRefs: [],
        });
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: planStepId,
            label: `Wave planner skipped (${estimatedFiles.length} < ${effectiveParallel.minFilesForWaves} files) -> single mode`,
            durationMs: 0,
            attempt,
          },
          secretValues
        );
        return await runSingleArtificer({ promptInputs, continuation: false });
      }
    }

    // Read-only wave planning step
    const planStepId = `artificer-plan-${attempt}`;
    const planSchemaPath = path.join(guildRoot, "schemas", "wave-plan.schema.json");
    const maxPlanRetries =
      effectiveParallel.maxPlanRetries ?? DEFAULT_ARTIFICER_PARALLEL.maxPlanRetries;
    const planStartMs = Date.now();
    const plannerRoleMeta = resolveRoleModelEffort({
      role: "artificer",
      profile: "planner",
      state,
      localConfig,
      cliModel: effective?.cliModel,
      cliEffort: effective?.cliEffort,
      workerModel: effectiveParallel.workerModel,
      workerEffort: effectiveParallel.workerEffort,
    });

    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step: planStepId,
        label: `Planning wave decomposition (attempt #${attempt})`,
        detail: `maxWorkers=${effectiveParallel.maxWorkers}`,
        attempt,
      },
      secretValues
    );

    let validationFeedback = "";
    let lastValidationReason = "";
    let stepUsage = null;
    let lastPlanUsage = undefined;
    let winningPlanRes = null;

    for (let planTry = 0; planTry <= maxPlanRetries; planTry += 1) {
      const preIgnoredPlan = await snapshotIgnoredFiles(repoPath, gitOpts);
      let planPromptBody = renderPromptTemplate(
        path.join(guildRoot, "prompts", "roles", "artificer-plan.md"),
        {
          REPO_SLUG: state.repoSlug,
          BRANCH_NAME: state.branchName,
          ATTEMPT: String(attempt),
          MAX_WORKERS: String(effectiveParallel.maxWorkers),
          PROTECTED_PATHS: formatProtectedPathsList(effectiveProtectedPaths),
          SPEC_HEADINGS: formatSpecToc(promptInputs.specText),
          SPEC_MD: promptInputs.specText,
          DESIGN_MD: promptInputs.designText,
          FEEDBACK:
            typeof feedback === "string" && feedback.trim().length > 0
              ? feedback.trim()
              : "None (initial implementation attempt).",
          CONTEXT_PACK: promptInputs.contextPackText,
        }
      );
      if (validationFeedback) {
        planPromptBody = `${planPromptBody.trimEnd()}\n\n${validationFeedback}\n`;
      }
      const planPromptRel =
        planTry === 0
          ? `logs/prompt-artificer-plan-${attempt}.md`
          : `logs/prompt-artificer-plan-${attempt}-retry${planTry}.md`;
      const planPromptArtifact = writeArtifact(
        questDir,
        planPromptRel,
        redact(planPromptBody, secretValues)
      );

      let adapterRes;
      let adapterErr = null;
      try {
        adapterRes = await invokeAdapter({
          role: "artificer",
          modelProfile: "planner",
          stage: "IMPLEMENTING",
          attempt,
          promptFile: planPromptArtifact.absPath,
          cwd: repoPath,
          permissionMode: "read_only",
          outputSchemaPath: planSchemaPath,
          timeoutMs: plannerTimeoutMs,
          step: planStepId,
          logPrefix:
            planTry === 0
              ? `artificer-plan-a${attempt}`
              : `artificer-plan-a${attempt}-r${planTry}`,
        });
      } catch (err) {
        adapterErr = err;
      }

      stepUsage = addUsage(stepUsage, adapterRes?.usage);
      const planModel = adapterRes?.resolvedModel ?? plannerRoleMeta.model ?? null;
      const planEffort = adapterRes?.resolvedEffort ?? plannerRoleMeta.effort ?? null;
      const planCallDurationMs = adapterRes?.durationMs ?? 0;

      // Unconditional defense-in-depth read-only repository check
      try {
        await assertUnchangedRepo(repoPath, expectedHeadSha, {
          ...gitOpts,
          preIgnoredSet: preIgnoredPlan,
        });
      } catch (mutationErr) {
        const archiveDir = path.join(
          questDir,
          "artifacts",
          `aborted-IMPLEMENTING-${attempt}-plan`
        );
        try {
          await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredPlan, gitOpts);
        } catch {
          // Best-effort rollback
        }
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "IMPLEMENTING",
          toState: "IMPLEMENTING",
          actor: "artificer",
          adapter: state.adapter ?? null,
          step: planStepId,
          attempt,
          status: "rollback",
          model: planModel,
          effort: planEffort,
          durationMs: planCallDurationMs,
          ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: mutationErr.message,
          artifactRefs: [],
        });
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: planStepId,
            label: `Wave plan (attempt #${attempt})`,
            summary: mutationErr.message,
            durationMs: planCallDurationMs,
            attempt,
            ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
          },
          secretValues
        );
        return {
          ok: false,
          attempt,
          pauseOrBlock: "BLOCKED_DM",
          reason: mutationErr.message,
          archivedDir: archiveDir,
        };
      }

      if (adapterErr || !adapterRes || adapterRes.status !== "ok") {
        const status = adapterErr ? "crash" : (adapterRes?.status ?? "crash");
        const reason = adapterErr
          ? `Artificer wave planner threw: ${adapterErr.message}`
          : `Artificer wave planner failed with status "${status}"${adapterRes?.error ? `: ${adapterRes.error}` : ""}`;
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "IMPLEMENTING",
          toState: "IMPLEMENTING",
          actor: "artificer",
          adapter: state.adapter ?? null,
          step: planStepId,
          attempt,
          status,
          model: planModel,
          effort: planEffort,
          durationMs: planCallDurationMs,
          ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: reason,
          artifactRefs: [],
        });
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: planStepId,
            label: `Wave plan (attempt #${attempt})`,
            summary: reason,
            durationMs: adapterRes?.durationMs,
            attempt,
            ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
          },
          secretValues
        );
        return {
          ok: false,
          attempt,
          pauseOrBlock: mapAdapterFailureToPauseOrBlock(status),
          reason,
        };
      }

      const validation = validateWavePlan(adapterRes.structuredOutput, {
        protectedPaths: effectiveProtectedPaths,
      });
      if (validation.ok) {
        plan = validation.value;
        winningPlanRes = {
          usage: adapterRes.usage,
          model: planModel,
          effort: planEffort,
          durationMs: planCallDurationMs,
        };
        break;
      }

      lastValidationReason = formatWavePlanErrors(validation.errors);
      lastPlanUsage = adapterRes.usage;

      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "IMPLEMENTING",
        toState: "IMPLEMENTING",
        actor: "artificer",
        adapter: state.adapter ?? null,
        step: planStepId,
        attempt,
        status: "validation_failed",
        model: planModel,
        effort: planEffort,
        durationMs: planCallDurationMs,
        ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        summary: `Wave plan validation failed (try ${planTry + 1}/${maxPlanRetries + 1}): ${lastValidationReason}`,
        artifactRefs: [],
      });

      if (planTry < maxPlanRetries) {
        safeNotify(
          onProgress,
          {
            type: "step_retry",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: planStepId,
            label: `Wave plan (attempt #${attempt})`,
            detail: `Validation retry ${planTry + 1}/${maxPlanRetries}`,
            retryAttempt: planTry + 1,
            retryMax: maxPlanRetries,
            durationMs: planCallDurationMs,
            attempt,
            ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
          },
          secretValues
        );
        validationFeedback = [
          "## Previous Wave Plan Validation Failure",
          `Your previous wave plan was rejected because: ${lastValidationReason}`,
          "Fix every violation above and return ONLY a valid JSON object matching schemas/wave-plan.schema.json.",
        ].join("\n");
      }
    }

    const planDurationMs = Date.now() - planStartMs;

    if (!plan) {
      const reason = `Artificer wave planner failed validation after ${maxPlanRetries} retry(ies): ${lastValidationReason}`;
      if (effectiveParallel.fallbackToSingle) {
        warn(`[guild:warn] ${reason}; falling back to single-Artificer execution.`);
        // Explicitly omit `usage` here: each failed planning try already emitted `invocation_failed`.
        await emitEvent({
          questId: state.questId,
          eventType: "wave_plan_ready",
          fromState: "IMPLEMENTING",
          toState: "IMPLEMENTING",
          actor: "artificer",
          adapter: state.adapter ?? null,
          step: planStepId,
          attempt,
          status: "fallback",
          mode: "single",
          totalWaves: 0,
          maxWorkers: effectiveParallel.maxWorkers,
          durationMs: planDurationMs,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: `Wave planner fell back to single-Artificer mode: ${lastValidationReason}`,
          artifactRefs: [],
        });
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: planStepId,
            label: "Wave plan fallback -> single mode",
            durationMs: planDurationMs,
            attempt,
            ...(lastPlanUsage ? { usage: lastPlanUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
          },
          secretValues
        );
        return await runSingleArtificer({ promptInputs, continuation: false });
      }

      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "artificer",
          stage: "IMPLEMENTING",
          step: planStepId,
          label: `Wave plan (attempt #${attempt})`,
          summary: reason,
          durationMs: planDurationMs,
          attempt,
          ...(lastPlanUsage ? { usage: lastPlanUsage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
        },
        secretValues
      );
      return {
        ok: false,
        attempt,
        pauseOrBlock: "BLOCKED_DM",
        reason,
      };
    }

    const planRelPath = `artifacts/wave-plan-${attempt}.json`;
    const planArtifact = writeArtifact(
      questDir,
      planRelPath,
      redact(JSON.stringify(plan, null, 2) + "\n", secretValues)
    );

    if (plan.mode === "single") {
      await emitEvent({
        questId: state.questId,
        eventType: "wave_plan_ready",
        fromState: "IMPLEMENTING",
        toState: "IMPLEMENTING",
        actor: "artificer",
        adapter: state.adapter ?? null,
        step: planStepId,
        attempt,
        status: "single",
        mode: "single",
        totalWaves: 0,
        maxWorkers: effectiveParallel.maxWorkers,
        model: winningPlanRes?.model ?? null,
        effort: winningPlanRes?.effort ?? null,
        ...(winningPlanRes?.usage ? { usage: winningPlanRes.usage } : {}),
        durationMs: planDurationMs,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        summary: `Wave planner selected single-Artificer mode: ${plan.rationale}`,
        artifactRefs: [
          { name: `wave_plan_${attempt}`, path: planArtifact.path, sha256: planArtifact.sha256 },
        ],
      });
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "artificer",
          stage: "IMPLEMENTING",
          step: planStepId,
          label: "Wave plan selected single mode",
          durationMs: planDurationMs,
          attempt,
          ...(winningPlanRes?.usage ? { usage: winningPlanRes.usage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
        },
        secretValues
      );
      return await runSingleArtificer({ promptInputs, continuation: false });
    }

    state.artificer = {
      activeAttempt: attempt,
      attemptBaseSha: expectedHeadSha,
      attemptStartedEmitted: true,
      mode: "waves",
      maxWorkers: effectiveParallel.maxWorkers,
      planPath: planArtifact.path,
      planSha256: planArtifact.sha256,
      totalWaves: plan.waves.length,
      waves: {},
      lastCompletedAttempt: state.artificer?.lastCompletedAttempt ?? null,
    };
    await persist(state);

    await emitEvent({
      questId: state.questId,
      eventType: "wave_plan_ready",
      fromState: "IMPLEMENTING",
      toState: "IMPLEMENTING",
      actor: "artificer",
      adapter: state.adapter ?? null,
      step: planStepId,
      attempt,
      status: "ok",
      mode: "waves",
      totalWaves: plan.waves.length,
      maxWorkers: effectiveParallel.maxWorkers,
      model: winningPlanRes?.model ?? null,
      effort: winningPlanRes?.effort ?? null,
      ...(winningPlanRes?.usage ? { usage: winningPlanRes.usage } : {}),
      durationMs: planDurationMs,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: expectedHeadSha,
      summary: `Wave plan ready: ${plan.waves.length} wave(s), maxWorkers=${effectiveParallel.maxWorkers}`,
      artifactRefs: [
        { name: `wave_plan_${attempt}`, path: planArtifact.path, sha256: planArtifact.sha256 },
      ],
    });

    safeNotify(
      onProgress,
      {
        type: "step_completed",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step: planStepId,
        label: `Planned ${plan.waves.length} wave(s) (maxWorkers=${effectiveParallel.maxWorkers})`,
        durationMs: planDurationMs,
        attempt,
        ...(winningPlanRes?.usage ? { usage: winningPlanRes.usage } : {}),
        ...(stepUsage ? { stepUsage } : {}),
      },
      secretValues
    );
  }

  // -------------------------------------------------------------------------
  // Step 3: Bounded parallel wave execution loop
  // -------------------------------------------------------------------------
  const promptRefs = writeReadOnlyPromptRefs(questDir, promptInputs, secretValues, {
    containerPromptDir: sandboxPromptDir,
  });
  const runtimeDirs = ensureRuntimeDirs(guildRoot);
  const questHash8 = computeStringSha256(state.questId).slice(0, 8);
  const waveSummaries = [];
  let totalWorkersExecuted = 0;

  for (const wave of plan.waves) {
    const waveKey = String(wave.index);
    const existingWave = state.artificer.waves?.[waveKey];
    if (existingWave && (existingWave.status === "completed" || existingWave.status === "noop")) {
      totalWorkersExecuted += wave.tasks.length;
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "artificer",
          stage: "IMPLEMENTING",
          step: `artificer-a${attempt}-w${wave.index}`,
          label: `Wave ${wave.index}/${plan.waves.length} · ${wave.name}`,
          waveIndex: wave.index,
          waveTotal: plan.waves.length,
          cached: true,
          attempt,
        },
        secretValues
      );
      continue;
    }

    const waveStartMs = Date.now();
    const waveBaseSha = state.lastCheckpointSha || attemptBaseSha;
    const priorWavesHadChanges = waveBaseSha !== attemptBaseSha;
    const completedWavesSummary = formatCompletedWavesSummary(state.artificer);
    const waveConcurrency =
      wave.kind === "parallel"
        ? Math.min(effectiveParallel.maxWorkers, wave.tasks.length)
        : 1;

    await persist((latest) => {
      if (!latest.artificer) {
        latest.artificer = { ...state.artificer };
      }
      if (!latest.artificer.waves || typeof latest.artificer.waves !== "object") {
        latest.artificer.waves = {};
      }
      latest.artificer.waves[waveKey] = {
        index: wave.index,
        name: wave.name,
        kind: wave.kind,
        status: "running",
        baseSha: waveBaseSha,
        checkpointSha: null,
        patchPath: null,
        patchSha256: null,
        filesChanged: [],
        completedAt: null,
        tasks: {},
      };
      return latest;
    });

    await emitEvent({
      questId: state.questId,
      eventType: "wave_started",
      fromState: "IMPLEMENTING",
      toState: "IMPLEMENTING",
      actor: "guild",
      adapter: state.adapter ?? null,
      attempt,
      waveIndex: wave.index,
      waveTotal: plan.waves.length,
      waveName: wave.name,
      waveKind: wave.kind,
      workersTotal: wave.tasks.length,
      maxWorkers: waveConcurrency,
      status: "started",
      durationMs: 0,
      gitShaBefore: waveBaseSha,
      gitShaAfter: waveBaseSha,
      summary: `Starting wave ${wave.index}/${plan.waves.length} (${wave.name}, ${wave.kind}, ${wave.tasks.length} task(s))`,
      artifactRefs: [],
    });

    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step: `artificer-a${attempt}-w${wave.index}`,
        label: `Wave ${wave.index}/${plan.waves.length} · ${wave.name}`,
        detail: `${wave.kind} · 0/${wave.tasks.length} workers`,
        attempt,
        waveIndex: wave.index,
        waveTotal: plan.waves.length,
        workersDone: 0,
        workersTotal: wave.tasks.length,
      },
      secretValues
    );

    const waveAbortController = new AbortController();
    if (signalContext?.aborted) {
      waveAbortController.abort(new Error("Quest interrupted by signal"));
    }
    signalContext?.abortControllers?.add(waveAbortController);

    const createdWorktrees = new Map();
    const waveArchiveDir = path.join(
      questDir,
      "artifacts",
      `aborted-IMPLEMENTING-${attempt}-w${wave.index}`
    );
    let workersDone = 0;

    let workerResults;
    let postMergeAudit = null;

    const archiveDirtyWorktrees = async (resultsList) => {
      for (const res of resultsList ?? []) {
        if (!res?.worktreePath || !fs.existsSync(res.worktreePath)) {
          continue;
        }
        const taskArchiveDir = path.join(waveArchiveDir, res.task.id);
        try {
          await archiveAndRollback(
            res.worktreePath,
            waveBaseSha,
            taskArchiveDir,
            res.preIgnoredSet ?? new Set(),
            gitOpts
          );
        } catch {
          // Best-effort archive of worker worktree
        }
      }
    };

    try {
      workerResults = await runWithConcurrencyCap(
        wave.tasks,
        waveConcurrency,
        async (task, taskIdx) => {
          if (waveAbortController.signal.aborted) {
            return {
              ok: false,
              task,
              status: "aborted",
              adapterStatus: "aborted",
              failureKind: "aborted",
              reason: `Worker "${task.id}" skipped because wave ${wave.index} aborted.`,
              worktreePath: null,
              preIgnoredSet: new Set(),
            };
          }

          const taskStartMs = Date.now();
          const stem = sanitizeTaskStem(task.id);
          const worktreePath = path.join(
            runtimeDirs.worktreesRoot,
            `${questHash8}-a${attempt}-w${wave.index}-${taskIdx}-${stem}`
          );

          try {
            await runWithGitLock(() =>
              createWorktree(repoPath, worktreePath, waveBaseSha, gitOpts)
            );
          } catch (wtErr) {
            const existsPartial = fs.existsSync(worktreePath);
            if (existsPartial) {
              createdWorktrees.set(task.id, worktreePath);
              signalContext?.activeWorktrees?.set(worktreePath, {
                repoPath: worktreeOwnerRepoPath,
                gitOpts,
                guildRoot,
                repoSlug: state?.repoSlug ?? null,
              });
            }
            const reason = `Failed to create worktree for task "${task.id}": ${wtErr.message}`;
            waveAbortController.abort(wtErr);
            return {
              ok: false,
              task,
              status: "fail",
              adapterStatus: "crash",
              failureKind: "worktree",
              reason,
              worktreePath: existsPartial ? worktreePath : null,
              preIgnoredSet: new Set(),
            };
          }

          createdWorktrees.set(task.id, worktreePath);
          signalContext?.activeWorktrees?.set(worktreePath, {
            repoPath: worktreeOwnerRepoPath,
            gitOpts,
            guildRoot,
            repoSlug: state?.repoSlug ?? null,
          });

          if (waveAbortController.signal.aborted) {
            return {
              ok: false,
              task,
              worktreePath,
              preIgnoredSet: new Set(),
              status: "aborted",
              adapterStatus: "aborted",
              failureKind: "aborted",
              reason: `Worker "${task.id}" aborted before invocation because wave ${wave.index} aborted.`,
              durationMs: Date.now() - taskStartMs,
            };
          }

          const preIgnoredSet = await snapshotIgnoredFiles(worktreePath, gitOpts);

          if (waveAbortController.signal.aborted) {
            return {
              ok: false,
              task,
              worktreePath,
              preIgnoredSet,
              status: "aborted",
              adapterStatus: "aborted",
              failureKind: "aborted",
              reason: `Worker "${task.id}" aborted before invocation because wave ${wave.index} aborted.`,
              durationMs: Date.now() - taskStartMs,
            };
          }
          const modelProfile =
            task.workerProfile ?? (wave.kind === "parallel" ? "leaf" : "default");
          const resolvedRoleMeta = resolveRoleModelEffort({
            role: "artificer",
            profile: modelProfile,
            state,
            localConfig,
            cliModel: effective?.cliModel,
            cliEffort: effective?.cliEffort,
            workerModel: effectiveParallel.workerModel,
            workerEffort: effectiveParallel.workerEffort,
          });

          const workerPromptBody = renderPromptTemplate(
            path.join(guildRoot, "prompts", "roles", "artificer-worker.md"),
            {
              REPO_SLUG: state.repoSlug,
              BRANCH_NAME: state.branchName,
              ATTEMPT: String(attempt),
              WAVE_INDEX: String(wave.index),
              WAVE_TOTAL: String(plan.waves.length),
              WAVE_NAME: wave.name,
              WAVE_KIND: wave.kind,
              TASK_ID: task.id,
              TASK_TITLE: task.title,
              TASK_INSTRUCTIONS: task.instructions,
              OWNED_PATHS: formatOwnedPathsList(task.ownedPaths),
              COMPLETED_WAVES_SUMMARY: completedWavesSummary,
              SPEC_MD: buildScopedWorkerSpec(
                promptInputs.specText,
                task.specSections,
                promptRefs.specRefPath
              ),
              DESIGN_MD: promptInputs.designText,
              FEEDBACK:
                typeof feedback === "string" && feedback.trim().length > 0
                  ? feedback.trim()
                  : "None (initial implementation attempt).",
              CONTEXT_PACK:
                modelProfile === "leaf"
                  ? buildCompactWorkerContext({ state, manifest, task, refs: promptRefs })
                  : promptInputs.contextPackText,
            }
          );

          const promptArtifact = writeArtifact(
            questDir,
            `logs/prompt-artificer-a${attempt}-w${wave.index}-${task.id}.md`,
            redact(workerPromptBody, secretValues)
          );

          const stepName = `artificer-a${attempt}-w${wave.index}-${task.id}`;
          let adapterRes;
          let adapterErr = null;
          try {
            adapterRes = await invokeAdapter({
              role: "artificer",
              modelProfile,
              stage: "IMPLEMENTING",
              attempt,
              promptFile: promptArtifact.absPath,
              readOnlyRefFiles: promptRefs.hostRefs,
              cwd: worktreePath,
              permissionMode: "workspace_write",
              timeoutMs: workerTimeoutMs,
              step: stepName,
              logPrefix: stepName,
              signal: waveAbortController.signal,
            });
          } catch (err) {
            adapterErr = err;
          }

          const durationMs = adapterRes?.durationMs ?? Date.now() - taskStartMs;
          const workerModel = adapterRes?.resolvedModel ?? resolvedRoleMeta.model ?? null;
          const workerEffort = adapterRes?.resolvedEffort ?? resolvedRoleMeta.effort ?? null;
          const workerUsage = adapterRes?.usage ?? null;
          let notesArtifact = null;
          let workerSummary = "";
          if (adapterRes?.resultText !== undefined) {
            const prose = redact(String(adapterRes.resultText || ""), secretValues);
            workerSummary = prose;
            if (prose.trim().length > 0) {
              notesArtifact = writeArtifact(
                questDir,
                `artifacts/artificer-attempt-${attempt}-w${wave.index}-${task.id}.md`,
                prose
              );
            }
          }

          if (adapterErr || !adapterRes || adapterRes.status !== "ok") {
            const adapterStatus = adapterErr ? "crash" : (adapterRes?.status ?? "crash");
            const isAborted = adapterStatus === "aborted" || waveAbortController.signal.aborted;
            const workerStatus = isAborted ? "aborted" : "fail";
            const reason = adapterErr
              ? `Worker "${task.id}" (wave ${wave.index}) adapter threw: ${adapterErr.message}`
              : `Worker "${task.id}" (wave ${wave.index}) failed with status "${adapterStatus}"${adapterRes?.error ? `: ${adapterRes.error}` : ""}`;

            if (!isAborted) {
              waveAbortController.abort(new Error(reason));
            }

            await persist((latest) => {
              if (latest.artificer?.waves?.[waveKey]) {
                latest.artificer.waves[waveKey].tasks[task.id] = {
                  status: workerStatus,
                  filesChanged: [],
                  durationMs,
                  model: workerModel,
                  effort: workerEffort,
                  usage: workerUsage,
                };
              }
              return latest;
            });

            await emitEvent({
              questId: state.questId,
              eventType: "worker_completed",
              fromState: "IMPLEMENTING",
              toState: "IMPLEMENTING",
              actor: "artificer",
              adapter: state.adapter ?? null,
              step: stepName,
              attempt,
              waveIndex: wave.index,
              waveTotal: plan.waves.length,
              taskId: task.id,
              taskTitle: task.title,
              workersDone,
              workersTotal: wave.tasks.length,
              status: workerStatus,
              model: workerModel,
              effort: workerEffort,
              ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
              filesChanged: [],
              durationMs,
              gitShaBefore: waveBaseSha,
              gitShaAfter: waveBaseSha,
              summary: reason,
              artifactRefs: notesArtifact
                ? [
                    {
                      name: `artificer_notes_${attempt}_w${wave.index}_${task.id}`,
                      path: notesArtifact.path,
                      sha256: notesArtifact.sha256,
                    },
                  ]
                : [],
            });

            safeNotify(
              onProgress,
              {
                type: "step_failed",
                persona: "artificer",
                stage: "IMPLEMENTING",
                step: stepName,
                label: `Wave ${wave.index}/${plan.waves.length} · ${task.id}`,
                summary: reason,
                durationMs,
                attempt,
                waveIndex: wave.index,
                waveTotal: plan.waves.length,
                workersDone,
                workersTotal: wave.tasks.length,
                ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
                keepActive: true,
              },
              secretValues
            );

            return {
              ok: false,
              task,
              worktreePath,
              preIgnoredSet,
              status: workerStatus,
              adapterStatus,
              failureKind: isAborted ? "aborted" : "adapter",
              reason,
              durationMs,
            };
          }

          let auditResult;
          try {
            auditResult = await auditWriteChanges(
              worktreePath,
              state.baseSha,
              waveBaseSha,
              effectiveProtectedPaths,
              manifest?.testFilePatterns ?? [],
              preIgnoredSet,
              {
                ...gitOpts,
                ...(allowedCommittedProtectedPaths.length > 0
                  ? { allowedCommittedProtectedPaths }
                  : {}),
                ownedPaths: task.ownedPaths,
                allowZeroDiff: wave.kind === "integration" && priorWavesHadChanges,
              }
            );
          } catch (auditErr) {
            const reason = `Worker "${task.id}" (wave ${wave.index}) failed audit (${auditErr.code ?? "AUDIT_ERROR"}): ${auditErr.message}`;
            waveAbortController.abort(auditErr);

            await persist((latest) => {
              if (latest.artificer?.waves?.[waveKey]) {
                latest.artificer.waves[waveKey].tasks[task.id] = {
                  status: "fail",
                  filesChanged: [],
                  durationMs,
                  model: workerModel,
                  effort: workerEffort,
                  usage: workerUsage,
                };
              }
              return latest;
            });

            await emitEvent({
              questId: state.questId,
              eventType: "worker_completed",
              fromState: "IMPLEMENTING",
              toState: "IMPLEMENTING",
              actor: "artificer",
              adapter: state.adapter ?? null,
              step: stepName,
              attempt,
              waveIndex: wave.index,
              waveTotal: plan.waves.length,
              taskId: task.id,
              taskTitle: task.title,
              workersDone,
              workersTotal: wave.tasks.length,
              status: "fail",
              model: workerModel,
              effort: workerEffort,
              ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
              filesChanged: [],
              durationMs,
              gitShaBefore: waveBaseSha,
              gitShaAfter: waveBaseSha,
              summary: reason,
              artifactRefs: notesArtifact
                ? [
                    {
                      name: `artificer_notes_${attempt}_w${wave.index}_${task.id}`,
                      path: notesArtifact.path,
                      sha256: notesArtifact.sha256,
                    },
                  ]
                : [],
            });

            safeNotify(
              onProgress,
              {
                type: "step_failed",
                persona: "artificer",
                stage: "IMPLEMENTING",
                step: stepName,
                label: `Wave ${wave.index}/${plan.waves.length} · ${task.id}`,
                summary: reason,
                durationMs,
                attempt,
                waveIndex: wave.index,
                waveTotal: plan.waves.length,
                workersDone,
                workersTotal: wave.tasks.length,
                ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
                keepActive: true,
              },
              secretValues
            );

            return {
              ok: false,
              task,
              worktreePath,
              preIgnoredSet,
              status: "fail",
              adapterStatus: "ok",
              failureKind: SECURITY_AUDIT_CODES.has(auditErr.code) ? "security" : "audit",
              errorCode: auditErr.code,
              reason,
              durationMs,
            };
          }

          workersDone += 1;
          const doneSnapshot = workersDone;

          await persist((latest) => {
            if (latest.artificer?.waves?.[waveKey]) {
              latest.artificer.waves[waveKey].tasks[task.id] = {
                status: "completed",
                filesChanged: auditResult.filesChanged,
                durationMs,
                model: workerModel,
                effort: workerEffort,
                usage: workerUsage,
              };
            }
            return latest;
          });

          await emitEvent({
            questId: state.questId,
            eventType: "worker_completed",
            fromState: "IMPLEMENTING",
            toState: "IMPLEMENTING",
            actor: "artificer",
            adapter: state.adapter ?? null,
            step: stepName,
            attempt,
            waveIndex: wave.index,
            waveTotal: plan.waves.length,
            taskId: task.id,
            taskTitle: task.title,
            workersDone: doneSnapshot,
            workersTotal: wave.tasks.length,
            status: "ok",
            model: workerModel,
            effort: workerEffort,
            ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
            filesChanged: auditResult.filesChanged,
            durationMs,
            gitShaBefore: waveBaseSha,
            gitShaAfter: waveBaseSha,
            summary: `Worker "${task.id}" completed (${auditResult.filesChanged.length} file(s))`,
            artifactRefs: notesArtifact
              ? [
                  {
                    name: `artificer_notes_${attempt}_w${wave.index}_${task.id}`,
                    path: notesArtifact.path,
                    sha256: notesArtifact.sha256,
                  },
                ]
              : [],
          });

          safeNotify(
            onProgress,
            {
              type: "step_completed",
              persona: "artificer",
              stage: "IMPLEMENTING",
              step: stepName,
              label: `Wave ${wave.index}/${plan.waves.length} · ${task.id}`,
              detail: `${wave.kind} · ${doneSnapshot}/${wave.tasks.length} workers`,
              durationMs,
              attempt,
              waveIndex: wave.index,
              waveTotal: plan.waves.length,
              workersDone: doneSnapshot,
              workersTotal: wave.tasks.length,
              ...(adapterRes?.usage ? { usage: adapterRes.usage } : {}),
              keepActive: true,
            },
            secretValues
          );

          return {
            ok: true,
            task,
            worktreePath,
            preIgnoredSet,
            auditResult,
            summaryText: workerSummary,
            durationMs,
            model: workerModel,
            effort: workerEffort,
            usage: workerUsage,
          };
        },
        () => waveAbortController.signal.aborted
      );

      // Check for worker failures
      const failedWorkers = workerResults.filter((r) => r && !r.ok);
      const missingResults = workerResults.some((r) => !r);
      if (failedWorkers.length > 0 || missingResults) {
        const { pauseOrBlock, primary } = pickFailureOutcome(
          failedWorkers.length > 0
            ? failedWorkers
            : [{ status: "aborted", reason: `Wave ${wave.index} aborted before all workers finished.` }]
        );
        await archiveDirtyWorktrees(workerResults);

        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: `artificer-a${attempt}-w${wave.index}`,
            label: `Wave ${wave.index}/${plan.waves.length} · ${wave.name}`,
            summary: primary.reason,
            durationMs: Date.now() - waveStartMs,
            attempt,
            waveIndex: wave.index,
            waveTotal: plan.waves.length,
          },
          secretValues
        );

        return {
          ok: false,
          attempt,
          pauseOrBlock,
          reason: primary.reason,
          archivedDir: waveArchiveDir,
        };
      }

      // Runtime sibling overlap check before touching repoPath
      const pathOwner = new Map();
      const overlaps = [];
      for (const res of workerResults) {
        const touched = res.auditResult?.touchedPaths ?? res.auditResult?.filesChanged ?? [];
        for (const relPath of touched) {
          const normKey = relPath.replace(/\\/g, "/").toLowerCase();
          const prevOwner = pathOwner.get(normKey);
          if (prevOwner && prevOwner !== res.task.id) {
            overlaps.push(`${relPath} (${prevOwner} vs ${res.task.id})`);
          } else {
            pathOwner.set(normKey, res.task.id);
          }
        }
      }

      if (overlaps.length > 0) {
        const reason = `SIBLING_OVERLAP_VIOLATION in wave ${wave.index}: overlapping file modifications across sibling workers: ${overlaps.join(", ")}`;
        await archiveDirtyWorktrees(workerResults);
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: `artificer-a${attempt}-w${wave.index}`,
            label: `Wave ${wave.index}/${plan.waves.length} · ${wave.name}`,
            summary: reason,
            durationMs: Date.now() - waveStartMs,
            attempt,
            waveIndex: wave.index,
            waveTotal: plan.waves.length,
          },
          secretValues
        );
        return {
          ok: false,
          attempt,
          pauseOrBlock: "BLOCKED_DM",
          reason,
          archivedDir: waveArchiveDir,
        };
      }

      // Deterministic task-order merge onto repoPath
      const mainPreIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);
      try {
        for (let idx = 0; idx < workerResults.length; idx += 1) {
          const workerRes = workerResults[idx];
          if (!workerRes.auditResult?.zeroDiff) {
            await applyWorktreeChanges(repoPath, workerRes.worktreePath, waveBaseSha, gitOpts);
          }
        }

        postMergeAudit = await auditWriteChanges(
          repoPath,
          state.baseSha,
          waveBaseSha,
          effectiveProtectedPaths,
          manifest?.testFilePatterns ?? [],
          mainPreIgnoredSet,
          {
            ...gitOpts,
            ...(allowedCommittedProtectedPaths.length > 0
              ? { allowedCommittedProtectedPaths }
              : {}),
            allowZeroDiff: wave.kind === "integration" && priorWavesHadChanges,
          }
        );
      } catch (mergeErr) {
        const reason = `Wave ${wave.index} merge/audit failed: ${mergeErr.message}`;
        try {
          await archiveAndRollback(repoPath, waveBaseSha, waveArchiveDir, mainPreIgnoredSet, gitOpts);
        } catch {
          // Best-effort rollback on merge failure
        }
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "artificer",
            stage: "IMPLEMENTING",
            step: `artificer-a${attempt}-w${wave.index}`,
            label: `Wave ${wave.index}/${plan.waves.length} · ${wave.name}`,
            summary: reason,
            durationMs: Date.now() - waveStartMs,
            attempt,
            waveIndex: wave.index,
            waveTotal: plan.waves.length,
          },
          secretValues
        );
        return {
          ok: false,
          attempt,
          pauseOrBlock: "BLOCKED_DM",
          reason,
          archivedDir: waveArchiveDir,
        };
      }
    } finally {
      signalContext?.abortControllers?.delete(waveAbortController);
      for (const [, wtPath] of createdWorktrees.entries()) {
        try {
          await runWithGitLock(() => removeWorktree(worktreeOwnerRepoPath, wtPath, gitOpts));
        } catch {
          // Best-effort worktree teardown
        }
        signalContext?.activeWorktrees?.delete(wtPath);
      }
    }

    // Per-wave checkpoint commit
    const waveDurationMs = Date.now() - waveStartMs;
    totalWorkersExecuted += wave.tasks.length;
    for (const res of workerResults) {
      if (res?.summaryText && res.summaryText.trim().length > 0) {
        waveSummaries.push(`### Wave ${wave.index} · ${res.task.id}\n\n${res.summaryText.trim()}`);
      }
    }

    if (!postMergeAudit.zeroDiff) {
      const wavePatchRel = `artifacts/attempt-${attempt}-wave-${wave.index}.patch`;
      const wavePatchAbs = path.join(questDir, wavePatchRel);
      const { sha: waveCheckpointSha } = await createCheckpointCommit(
        repoPath,
        attempt,
        wavePatchAbs,
        {
          ...gitOpts,
          waveNumber: wave.index,
        }
      );
      const wavePatchSha256 = computeSha256(wavePatchAbs);

      await persist((latest) => {
        latest.lastCheckpointSha = waveCheckpointSha;
        if (latest.artificer?.waves?.[waveKey]) {
          latest.artificer.waves[waveKey].status = "completed";
          latest.artificer.waves[waveKey].checkpointSha = waveCheckpointSha;
          latest.artificer.waves[waveKey].patchPath = wavePatchRel;
          latest.artificer.waves[waveKey].patchSha256 = wavePatchSha256;
          latest.artificer.waves[waveKey].filesChanged = postMergeAudit.filesChanged;
          latest.artificer.waves[waveKey].completedAt = new Date().toISOString();
        }
        return latest;
      });

      await emitEvent({
        questId: state.questId,
        eventType: "wave_checkpointed",
        fromState: "IMPLEMENTING",
        toState: "IMPLEMENTING",
        actor: "artificer",
        adapter: state.adapter ?? null,
        attempt,
        waveIndex: wave.index,
        waveTotal: plan.waves.length,
        waveName: wave.name,
        waveKind: wave.kind,
        status: "ok",
        filesChanged: postMergeAudit.filesChanged,
        durationMs: waveDurationMs,
        gitShaBefore: waveBaseSha,
        gitShaAfter: waveCheckpointSha,
        summary: `Checkpointed wave ${wave.index}/${plan.waves.length} (${wave.name}: ${postMergeAudit.filesChanged.length} file(s))`,
        artifactRefs: [
          {
            name: `attempt_${attempt}_wave_${wave.index}_patch`,
            path: wavePatchRel,
            sha256: wavePatchSha256,
          },
        ],
      });
    } else {
      await persist((latest) => {
        if (latest.artificer?.waves?.[waveKey]) {
          latest.artificer.waves[waveKey].status = "noop";
          latest.artificer.waves[waveKey].checkpointSha = waveBaseSha;
          latest.artificer.waves[waveKey].filesChanged = [];
          latest.artificer.waves[waveKey].completedAt = new Date().toISOString();
        }
        return latest;
      });

      await emitEvent({
        questId: state.questId,
        eventType: "wave_checkpointed",
        fromState: "IMPLEMENTING",
        toState: "IMPLEMENTING",
        actor: "artificer",
        adapter: state.adapter ?? null,
        attempt,
        waveIndex: wave.index,
        waveTotal: plan.waves.length,
        waveName: wave.name,
        waveKind: wave.kind,
        status: "noop",
        filesChanged: [],
        durationMs: waveDurationMs,
        gitShaBefore: waveBaseSha,
        gitShaAfter: waveBaseSha,
        summary: `Wave ${wave.index}/${plan.waves.length} (${wave.name}) produced no additional changes (noop)`,
        artifactRefs: [],
      });
    }

    safeNotify(
      onProgress,
      {
        type: "step_completed",
        persona: "artificer",
        stage: "IMPLEMENTING",
        step: `artificer-a${attempt}-w${wave.index}`,
        label: `Wave ${wave.index}/${plan.waves.length} · ${wave.name} (${postMergeAudit.filesChanged.length} file(s))`,
        durationMs: waveDurationMs,
        attempt,
        waveIndex: wave.index,
        waveTotal: plan.waves.length,
      },
      secretValues
    );
  }

  return await finalizeAttempt({
    attemptBaseSha,
    finalCheckpointSha: state.lastCheckpointSha || attemptBaseSha,
    mode: "waves",
    totalWaves: plan.waves.length,
    totalWorkers: totalWorkersExecuted,
    maxWorkers: effectiveParallel.maxWorkers,
    summaryText: waveSummaries.join("\n\n"),
    durationMs: Date.now() - attemptStartMs,
  });
}
