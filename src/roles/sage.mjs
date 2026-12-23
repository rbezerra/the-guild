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
  appendEventSerialized,
  computeSha256,
  writeArtifact,
  writeStateSerialized,
} from "../core/store.mjs";
import { addUsage, summarizeUsageForScope } from "../core/usage.mjs";
import {
  DEFAULT_GOLDFISH_CONCURRENCY,
  DEFAULT_RETRY_LIMITS,
  DEFAULT_TIMEOUTS_SEC,
  findUnresolvedCheckpoints,
  isValidGoldfishConcurrency,
  validateMarkdownArtifact,
} from "../core/validators.mjs";

const SEVERITY_BULLET_RE = /^[-*]\s*\[(BLOCKER|MAJOR|NIT)\]/gim;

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

function countSeverities(markdown) {
  const counts = { BLOCKER: 0, MAJOR: 0, NIT: 0 };
  if (typeof markdown !== "string") {
    return counts;
  }
  SEVERITY_BULLET_RE.lastIndex = 0;
  let match;
  while ((match = SEVERITY_BULLET_RE.exec(markdown)) !== null) {
    const sev = match[1].toUpperCase();
    if (Object.hasOwn(counts, sev)) {
      counts[sev] += 1;
    }
  }
  return counts;
}

function normalizeLensOutputs(lensOutputs) {
  if (Array.isArray(lensOutputs)) {
    return lensOutputs.map((entry) => ({
      lens: String(entry?.lens ?? entry?.name ?? "unknown"),
      markdown: String(entry?.markdown ?? ""),
    }));
  }
  if (lensOutputs && typeof lensOutputs === "object") {
    return Object.entries(lensOutputs).map(([lens, markdown]) => ({
      lens,
      markdown: String(markdown ?? ""),
    }));
  }
  return [];
}

/**
 * Compile Goldfish lens Markdown reviews into a deterministic summary with a
 * BLOCKER / MAJOR / NIT severity-count Markdown table followed by per-lens H2 sections.
 *
 * @param {Array<{ lens: string, markdown: string }> | Record<string, string>} lensOutputs
 * @returns {string}
 */
export function compileGoldfishSummary(lensOutputs) {
  const entries = normalizeLensOutputs(lensOutputs);
  const totals = { BLOCKER: 0, MAJOR: 0, NIT: 0 };

  const tableLines = [
    "# Goldfish Review Summary",
    "",
    "| Lens | BLOCKER | MAJOR | NIT |",
    "| :--- | :---: | :---: | :---: |",
  ];

  const sections = [];

  for (const { lens, markdown } of entries) {
    const counts = countSeverities(markdown);
    totals.BLOCKER += counts.BLOCKER;
    totals.MAJOR += counts.MAJOR;
    totals.NIT += counts.NIT;
    tableLines.push(`| ${lens} | ${counts.BLOCKER} | ${counts.MAJOR} | ${counts.NIT} |`);

    const normalizedMd = markdown.replace(/\r\n/g, "\n").trim();
    sections.push(`## Lens: ${lens}\n\n${normalizedMd}`);
  }

  tableLines.push(`| **Total** | **${totals.BLOCKER}** | **${totals.MAJOR}** | **${totals.NIT}** |`);

  const body = [tableLines.join("\n"), ...sections].join("\n\n");
  return body.endsWith("\n") ? body : `${body}\n`;
}

function createLinkedAbortController(signalContext) {
  const controller = new AbortController();
  if (signalContext?.aborted) {
    controller.abort(new Error("Interrupted by signal"));
  }
  if (signalContext?.abortControllers && typeof signalContext.abortControllers.add === "function") {
    signalContext.abortControllers.add(controller);
  }
  return {
    controller,
    signal: controller.signal,
    dispose() {
      if (
        signalContext?.abortControllers &&
        typeof signalContext.abortControllers.delete === "function"
      ) {
        signalContext.abortControllers.delete(controller);
      }
    },
  };
}

async function runWithConcurrencyCap(items, cap, workerFn, shouldStop) {
  let cursor = 0;
  const workerCount = Math.min(cap, items.length);
  const slots = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (typeof shouldStop === "function" && shouldStop()) {
        return;
      }
      const idx = cursor;
      if (idx >= items.length) {
        return;
      }
      cursor += 1;
      await workerFn(items[idx]);
    }
  });
  await Promise.allSettled(slots);
}

/**
 * Computes the merged wall-clock span (in ms) covered by one or more
 * `[startMs, endMs]` intervals so overlapping parallel invocations are counted
 * once while gaps spent in control-plane git/disk checks are excluded.
 *
 * @param {Array<[number, number]>} intervals
 * @returns {number}
 */
function computeUnionDurationMs(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) {
    return 0;
  }
  const valid = intervals
    .filter(
      (pair) =>
        Array.isArray(pair) &&
        Number.isFinite(pair[0]) &&
        Number.isFinite(pair[1]) &&
        pair[1] > pair[0]
    )
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) {
    return 0;
  }
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      if (e > curEnd) {
        curEnd = e;
      }
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**
 * Execute the Sage & Goldfish EGM analysis phase (`initial`, `revise`, or `re_audit`)
 * with per-substep SHA-256 checkpointing, bounded Markdown validation retries,
 * optional bounded parallel Goldfish lenses, and post-call read-only Git enforcement.
 *
 * @param {object} params
 * @returns {Promise<
 *   | { ok: true, state: object, specPath: string, baselinePath: string, unresolvedCheckpoints: string[], specMarkdown: string, durationMs?: number, usage: object | null, taskBreakdown: Record<string, object> }
 *   | { ok: false, pauseOrBlock: "PAUSED_QUOTA" | "BLOCKED_DM", reason: string, state: object, archivedDir?: string }
 * >}
 */
export async function runSagePhase({
  guildRoot,
  questDir,
  state,
  manifest,
  repoPath,
  gitGlobalArgs = [],
  mode = "initial",
  nextState = "AWAITING_SPEC_APPROVAL",
  goldfishConcurrency = undefined,
  invokeAdapter,
  secretValues = [],
  persistState,
  recordEvent,
  onPersonaComplete = null,
  onProgress = null,
  signalContext = null,
}) {
  if (mode !== "initial" && mode !== "revise" && mode !== "re_audit") {
    throw new Error(`Invalid Sage mode "${String(mode)}". Expected "initial", "revise", or "re_audit".`);
  }
  if (typeof invokeAdapter !== "function") {
    throw new TypeError("runSagePhase requires an invokeAdapter callback.");
  }

  function mirrorPersistedState(saved) {
    if (!saved || typeof saved !== "object") {
      return;
    }
    if (saved.substeps !== undefined) {
      state.substeps = structuredClone(saved.substeps);
    }
    if (saved.retryCounts !== undefined) {
      state.retryCounts = structuredClone(saved.retryCounts);
    }
    if (saved.tokenUsage !== undefined) {
      state.tokenUsage = structuredClone(saved.tokenUsage);
    }
    if (saved.updatedAt !== undefined) {
      state.updatedAt = saved.updatedAt;
    }
  }

  const hasCustomPersist = typeof persistState === "function";
  const persistSupportsUpdater = !hasCustomPersist || persistState.supportsUpdater === true;

  const persist = async (stateOrUpdater) => {
    if (typeof stateOrUpdater === "function") {
      if (hasCustomPersist && !persistSupportsUpdater) {
        const updated = await stateOrUpdater(state);
        const next = updated !== undefined ? updated : state;
        next.updatedAt = new Date().toISOString();
        const saved = await persistState(next);
        if (saved && saved !== state) {
          mirrorPersistedState(saved);
        }
        return saved ?? next;
      }
      const wrappedUpdater = async (latest) => {
        const updated = await stateOrUpdater(latest);
        const next = updated !== undefined ? updated : latest;
        next.updatedAt = new Date().toISOString();
        return next;
      };
      const saved = hasCustomPersist
        ? await persistState(wrappedUpdater)
        : await writeStateSerialized(questDir, wrappedUpdater);
      mirrorPersistedState(saved);
      return saved;
    }

    const target = stateOrUpdater ?? state;
    target.updatedAt = new Date().toISOString();
    const saved = hasCustomPersist
      ? await persistState(target)
      : await writeStateSerialized(questDir, target);
    if (saved?.tokenUsage) {
      state.tokenUsage = structuredClone(saved.tokenUsage);
    }
    return saved ?? target;
  };

  const emitEvent = typeof recordEvent === "function"
    ? async (event) => recordEvent(event)
    : async (event) => appendEventSerialized(questDir, event, secretValues);

  const gitOpts = { guildRoot, gitGlobalArgs, secretValues };
  const expectedHeadSha = await getHeadSha(repoPath, gitOpts);
  const preIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);

  const rev = String(state.specRevision ?? 1);
  function ensureSubstepsRev(target) {
    if (!target.substeps || typeof target.substeps !== "object") {
      target.substeps = {};
    }
    if (!target.substeps[rev] || typeof target.substeps[rev] !== "object") {
      target.substeps[rev] = { mode, lenses: {} };
    } else {
      target.substeps[rev].mode = mode;
      if (!target.substeps[rev].lenses || typeof target.substeps[rev].lenses !== "object") {
        target.substeps[rev].lenses = {};
      }
    }
    return target.substeps[rev];
  }

  await persist((latest) => {
    ensureSubstepsRev(latest);
    return latest;
  });

  const contextPackInfo = await ensureFreshContextPack(
    questDir,
    repoPath,
    manifest,
    state.issueSnapshot,
    secretValues
  );
  const contextPackText = fs.readFileSync(contextPackInfo.absPath, "utf8").replace(/\r\n/g, "\n");

  const sageTimeoutMs = (manifest?.timeoutsSec?.sage ?? DEFAULT_TIMEOUTS_SEC.sage) * 1000;
  const goldfishTimeoutMs = (manifest?.timeoutsSec?.goldfish ?? DEFAULT_TIMEOUTS_SEC.goldfish) * 1000;
  const specRetryLimit =
    (manifest?.retryLimits?.spec ?? DEFAULT_RETRY_LIMITS.spec) +
    (state.grantedRetries?.spec ?? 0);

  async function runMarkdownStep({
    stepId,
    role,
    templateRelPath,
    templateVars,
    outputRelPaths,
    timeoutMs,
    onSuccess,
    progressMeta = {},
    signal = null,
    deferRollback = false,
    suppressStepStarted = false,
    keepActiveOnComplete = false,
    onInvokeTiming = null,
  }) {
    let validationFeedback = "";
    let stepUsage = null;
    let localRetry = 0;
    const stepLabel = progressMeta.label || stepId;
    const completedLabel = progressMeta.completedLabel || stepLabel;
    const lensMeta = progressMeta.lens !== undefined ? { lens: progressMeta.lens } : {};
    const extraMeta = {
      ...(progressMeta.lensIndex !== undefined ? { lensIndex: progressMeta.lensIndex } : {}),
      ...(progressMeta.lensTotal !== undefined ? { lensTotal: progressMeta.lensTotal } : {}),
    };
    const keepActivePatch = keepActiveOnComplete ? { keepActive: true } : {};

    const makeAbortedResult = () => ({
      ok: false,
      aborted: true,
      adapterStatus: "aborted",
      pauseOrBlock: "BLOCKED_DM",
      reason: `${role} step "${stepId}" aborted by control plane`,
    });

    async function handleImmediateMutationCheckOnAbort(adapterRes) {
      if (deferRollback) {
        return null;
      }
      try {
        await assertUnchangedRepo(repoPath, expectedHeadSha, { ...gitOpts, preIgnoredSet });
        return null;
      } catch (mutationErr) {
        const archiveDir = path.join(questDir, "artifacts", `aborted-ANALYZING-rev${rev}-${stepId}`);
        try {
          await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);
        } catch {
          // Best-effort rollback if repo mutation check failed
        }
        const singleUsage = adapterRes?.usage;
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: role,
          adapter: state.adapter ?? null,
          step: stepId,
          ...lensMeta,
          attempt: Number(rev),
          status: "rollback",
          model: adapterRes?.resolvedModel ?? null,
          effort: adapterRes?.resolvedEffort ?? null,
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
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: mutationErr.message,
            durationMs: adapterRes?.durationMs ?? 0,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
            ...keepActivePatch,
          },
          secretValues
        );
        return {
          ok: false,
          pauseOrBlock: "BLOCKED_DM",
          reason: mutationErr.message,
          archivedDir: archiveDir,
        };
      }
    }

    if (!suppressStepStarted) {
      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: role,
          stage: "ANALYZING",
          step: stepId,
          label: stepLabel,
          ...(progressMeta.detail !== undefined ? { detail: progressMeta.detail } : {}),
          ...extraMeta,
        },
        secretValues
      );
    }

    while (true) {
      if (signal?.aborted) {
        return makeAbortedResult();
      }

      let promptBody = renderPromptTemplate(path.join(guildRoot, templateRelPath), templateVars);
      if (validationFeedback) {
        promptBody = `${promptBody.trimEnd()}\n\n${validationFeedback}\n`;
      }
      const redactedPrompt = redact(promptBody, secretValues);
      const promptArtifact = writeArtifact(questDir, `logs/prompt-${stepId}.md`, redactedPrompt);
      const logPrefix = localRetry === 0 ? stepId : `${stepId}-r${localRetry}`;

      const invokeStartMs = Date.now();
      let adapterRes;
      try {
        adapterRes = await invokeAdapter({
          role,
          promptFile: promptArtifact.absPath,
          cwd: repoPath,
          permissionMode: "read_only",
          timeoutMs,
          stage: "ANALYZING",
          revision: Number(rev),
          step: stepId,
          logPrefix,
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if (signal?.aborted) {
          const rollbackRes = await handleImmediateMutationCheckOnAbort(null);
          return rollbackRes ?? makeAbortedResult();
        }
        const reason = `${role} adapter invocation threw an error during ${stepId}: ${err?.message || String(err)}`;
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: role,
          adapter: state.adapter ?? null,
          step: stepId,
          ...lensMeta,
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
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: reason,
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
            ...keepActivePatch,
          },
          secretValues
        );
        return {
          ok: false,
          adapterStatus: "crash",
          pauseOrBlock: "BLOCKED_DM",
          reason,
        };
      }
      if (typeof onInvokeTiming === "function") {
        onInvokeTiming(invokeStartMs, Date.now());
      }

      stepUsage = addUsage(stepUsage, adapterRes?.usage);
      const singleUsage = adapterRes?.usage;
      const model = adapterRes?.resolvedModel ?? null;
      const effort = adapterRes?.resolvedEffort ?? null;

      if (adapterRes?.status === "aborted" || signal?.aborted) {
        const rollbackRes = await handleImmediateMutationCheckOnAbort(adapterRes);
        return rollbackRes ?? makeAbortedResult();
      }

      try {
        await assertUnchangedRepo(repoPath, expectedHeadSha, { ...gitOpts, preIgnoredSet });
      } catch (mutationErr) {
        if (deferRollback) {
          await emitEvent({
            questId: state.questId,
            eventType: "invocation_failed",
            fromState: "ANALYZING",
            toState: "ANALYZING",
            stage: "ANALYZING",
            actor: role,
            adapter: state.adapter ?? null,
            step: stepId,
            ...lensMeta,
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
              persona: role,
              stage: "ANALYZING",
              step: stepId,
              label: stepLabel,
              summary: mutationErr.message,
              durationMs: adapterRes?.durationMs ?? 0,
              ...(singleUsage ? { usage: singleUsage } : {}),
              ...(stepUsage ? { stepUsage } : {}),
              ...extraMeta,
              ...keepActivePatch,
            },
            secretValues
          );
          return {
            ok: false,
            mutationDetected: true,
            pauseOrBlock: "BLOCKED_DM",
            reason: mutationErr.message,
            stepId,
          };
        }

        const archiveDir = path.join(questDir, "artifacts", `aborted-ANALYZING-rev${rev}-${stepId}`);
        try {
          await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);
        } catch {
          // Best-effort rollback if repo mutation check failed
        }
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: role,
          adapter: state.adapter ?? null,
          step: stepId,
          ...lensMeta,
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
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: mutationErr.message,
            durationMs: adapterRes?.durationMs ?? 0,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
            ...keepActivePatch,
          },
          secretValues
        );
        return {
          ok: false,
          pauseOrBlock: "BLOCKED_DM",
          reason: mutationErr.message,
          archivedDir: archiveDir,
        };
      }

      if (!adapterRes || adapterRes.status !== "ok") {
        const status = adapterRes?.status ?? "crash";
        const detail = adapterRes?.error ? `: ${adapterRes.error}` : "";
        const reason = `${role} step "${stepId}" failed with adapter status "${status}"${detail}`;
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: role,
          adapter: state.adapter ?? null,
          step: stepId,
          ...lensMeta,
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
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: reason,
            durationMs: adapterRes?.durationMs,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
            ...keepActivePatch,
          },
          secretValues
        );
        return {
          ok: false,
          adapterStatus: status,
          pauseOrBlock: mapAdapterFailureToPauseOrBlock(status),
          reason,
        };
      }

      const validation = validateMarkdownArtifact(adapterRes.resultText);
      if (validation.ok) {
        const cleanMarkdown = redact(validation.markdown, secretValues);
        const writtenArtifacts = outputRelPaths.map((relPath) =>
          writeArtifact(questDir, relPath, cleanMarkdown)
        );
        const extraCompleted = (await onSuccess(writtenArtifacts, cleanMarkdown, adapterRes)) ?? {};
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: completedLabel,
            durationMs: adapterRes.durationMs ?? 0,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
            ...keepActivePatch,
            ...(extraCompleted && typeof extraCompleted === "object" ? extraCompleted : {}),
          },
          secretValues
        );
        return {
          ok: true,
          markdown: cleanMarkdown,
          artifacts: writtenArtifacts,
          durationMs: adapterRes.durationMs ?? 0,
          usage: stepUsage ?? singleUsage ?? null,
        };
      }

      if (signal?.aborted) {
        return makeAbortedResult();
      }

      let nextRetryCount = 0;
      await persist((latest) => {
        if (!latest.retryCounts || typeof latest.retryCounts !== "object") {
          latest.retryCounts = {
            spec: 0,
            illusionist: 0,
            gauntlet: 0,
            paladin: 0,
            prRework: 0,
            artificerAttempts: 0,
          };
        }
        nextRetryCount = (latest.retryCounts.spec ?? 0) + 1;
        latest.retryCounts.spec = nextRetryCount;
        return latest;
      });

      const invalidRaw = redact(String(adapterRes.resultText ?? ""), secretValues);
      writeArtifact(questDir, `logs/invalid-${stepId}-retry${nextRetryCount}.txt`, invalidRaw);

      const errorSummary = validation.errors.join("; ");
      const isCapExhausted = nextRetryCount >= specRetryLimit;
      const failSummary = isCapExhausted
        ? `Markdown validation failed in "${stepId}" (${errorSummary}); spec retry limit (${specRetryLimit}) reached.`
        : `Markdown validation failed in "${stepId}" (${errorSummary}); retry ${nextRetryCount}/${specRetryLimit}.`;
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "ANALYZING",
        toState: "ANALYZING",
        stage: "ANALYZING",
        actor: role,
        adapter: state.adapter ?? null,
        step: stepId,
        ...lensMeta,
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
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: failSummary,
            durationMs: adapterRes.durationMs ?? 0,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
            ...keepActivePatch,
          },
          secretValues
        );
        return {
          ok: false,
          adapterStatus: "invalid_markdown",
          pauseOrBlock: "BLOCKED_DM",
          reason: failSummary,
        };
      }

      safeNotify(
        onProgress,
        {
          type: "step_retry",
          retryKind: "validation",
          persona: role,
          stage: "ANALYZING",
          step: stepId,
          label: stepLabel,
          detail: `Markdown retry ${nextRetryCount}/${specRetryLimit}`,
          retryAttempt: nextRetryCount,
          retryMax: specRetryLimit,
          durationMs: adapterRes.durationMs ?? 0,
          ...(singleUsage ? { usage: singleUsage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
          ...extraMeta,
          ...keepActivePatch,
        },
        secretValues
      );

      localRetry += 1;
      validationFeedback = [
        "## Previous Output Validation Failure",
        `Your previous output was rejected because: ${errorSummary}`,
        "Return ONLY valid raw Markdown starting with a `# ` top-level heading and containing at least 40 non-whitespace characters.",
      ].join("\n");
    }
  }

  async function runGoldfishLenses(draftMarkdown) {
    const rawLenses =
      Array.isArray(state.lenses) && state.lenses.length > 0
        ? state.lenses
        : manifest?.defaultLenses ?? ["combined"];
    const lenses = [...new Set(rawLenses)];

    const rawConcurrency =
      goldfishConcurrency ??
      state.goldfishConcurrency ??
      manifest?.goldfishConcurrency ??
      DEFAULT_GOLDFISH_CONCURRENCY;
    const requestedConcurrency = isValidGoldfishConcurrency(rawConcurrency)
      ? rawConcurrency
      : DEFAULT_GOLDFISH_CONCURRENCY;

    const orderedOutputs = new Array(lenses.length);
    const uncachedItems = [];
    let completedCount = 0;

    for (let idx = 0; idx < lenses.length; idx += 1) {
      const lens = lenses[idx];
      const lensIndex = idx + 1;
      const lensTotal = lenses.length;
      const lensLabel = `lens ${lensIndex}/${lensTotal}: ${lens}`;
      const relPath = `artifacts/goldfish-${lens}.md`;
      const existingRecord = state.substeps?.[rev]?.lenses?.[lens];
      const stepId = rev === "1" ? `goldfish-${lens}` : `goldfish-${lens}-rev${rev}`;

      if (isSubstepCompleted(questDir, existingRecord)) {
        const existingMd = fs.readFileSync(path.join(questDir, relPath), "utf8").replace(/\r\n/g, "\n");
        const counts = countSeverities(existingMd);
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "goldfish",
            stage: "ANALYZING",
            step: stepId,
            label: lensLabel,
            lensIndex,
            lensTotal,
            counts,
            cached: true,
          },
          secretValues
        );
        orderedOutputs[idx] = {
          lens,
          stepId,
          markdown: existingMd,
          counts,
          durationMs: undefined,
          usage: null,
        };
        completedCount += 1;
        continue;
      }

      uncachedItems.push({
        lens,
        idx,
        lensIndex,
        lensTotal,
        lensLabel,
        stepId,
        relPath,
      });
    }

    if (uncachedItems.length === 0) {
      return { ok: true, lensOutputs: orderedOutputs, parallelExecuted: false };
    }

    const effectiveConcurrency = Math.min(requestedConcurrency, uncachedItems.length);

    // Sequential fast-path preserves exact existing progress event shapes & ordering
    if (effectiveConcurrency === 1) {
      const linked = createLinkedAbortController(signalContext);
      try {
        for (const item of uncachedItems) {
          const stepRes = await runMarkdownStep({
            stepId: item.stepId,
            role: "goldfish",
            templateRelPath: `prompts/egm/goldfish-${item.lens}.md`,
            templateVars: {
              LENS: item.lens,
              CONTEXT_PACK: contextPackText,
              SPEC_DRAFT: draftMarkdown,
            },
            outputRelPaths: [item.relPath],
            timeoutMs: goldfishTimeoutMs,
            signal: linked.signal,
            progressMeta: {
              label: "Auditing spec draft",
              detail: item.lensLabel,
              completedLabel: item.lensLabel,
              lens: item.lens,
              lensIndex: item.lensIndex,
              lensTotal: item.lensTotal,
            },
            onSuccess: async ([written], markdown, adapterRes) => {
              await persist((latest) => {
                ensureSubstepsRev(latest);
                latest.substeps[rev].lenses[item.lens] = {
                  path: written.path,
                  sha256: written.sha256,
                };
                return latest;
              });

              const counts = countSeverities(markdown);
              await emitEvent({
                questId: state.questId,
                eventType: "goldfish_completed",
                fromState: "ANALYZING",
                toState: "ANALYZING",
                actor: "goldfish",
                adapter: state.adapter ?? null,
                step: item.stepId,
                lens: item.lens,
                attempt: Number(rev),
                status: "ok",
                model: adapterRes.resolvedModel ?? null,
                effort: adapterRes.resolvedEffort ?? null,
                durationMs: adapterRes.durationMs ?? 0,
                gitShaBefore: expectedHeadSha,
                gitShaAfter: expectedHeadSha,
                ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
                summary: `Goldfish ${item.lens} completed (BLOCKER: ${counts.BLOCKER}, MAJOR: ${counts.MAJOR}, NIT: ${counts.NIT})`,
                artifactRefs: [{ name: `goldfish_${item.lens}`, path: written.path, sha256: written.sha256 }],
              });
              return { counts };
            },
          });

          if (!stepRes.ok) {
            return { ok: false, ...stepRes };
          }
          orderedOutputs[item.idx] = {
            lens: item.lens,
            stepId: item.stepId,
            markdown: stepRes.markdown,
            counts: countSeverities(stepRes.markdown),
            durationMs: stepRes.durationMs,
            usage: stepRes.usage ?? null,
          };
        }

        return { ok: true, lensOutputs: orderedOutputs, parallelExecuted: false };
      } finally {
        linked.dispose();
      }
    }

    // Bounded parallel path (effectiveConcurrency > 1)
    const batchStartMs = Date.now();
    const invokeIntervals = [];
    const linked = createLinkedAbortController(signalContext);
    const lensAbortController = linked.controller;
    const failures = [];

    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "goldfish",
        stage: "ANALYZING",
        step: "goldfish-lenses",
        label: "Auditing spec draft (parallel)",
        detail: `${completedCount}/${lenses.length} lenses · cap=${effectiveConcurrency}`,
        lensIndex: Math.min(lenses.length, completedCount + 1),
        lensTotal: lenses.length,
      },
      secretValues
    );

    try {
      await runWithConcurrencyCap(
        uncachedItems,
        effectiveConcurrency,
        async (item) => {
          const stepRes = await runMarkdownStep({
            stepId: item.stepId,
            role: "goldfish",
            templateRelPath: `prompts/egm/goldfish-${item.lens}.md`,
            templateVars: {
              LENS: item.lens,
              CONTEXT_PACK: contextPackText,
              SPEC_DRAFT: draftMarkdown,
            },
            outputRelPaths: [item.relPath],
            timeoutMs: goldfishTimeoutMs,
            signal: lensAbortController.signal,
            deferRollback: true,
            suppressStepStarted: true,
            keepActiveOnComplete: true,
            onInvokeTiming: (startMs, endMs) => {
              invokeIntervals.push([startMs, endMs]);
            },
            progressMeta: {
              label: "Auditing spec draft",
              detail: item.lensLabel,
              completedLabel: item.lensLabel,
              lens: item.lens,
              lensTotal: item.lensTotal,
            },
            onSuccess: async ([written], markdown, adapterRes) => {
              await persist((latest) => {
                ensureSubstepsRev(latest);
                latest.substeps[rev].lenses[item.lens] = {
                  path: written.path,
                  sha256: written.sha256,
                };
                return latest;
              });

              const counts = countSeverities(markdown);
              await emitEvent({
                questId: state.questId,
                eventType: "goldfish_completed",
                fromState: "ANALYZING",
                toState: "ANALYZING",
                actor: "goldfish",
                adapter: state.adapter ?? null,
                step: item.stepId,
                lens: item.lens,
                attempt: Number(rev),
                status: "ok",
                model: adapterRes.resolvedModel ?? null,
                effort: adapterRes.resolvedEffort ?? null,
                durationMs: adapterRes.durationMs ?? 0,
                gitShaBefore: expectedHeadSha,
                gitShaAfter: expectedHeadSha,
                ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
                summary: `Goldfish ${item.lens} completed (BLOCKER: ${counts.BLOCKER}, MAJOR: ${counts.MAJOR}, NIT: ${counts.NIT})`,
                artifactRefs: [{ name: `goldfish_${item.lens}`, path: written.path, sha256: written.sha256 }],
              });

              completedCount += 1;
              return {
                counts,
                keepActive: true,
                lensIndex: Math.min(lenses.length, completedCount + 1),
                lensTotal: lenses.length,
                detail: `${completedCount}/${lenses.length} lenses · cap=${effectiveConcurrency}`,
              };
            },
          });

          if (stepRes.ok) {
            orderedOutputs[item.idx] = {
              lens: item.lens,
              stepId: item.stepId,
              markdown: stepRes.markdown,
              counts: countSeverities(stepRes.markdown),
              durationMs: stepRes.durationMs,
              usage: stepRes.usage ?? null,
            };
          } else {
            failures.push({
              idx: item.idx,
              lens: item.lens,
              stepId: item.stepId,
              ...stepRes,
            });
            if (!lensAbortController.signal.aborted) {
              lensAbortController.abort(
                new Error(stepRes.reason || `Goldfish lens "${item.lens}" failed`)
              );
            }
          }
        },
        () => lensAbortController.signal.aborted
      );
    } finally {
      linked.dispose();
    }

    // Post-batch serialized state sync: zero concurrent writers remain, so mirroring
    // latest disk state eliminates any out-of-order in-memory regression.
    await persist((latest) => latest);

    // Unconditional post-abort repo mutation check + single serialized rollback.
    let postBatchMutationErr = null;
    try {
      await assertUnchangedRepo(repoPath, expectedHeadSha, { ...gitOpts, preIgnoredSet });
    } catch (err) {
      postBatchMutationErr = err;
    }

    const mutationFailures = failures
      .filter((f) => f.mutationDetected === true)
      .sort((a, b) => a.idx - b.idx);

    if (postBatchMutationErr || mutationFailures.length > 0) {
      const sortedAllFailures = [...failures].sort((a, b) => a.idx - b.idx);
      const rollbackStepId =
        mutationFailures[0]?.stepId ??
        sortedAllFailures[0]?.stepId ??
        "goldfish-lenses";
      const rollbackLens =
        mutationFailures[0]?.lens ??
        sortedAllFailures[0]?.lens ??
        undefined;
      const archiveDir = path.join(
        questDir,
        "artifacts",
        `aborted-ANALYZING-rev${rev}-${rollbackStepId}`
      );
      try {
        await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);
      } catch {
        // Best-effort rollback if repo mutation check failed
      }
      const mutationReason =
        mutationFailures[0]?.reason ??
        postBatchMutationErr?.message ??
        "Read-only repository check failed during parallel Goldfish lenses.";
      if (mutationFailures.length === 0) {
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: "goldfish",
          adapter: state.adapter ?? null,
          step: rollbackStepId,
          ...(rollbackLens !== undefined ? { lens: rollbackLens } : {}),
          attempt: Number(rev),
          status: "rollback",
          model: null,
          effort: null,
          durationMs: Date.now() - batchStartMs,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: mutationReason,
        });
      }
      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "goldfish",
          stage: "ANALYZING",
          step: "goldfish-lenses",
          label: "Auditing spec draft (parallel)",
          summary: mutationReason,
          durationMs: Date.now() - batchStartMs,
          lensIndex: Math.min(lenses.length, completedCount + 1),
          lensTotal: lenses.length,
        },
        secretValues
      );
      return {
        ok: false,
        pauseOrBlock: "BLOCKED_DM",
        reason: mutationReason,
        archivedDir: archiveDir,
      };
    }

    const hasMissingOutput = uncachedItems.some((item) => !orderedOutputs[item.idx]);
    if (failures.length > 0 || hasMissingOutput) {
      const sortedFailures = [...failures].sort((a, b) => a.idx - b.idx);
      const quotaFailure = sortedFailures.find((f) => f.pauseOrBlock === "PAUSED_QUOTA");
      const nonAbortedFailure = sortedFailures.find((f) => !f.aborted);
      const primary =
        quotaFailure ??
        nonAbortedFailure ??
        sortedFailures[0] ?? {
          pauseOrBlock: "BLOCKED_DM",
          reason: "Parallel Goldfish lens execution aborted before completion.",
          aborted: true,
          stepId: "goldfish-lenses",
        };

      if (!quotaFailure && !nonAbortedFailure) {
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: "goldfish",
          adapter: state.adapter ?? null,
          step: primary.stepId || "goldfish-lenses",
          ...(primary.lens !== undefined ? { lens: primary.lens } : {}),
          attempt: Number(rev),
          status: "aborted",
          model: null,
          effort: null,
          durationMs: Date.now() - batchStartMs,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: primary.reason,
        });
      }

      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "goldfish",
          stage: "ANALYZING",
          step: "goldfish-lenses",
          label: "Auditing spec draft (parallel)",
          summary: primary.reason,
          durationMs: Date.now() - batchStartMs,
          lensIndex: Math.min(lenses.length, completedCount + 1),
          lensTotal: lenses.length,
        },
        secretValues
      );

      return {
        ok: false,
        pauseOrBlock: primary.pauseOrBlock,
        reason: primary.reason,
      };
    }

    return {
      ok: true,
      lensOutputs: orderedOutputs,
      parallelExecuted: true,
      wallDurationMs: computeUnionDurationMs(invokeIntervals),
    };
  }

  async function notifyGoldfishComplete(lensesRes) {
    if (typeof onPersonaComplete !== "function") {
      return;
    }
    const lensOutputs = Array.isArray(lensesRes) ? lensesRes : (lensesRes?.lensOutputs ?? []);
    const parallelExecuted = !Array.isArray(lensesRes) && lensesRes?.parallelExecuted === true;
    const wallDurationMs = !Array.isArray(lensesRes) ? lensesRes?.wallDurationMs : undefined;

    const lensResults = lensOutputs.map((entry) => {
      const stepId =
        entry.stepId ?? (rev === "1" ? `goldfish-${entry.lens}` : `goldfish-${entry.lens}-rev${rev}`);
      const lensUsage =
        entry.usage ??
        summarizeUsageForScope(state.tokenUsage, {
          persona: "goldfish",
          revision: Number(rev),
          task: stepId,
        }).usage ??
        null;
      return {
        lens: entry.lens,
        counts: entry.counts ?? countSeverities(entry.markdown),
        usage: lensUsage,
      };
    });
    const totalUsage = lensResults.reduce((acc, r) => addUsage(acc, r.usage), null);
    let totalDurationMs = 0;
    let maxMeasuredLensDurationMs = 0;
    let hasMeasuredDuration = false;
    for (const entry of lensOutputs) {
      if (Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
        totalDurationMs += entry.durationMs;
        if (entry.durationMs > maxMeasuredLensDurationMs) {
          maxMeasuredLensDurationMs = entry.durationMs;
        }
        hasMeasuredDuration = true;
      }
    }
    const durationMs = !hasMeasuredDuration
      ? undefined
      : parallelExecuted
        ? Math.max(Number.isFinite(wallDurationMs) ? wallDurationMs : 0, maxMeasuredLensDurationMs)
        : totalDurationMs;

    await onPersonaComplete({
      role: "goldfish",
      specRevision: Number(rev),
      lensResults,
      usage: totalUsage,
      durationMs,
    });
  }

  async function ensureSummary(lensOutputs) {
    const summaryRelPath = "artifacts/goldfish-summary.md";
    if (isSubstepCompleted(questDir, state.substeps[rev].summary)) {
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "goldfish",
          stage: "ANALYZING",
          step: "goldfish-summary",
          label: "Compiled Goldfish summary",
          cached: true,
        },
        secretValues
      );
      return fs.readFileSync(path.join(questDir, summaryRelPath), "utf8").replace(/\r\n/g, "\n");
    }

    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "goldfish",
        stage: "ANALYZING",
        step: "goldfish-summary",
        label: "Compiling Goldfish summary",
        detail: `rev ${rev}`,
      },
      secretValues
    );

    const summaryMd = redact(compileGoldfishSummary(lensOutputs), secretValues);
    const written = writeArtifact(questDir, summaryRelPath, summaryMd);
    await persist((latest) => {
      ensureSubstepsRev(latest);
      latest.substeps[rev].summary = {
        path: written.path,
        sha256: written.sha256,
      };
      return latest;
    });

    await emitEvent({
      questId: state.questId,
      eventType: "substep_completed",
      fromState: "ANALYZING",
      toState: "ANALYZING",
      actor: "guild",
      adapter: null,
      attempt: Number(rev),
      status: "ok",
      durationMs: 0,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: expectedHeadSha,
      summary: `Compiled Goldfish summary for spec revision ${rev}`,
      artifactRefs: [{ name: "goldfish_summary", path: written.path, sha256: written.sha256 }],
    });

    safeNotify(
      onProgress,
      {
        type: "step_completed",
        persona: "goldfish",
        stage: "ANALYZING",
        step: "goldfish-summary",
        label: "Compiled Goldfish summary",
        durationMs: 0,
      },
      secretValues
    );

    return summaryMd;
  }

  async function ensureSynthesize(draftMarkdown, summaryMarkdown) {
    const specAbsPath = path.join(questDir, "spec.md");
    const baselineAbsPath = path.join(questDir, "spec.baseline.md");
    const stepId = rev === "1" ? "sage-synthesize" : `sage-synthesize-rev${rev}`;

    if (
      isSubstepCompleted(questDir, state.substeps[rev].synthesize) &&
      fs.existsSync(specAbsPath) &&
      fs.existsSync(baselineAbsPath)
    ) {
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "sage",
          stage: "ANALYZING",
          step: stepId,
          label: "Synthesized spec.md",
          cached: true,
        },
        secretValues
      );
      const existingSpec = fs.readFileSync(specAbsPath, "utf8").replace(/\r\n/g, "\n");
      return { ok: true, specMarkdown: existingSpec, durationMs: undefined };
    }

    const stepRes = await runMarkdownStep({
      stepId,
      role: "sage",
      templateRelPath: "prompts/egm/sage-synthesize.md",
      templateVars: {
        CONTEXT_PACK: contextPackText,
        SPEC_DRAFT: draftMarkdown,
        GOLDFISH_SUMMARY: summaryMarkdown,
      },
      outputRelPaths: ["spec.md", "spec.baseline.md"],
      timeoutMs: sageTimeoutMs,
      progressMeta: {
        label: "Synthesizing spec.md",
        detail: `rev ${rev}`,
        completedLabel: "Synthesized spec.md",
      },
      onSuccess: async ([specWritten], _markdown, adapterRes) => {
        await persist((latest) => {
          ensureSubstepsRev(latest);
          latest.substeps[rev].synthesize = {
            path: specWritten.path,
            sha256: specWritten.sha256,
          };
          return latest;
        });

        await emitEvent({
          questId: state.questId,
          eventType: mode === "initial" ? "spec_ready" : "spec_revised",
          fromState: "ANALYZING",
          toState: nextState,
          actor: "sage",
          adapter: state.adapter ?? null,
          step: stepId,
          attempt: Number(rev),
          status: "ok",
          model: adapterRes.resolvedModel ?? null,
          effort: adapterRes.resolvedEffort ?? null,
          durationMs: adapterRes.durationMs ?? 0,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
          summary: mode === "initial"
            ? `Synthesized initial spec (revision ${rev})`
            : `Re-audited and synthesized spec (revision ${rev})`,
          artifactRefs: [{ name: "spec", path: specWritten.path, sha256: specWritten.sha256 }],
        });
      },
    });

    if (!stepRes.ok) {
      return { ok: false, ...stepRes };
    }
    return { ok: true, specMarkdown: stepRes.markdown, durationMs: stepRes.durationMs };
  }

  let finalSpecMarkdown;
  let sageDurationMs;

  if (mode === "initial") {
    const draftRelPath = "artifacts/spec.draft.md";
    const draftStepId = rev === "1" ? "sage-draft" : `sage-draft-rev${rev}`;
    let draftMarkdown;
    if (isSubstepCompleted(questDir, state.substeps[rev].draft)) {
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "sage",
          stage: "ANALYZING",
          step: draftStepId,
          label: "Drafted spec.draft.md",
          cached: true,
        },
        secretValues
      );
      draftMarkdown = fs.readFileSync(path.join(questDir, draftRelPath), "utf8").replace(/\r\n/g, "\n");
    } else {
      const draftRes = await runMarkdownStep({
        stepId: draftStepId,
        role: "sage",
        templateRelPath: "prompts/egm/sage-draft.md",
        templateVars: {
          REPO_SLUG: state.repoSlug,
          ISSUE_NUMBER: String(state.issueSnapshot?.number ?? ""),
          ISSUE_TITLE: String(state.issueSnapshot?.title ?? ""),
          CONTEXT_PACK: contextPackText,
        },
        outputRelPaths: [draftRelPath],
        timeoutMs: sageTimeoutMs,
        progressMeta: {
          label: "Drafting spec.draft.md",
          detail: `rev ${rev}`,
          completedLabel: "Drafted spec.draft.md",
        },
        onSuccess: async ([written], _markdown, adapterRes) => {
          await persist((latest) => {
            ensureSubstepsRev(latest);
            latest.substeps[rev].draft = {
              path: written.path,
              sha256: written.sha256,
            };
            return latest;
          });

          await emitEvent({
            questId: state.questId,
            eventType: "substep_completed",
            fromState: "ANALYZING",
            toState: "ANALYZING",
            actor: "sage",
            adapter: state.adapter ?? null,
            step: draftStepId,
            attempt: Number(rev),
            status: "ok",
            model: adapterRes.resolvedModel ?? null,
            effort: adapterRes.resolvedEffort ?? null,
            durationMs: adapterRes.durationMs ?? 0,
            gitShaBefore: expectedHeadSha,
            gitShaAfter: expectedHeadSha,
            ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
            summary: `Completed sage-draft for spec revision ${rev}`,
            artifactRefs: [{ name: "spec_draft", path: written.path, sha256: written.sha256 }],
          });
        },
      });
      if (!draftRes.ok) {
        return {
          ok: false,
          pauseOrBlock: draftRes.pauseOrBlock,
          reason: draftRes.reason,
          ...(draftRes.archivedDir ? { archivedDir: draftRes.archivedDir } : {}),
          state,
        };
      }
      draftMarkdown = draftRes.markdown;
    }

    const lensesRes = await runGoldfishLenses(draftMarkdown);
    if (!lensesRes.ok) {
      return {
        ok: false,
        pauseOrBlock: lensesRes.pauseOrBlock,
        reason: lensesRes.reason,
        ...(lensesRes.archivedDir ? { archivedDir: lensesRes.archivedDir } : {}),
        state,
      };
    }

    const summaryMarkdown = await ensureSummary(lensesRes.lensOutputs);
    await notifyGoldfishComplete(lensesRes);
    const synthRes = await ensureSynthesize(draftMarkdown, summaryMarkdown);
    if (!synthRes.ok) {
      return {
        ok: false,
        pauseOrBlock: synthRes.pauseOrBlock,
        reason: synthRes.reason,
        ...(synthRes.archivedDir ? { archivedDir: synthRes.archivedDir } : {}),
        state,
      };
    }
    finalSpecMarkdown = synthRes.specMarkdown;
    sageDurationMs = synthRes.durationMs;
  } else {
    // mode === "revise" or mode === "re_audit"
    const baselinePath = path.join(questDir, "spec.baseline.md");
    const specPath = path.join(questDir, "spec.md");
    const diffPath = path.join(questDir, "artifacts", "spec-diff.patch");

    const specBaselineText = fs.existsSync(baselinePath)
      ? fs.readFileSync(baselinePath, "utf8").replace(/\r\n/g, "\n")
      : fs.existsSync(specPath)
        ? fs.readFileSync(specPath, "utf8").replace(/\r\n/g, "\n")
        : "";
    const specDiffText = fs.existsSync(diffPath)
      ? fs.readFileSync(diffPath, "utf8").replace(/\r\n/g, "\n")
      : "";

    if (mode === "revise") {
      const reviseStepId = `sage-revise-rev${rev}`;
      if (
        isSubstepCompleted(questDir, state.substeps[rev].revise) &&
        fs.existsSync(specPath) &&
        fs.existsSync(baselinePath)
      ) {
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "sage",
            stage: "ANALYZING",
            step: reviseStepId,
            label: "Revised spec.md",
            cached: true,
          },
          secretValues
        );
        finalSpecMarkdown = fs.readFileSync(specPath, "utf8").replace(/\r\n/g, "\n");
        sageDurationMs = undefined;
      } else {
        const reviseRes = await runMarkdownStep({
          stepId: reviseStepId,
          role: "sage",
          templateRelPath: "prompts/egm/sage-revise.md",
          templateVars: {
            CONTEXT_PACK: contextPackText,
            SPEC_BASELINE: specBaselineText,
            SPEC_DIFF: specDiffText,
          },
          outputRelPaths: ["spec.md", "spec.baseline.md"],
          timeoutMs: sageTimeoutMs,
          progressMeta: {
            label: "Revising spec.md",
            detail: `rev ${rev}`,
            completedLabel: "Revised spec.md",
          },
          onSuccess: async ([specWritten], _markdown, adapterRes) => {
            await persist((latest) => {
              ensureSubstepsRev(latest);
              latest.substeps[rev].revise = {
                path: specWritten.path,
                sha256: specWritten.sha256,
              };
              return latest;
            });

            await emitEvent({
              questId: state.questId,
              eventType: "spec_revised",
              fromState: "ANALYZING",
              toState: nextState,
              actor: "sage",
              adapter: state.adapter ?? null,
              step: reviseStepId,
              attempt: Number(rev),
              status: "ok",
              model: adapterRes.resolvedModel ?? null,
              effort: adapterRes.resolvedEffort ?? null,
              durationMs: adapterRes.durationMs ?? 0,
              gitShaBefore: expectedHeadSha,
              gitShaAfter: expectedHeadSha,
              ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
              summary: `Applied DM revision to spec (revision ${rev})`,
              artifactRefs: [{ name: "spec", path: specWritten.path, sha256: specWritten.sha256 }],
            });
          },
        });
        if (!reviseRes.ok) {
          return {
            ok: false,
            pauseOrBlock: reviseRes.pauseOrBlock,
            reason: reviseRes.reason,
            ...(reviseRes.archivedDir ? { archivedDir: reviseRes.archivedDir } : {}),
            state,
          };
        }
        finalSpecMarkdown = reviseRes.markdown;
        sageDurationMs = reviseRes.durationMs;
      }
    } else {
      // mode === "re_audit"
      const draftRelPath = "artifacts/spec.draft.md";
      const reviseStepId = `sage-revise-rev${rev}`;
      let updatedDraftMarkdown;
      if (isSubstepCompleted(questDir, state.substeps[rev].revise)) {
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "sage",
            stage: "ANALYZING",
            step: reviseStepId,
            label: "Revised spec.draft.md",
            cached: true,
          },
          secretValues
        );
        updatedDraftMarkdown = fs.readFileSync(path.join(questDir, draftRelPath), "utf8").replace(/\r\n/g, "\n");
      } else {
        const reviseDraftRes = await runMarkdownStep({
          stepId: reviseStepId,
          role: "sage",
          templateRelPath: "prompts/egm/sage-revise.md",
          templateVars: {
            CONTEXT_PACK: contextPackText,
            SPEC_BASELINE: specBaselineText,
            SPEC_DIFF: specDiffText,
          },
          outputRelPaths: [draftRelPath],
          timeoutMs: sageTimeoutMs,
          progressMeta: {
            label: "Revising spec draft for re-audit",
            detail: `rev ${rev}`,
            completedLabel: "Revised spec.draft.md",
          },
          onSuccess: async ([draftWritten], _markdown, adapterRes) => {
            const record = { path: draftWritten.path, sha256: draftWritten.sha256 };
            await persist((latest) => {
              ensureSubstepsRev(latest);
              latest.substeps[rev].revise = record;
              latest.substeps[rev].draft = record;
              return latest;
            });

            await emitEvent({
              questId: state.questId,
              eventType: "substep_completed",
              fromState: "ANALYZING",
              toState: "ANALYZING",
              actor: "sage",
              adapter: state.adapter ?? null,
              step: reviseStepId,
              attempt: Number(rev),
              status: "ok",
              model: adapterRes.resolvedModel ?? null,
              effort: adapterRes.resolvedEffort ?? null,
              durationMs: adapterRes.durationMs ?? 0,
              gitShaBefore: expectedHeadSha,
              gitShaAfter: expectedHeadSha,
              ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
              summary: `Updated spec draft via sage-revise for re-audit (revision ${rev})`,
              artifactRefs: [{ name: "spec_draft", path: draftWritten.path, sha256: draftWritten.sha256 }],
            });
          },
        });
        if (!reviseDraftRes.ok) {
          return {
            ok: false,
            pauseOrBlock: reviseDraftRes.pauseOrBlock,
            reason: reviseDraftRes.reason,
            ...(reviseDraftRes.archivedDir ? { archivedDir: reviseDraftRes.archivedDir } : {}),
            state,
          };
        }
        updatedDraftMarkdown = reviseDraftRes.markdown;
      }

      const lensesRes = await runGoldfishLenses(updatedDraftMarkdown);
      if (!lensesRes.ok) {
        return {
          ok: false,
          pauseOrBlock: lensesRes.pauseOrBlock,
          reason: lensesRes.reason,
          ...(lensesRes.archivedDir ? { archivedDir: lensesRes.archivedDir } : {}),
          state,
        };
      }

      const summaryMarkdown = await ensureSummary(lensesRes.lensOutputs);
      await notifyGoldfishComplete(lensesRes);
      const synthRes = await ensureSynthesize(updatedDraftMarkdown, summaryMarkdown);
      if (!synthRes.ok) {
        return {
          ok: false,
          pauseOrBlock: synthRes.pauseOrBlock,
          reason: synthRes.reason,
          ...(synthRes.archivedDir ? { archivedDir: synthRes.archivedDir } : {}),
          state,
        };
      }
      finalSpecMarkdown = synthRes.specMarkdown;
      sageDurationMs = synthRes.durationMs;
    }
  }

  const sageScope = summarizeUsageForScope(state.tokenUsage, {
    persona: "sage",
    revision: Number(rev),
  });

  return {
    ok: true,
    state,
    specPath: path.join(questDir, "spec.md"),
    baselinePath: path.join(questDir, "spec.baseline.md"),
    unresolvedCheckpoints: findUnresolvedCheckpoints(finalSpecMarkdown),
    specMarkdown: finalSpecMarkdown,
    durationMs: sageDurationMs,
    usage: sageScope.usage,
    taskBreakdown: sageScope.byTask,
  };
}
