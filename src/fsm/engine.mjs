import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/index.mjs";
import { resolveBranchName, resolveConfig, canonicalizePath } from "../config/manifest.mjs";
import {
  formatArtificerComment,
  formatGauntletComment,
  formatGoldfishComment,
  formatIllusionistComment,
  formatPaladinComment,
  formatSageComment,
  postPersonaComment,
} from "../core/comments.mjs";
import { ensureFreshContextPack } from "../core/context-pack.mjs";
import { runGauntlet } from "../core/gauntlet.mjs";
import {
  archiveAndRollback,
  assertBranchAvailable,
  assertCleanWorkingTree,
  checkBaseSync,
  checkoutFeatureBranch,
  createSquashedCommit,
  detectUnpersistedSquash,
  diffFilesNoIndex,
  getCurrentBranch,
  getHeadSha,
  listModifiedPreexistingTests,
  pushBranch,
  snapshotIgnoredFiles,
  switchBranch,
} from "../core/git.mjs";
import * as defaultGithub from "../core/github.mjs";
import {
  buildAgentEnv,
  createAdapterExec,
  ensureRuntimeDirs,
} from "../core/process.mjs";
import { normalizePersona, safeNotify } from "../core/progress.mjs";
import { collectSecretValues, redact } from "../core/redactor.mjs";
import {
  acquireCheckoutLease,
  acquireProcessLock,
  appendEvent,
  computeSha256,
  computeStringSha256,
  createInitialState,
  findQuestDir,
  generateQuestId,
  initQuestStore,
  readCheckoutLease,
  readState,
  releaseCheckoutLease,
  writeArtifact,
  writeState,
} from "../core/store.mjs";
import { extractFirstH1Heading, findUnresolvedCheckpoints } from "../core/validators.mjs";
import { runArtificerAttempt } from "../roles/artificer.mjs";
import { runIllusionistDesign } from "../roles/illusionist.mjs";
import { runPaladinReview } from "../roles/paladin.mjs";
import { runSagePhase } from "../roles/sage.mjs";

const RATE_LIMIT_MAX_RETRIES = 3;
const RATE_LIMIT_BASE_DELAYS_MS = [5000, 15000, 30000];
const RATE_LIMIT_MAX_TOTAL_MS = 60000;

const ACTIVE_STATES = new Set([
  "ANALYZING",
  "DESIGNING",
  "IMPLEMENTING",
  "GAUNTLET",
  "PALADIN",
  "PR_PUBLISHING",
]);

const TERMINAL_STATES = new Set(["COMPLETED", "ABORTED", "FAILED"]);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createVerbosePrinter(verbose, onVerboseLine) {
  if (typeof onVerboseLine === "function") {
    return onVerboseLine;
  }
  if (!verbose) {
    return null;
  }
  return (line, stream) => {
    const tag = stream === "stderr" ? "stderr" : "stdout";
    process.stderr.write(`[guild:${tag}] ${line}\n`);
  };
}

function createCodeError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function buildQuestMeta(state) {
  const labels = Array.isArray(state?.issueSnapshot?.labels) ? state.issueSnapshot.labels : [];
  const isBoss = labels.some((l) => String(l).toLowerCase() === "boss");
  return {
    questId: state?.questId ?? null,
    issueNumber: state?.issueSnapshot?.number ?? null,
    issueTitle: state?.issueSnapshot?.title ?? "",
    isBoss,
    illusionistEnabled: Boolean(state?.illusionistEnabled),
    paladinEnabled: Boolean(state?.paladinEnabled),
    lenses: Array.isArray(state?.lenses) ? [...state.lenses] : [],
  };
}

function hasRetryBudget(state, manifest, key) {
  const limitMap = {
    spec: manifest.retryLimits.spec,
    illusionist: manifest.retryLimits.illusionist,
    gauntlet: manifest.retryLimits.gauntlet,
    paladin: manifest.retryLimits.paladin,
    artificerAttempts: manifest.retryLimits.maxArtificerAttempts,
  };
  const used = state.retryCounts?.[key] ?? 0;
  const limit = limitMap[key] ?? 0;
  const granted = state.grantedRetries?.[key] ?? 0;
  return used < limit + granted;
}

function getGithubApi(opts = {}) {
  return opts.github ?? defaultGithub;
}

function makePersister(questDir, secretValues, signalContext) {
  const persistState = (nextState) => {
    nextState.updatedAt = new Date().toISOString();
    writeState(questDir, nextState);
    if (signalContext) {
      signalContext.activeQuestDir = questDir;
      signalContext.activeQuestId = nextState.questId;
      signalContext.activeState = nextState;
    }
    return nextState;
  };

  const recordEvent = (ev) => {
    return appendEvent(
      questDir,
      {
        questId: ev.questId ?? signalContext?.activeQuestId ?? undefined,
        ...ev,
      },
      secretValues
    );
  };

  return { persistState, recordEvent };
}

function formatCommitMessage(issueNumber, issueTitle) {
  const prefix = `feat(issue-${issueNumber}): `;
  const normalized =
    String(issueTitle ?? "task")
      .replace(/\s+/g, " ")
      .trim() || "task";
  const maxTitleLen = Math.max(1, 72 - prefix.length);
  const clipped =
    normalized.length > maxTitleLen
      ? normalized.slice(0, maxTitleLen).trimEnd()
      : normalized;
  return `${prefix}${clipped}`;
}

function readLatestJsonArtifact(questDir, prefix) {
  const artifactsDir = path.join(questDir, "artifacts");
  if (!fs.existsSync(artifactsDir)) {
    return null;
  }
  const files = fs
    .readdirSync(artifactsDir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
    .sort((a, b) => {
      const numA = Number.parseInt(a.slice(prefix.length), 10) || 0;
      const numB = Number.parseInt(b.slice(prefix.length), 10) || 0;
      return numB - numA;
    });

  if (files.length === 0) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(path.join(artifactsDir, files[0]), "utf8"));
  } catch {
    return null;
  }
}

function formatPaladinFeedback(report) {
  if (!report) {
    return "";
  }
  const lines = [`Paladin requested changes: ${report.summary}`];
  for (const f of report.findings ?? []) {
    const loc = f.line ? `${f.file}:${f.line}` : f.file;
    lines.push(`- [${f.severity}] ${loc}: ${f.issue} (Fix: ${f.fix})`);
  }
  return lines.join("\n");
}

function reconstructFeedback(questDir, state) {
  if (state.escalation?.summary) {
    return state.escalation.summary;
  }
  const attempt = state.retryCounts?.artificerAttempts ?? 0;
  if (attempt <= 0) {
    return "";
  }
  const review = readLatestJsonArtifact(questDir, "review-report-");
  if (review && review.attempt === attempt && review.verdict === "REQUEST_CHANGES") {
    return formatPaladinFeedback(review);
  }
  const gauntlet = readLatestJsonArtifact(questDir, "gauntlet-report-");
  if (gauntlet && gauntlet.verdict === "FAIL" && gauntlet.excerpt) {
    return gauntlet.excerpt;
  }
  if (review && review.verdict === "REQUEST_CHANGES") {
    return formatPaladinFeedback(review);
  }
  return "";
}

function extractSpecOverview(specContent) {
  const lines = String(specContent || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  const excerpt = lines.slice(0, 20).join("\n");
  return excerpt.length > 1500 ? `${excerpt.slice(0, 1500)}\n...[truncated]` : excerpt;
}

function buildPrBody({ questDir, state, gauntletReport, modifiedTests, secretValues }) {
  const issueNum = state.issueSnapshot?.number;
  const issueUrl = state.issueSnapshot?.url || "";
  const specPath = path.join(questDir, "spec.md");
  const specContent = fs.existsSync(specPath) ? fs.readFileSync(specPath, "utf8") : "";
  const specOverview = extractSpecOverview(specContent);

  const lines = [
    "## Linked Issue",
    "",
    issueUrl ? `- Closes #${issueNum} (${issueUrl})` : `- Closes #${issueNum}`,
    "",
    "## Approved Spec Overview",
    "",
    specOverview || "_No spec overview available._",
    "",
    "## Gauntlet Verification Summary",
    "",
  ];

  if (gauntletReport && Array.isArray(gauntletReport.commands) && gauntletReport.commands.length > 0) {
    lines.push(`- **Verdict:** ${gauntletReport.verdict} (Attempt ${gauntletReport.attempt})`);
    for (const cmd of gauntletReport.commands) {
      const statusLabel = cmd.passed ? "PASS" : "FAIL";
      const reqLabel = cmd.required ? "required" : "optional";
      lines.push(`- \`${cmd.name}\` (${reqLabel}): **${statusLabel}** (exit ${cmd.exitCode}, ${cmd.durationMs}ms)`);
    }
  } else {
    lines.push("- **Verdict:** PASS");
  }

  lines.push("", "## Modified Pre-existing Test Files", "");
  if (Array.isArray(modifiedTests) && modifiedTests.length > 0) {
    for (const testFile of modifiedTests) {
      lines.push(`- \`${testFile}\``);
    }
  } else {
    lines.push("- _None_");
  }

  lines.push("");
  return redact(lines.join("\n"), secretValues);
}

/**
 * Wraps `adapter.run` with control-plane `exec`, allowlisted env isolation,
 * secret redaction, and bounded `rate_limited` exponential backoff with jitter
 * (up to 3 retries, <= 60000ms total).
 */
export function createRateLimitedRunner({
  guildRoot,
  questDir,
  state,
  manifest,
  localConfig,
  adapterName,
  model,
  effort,
  secretValues = [],
  verbose = false,
  sleepFn = defaultSleep,
  onVerboseLine = null,
  onProgress = null,
}) {
  const resolvedAdapter = adapterName ?? state?.adapter ?? localConfig?.defaultAdapter ?? "agy";
  const resolvedModel = model !== undefined ? model : (state?.model ?? localConfig?.model ?? null);
  const resolvedEffort = effort !== undefined ? effort : (state?.effort ?? localConfig?.effort ?? null);

  const adapter = getAdapter(resolvedAdapter, localConfig ?? {});
  const runtimeDirs = ensureRuntimeDirs(guildRoot);
  const { env, secretValues: envSecrets } = buildAgentEnv({
    baseEnv: process.env,
    requiredEnvVars: adapter.requiredEnvVars(),
    runtimeDirs,
    secretEnvNames: localConfig?.secretEnvVars ?? [],
  });
  const mergedSecrets = [...new Set([...(secretValues ?? []), ...(envSecrets ?? [])])];
  const verboseCb = createVerbosePrinter(verbose, onVerboseLine);

  return async function invokeAdapter(request = {}) {
    const role = request.role || "agent";
    const persona = normalizePersona(role);
    const timeoutSec = manifest?.timeoutsSec?.[role];
    const timeoutMs = request.timeoutMs ?? (timeoutSec ? timeoutSec * 1000 : 240_000);
    const exec = createAdapterExec({
      cwd: request.cwd ?? questDir,
      env,
      secretValues: mergedSecrets,
      logDir: questDir ? path.join(questDir, "logs") : null,
      logPrefix: request.logPrefix || role,
      onVerboseLine: verboseCb,
    });

    let remainingBudgetMs = RATE_LIMIT_MAX_TOTAL_MS;

    for (let retryIdx = 0; retryIdx <= RATE_LIMIT_MAX_RETRIES; retryIdx += 1) {
      const result = await adapter.run({
        ...request,
        model: request.model ?? resolvedModel ?? undefined,
        effort: request.effort ?? resolvedEffort ?? undefined,
        timeoutMs,
        exec,
      });

      if (result.status !== "rate_limited") {
        return result;
      }

      if (retryIdx >= RATE_LIMIT_MAX_RETRIES) {
        return {
          ...result,
          status: "quota_exhausted",
          rateLimitExhausted: true,
        };
      }

      const baseDelay = RATE_LIMIT_BASE_DELAYS_MS[retryIdx];
      const maxJitter = Math.min(3000, Math.floor(baseDelay * 0.2));
      const jitter = Math.floor(Math.random() * (maxJitter + 1));
      const delayMs = Math.min(remainingBudgetMs, baseDelay + jitter);
      remainingBudgetMs = Math.max(0, remainingBudgetMs - delayMs);
      safeNotify(
        onProgress,
        {
          type: "rate_limit_wait",
          persona,
          step: request.step,
          label: "Rate limit hit — cooling down",
          retryAttempt: retryIdx + 1,
          retryMax: RATE_LIMIT_MAX_RETRIES,
          delayMs,
        },
        mergedSecrets
      );
      await sleepFn(delayMs);
      safeNotify(
        onProgress,
        {
          type: "step_retry",
          persona,
          step: request.step,
          label: "Retrying after rate-limit cooldown",
          retryAttempt: retryIdx + 1,
          retryMax: RATE_LIMIT_MAX_RETRIES,
        },
        mergedSecrets
      );
    }

    return {
      status: "quota_exhausted",
      exitCode: 1,
      durationMs: 0,
      resultText: "",
      rateLimitExhausted: true,
    };
  };
}

async function assertImplementationCheckout(repoPath, state, gitOpts) {
  const currentBranch = await getCurrentBranch(repoPath, gitOpts);
  if (currentBranch !== state.branchName) {
    throw createCodeError(
      `Expected branch "${state.branchName}" in ${repoPath}, found "${currentBranch}".`,
      "BRANCH_MISMATCH",
      { expectedBranch: state.branchName, actualBranch: currentBranch }
    );
  }
  const headSha = await getHeadSha(repoPath, gitOpts);
  if (headSha !== state.lastCheckpointSha) {
    throw createCodeError(
      `Expected HEAD ${state.lastCheckpointSha} on "${state.branchName}", found ${headSha}.`,
      "HEAD_MISMATCH",
      { expectedSha: state.lastCheckpointSha, actualSha: headSha }
    );
  }
  return headSha;
}

async function runExecutionLoop({
  guildRoot,
  questDir,
  state,
  manifest,
  localConfig,
  effective,
  repoPath,
  secretValues,
  persistState,
  recordEvent,
  invokeAdapter,
  gitOpts,
  ghOpts,
  gh,
  commentsEnabled = true,
  initialFeedback = "",
  verbose = false,
  onVerboseLine = null,
  onProgress = null,
  onWarning = null,
}) {
  let feedback = initialFeedback;
  let lastGauntletReport = readLatestJsonArtifact(questDir, "gauntlet-report-");
  const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
  const warningCb = onWarning ?? verboseCb;

  while (true) {
    if (state.state === "IMPLEMENTING") {
      if (!hasRetryBudget(state, manifest, "artificerAttempts")) {
        const reason = `Artificer attempt limit reached (${state.retryCounts.artificerAttempts}/${manifest.retryLimits.maxArtificerAttempts + (state.grantedRetries.artificerAttempts ?? 0)}).`;
        state.interruptedState = "IMPLEMENTING";
        state.state = "BLOCKED_DM";
        state.escalation = {
          reason,
          failedState: "IMPLEMENTING",
          summary: reason,
          archiveDir: null,
          occurredAt: new Date().toISOString(),
        };
        persistState(state);
        recordEvent({
          questId: state.questId,
          eventType: "quest_blocked",
          fromState: "IMPLEMENTING",
          toState: "BLOCKED_DM",
          actor: "guild",
          adapter: state.adapter,
          attempt: state.retryCounts.artificerAttempts,
          status: "fail",
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: reason,
        });
        safeNotify(
          onProgress,
          {
            type: "quest_blocked",
            persona: "guild",
            stage: "IMPLEMENTING",
            summary: reason,
          },
          secretValues
        );
        return { ok: false, questId: state.questId, questDir, state, pauseOrBlock: "BLOCKED_DM", reason };
      }

      await assertImplementationCheckout(repoPath, state, gitOpts);

      const artRes = await runArtificerAttempt({
        guildRoot,
        questDir,
        state,
        manifest,
        repoPath,
        gitGlobalArgs: effective.gitGlobalArgs,
        feedback,
        invokeAdapter,
        secretValues,
        persistState,
        recordEvent,
        onProgress,
        onWarning: warningCb,
      });

      if (artRes.ok) {
        if (artRes.checkpointSha) {
          state.lastCheckpointSha = artRes.checkpointSha;
        }
        state.state = "GAUNTLET";
        persistState(state);

        const commentKey = `artificer-attempt-${artRes.attempt}`;
        const body = formatArtificerComment({
          questId: state.questId,
          commentKey,
          attempt: artRes.attempt,
          branchName: state.branchName,
          checkpointSha: artRes.checkpointSha,
          filesChanged: artRes.filesChanged ?? [],
          modifiedPreexistingTests: artRes.modifiedPreexistingTests ?? [],
          summaryText: artRes.summaryText ?? "",
          durationMs: artRes.durationMs,
        });
        await postPersonaComment({
          questDir,
          state,
          repoPath,
          gh,
          ghOpts,
          commentKey,
          role: "artificer",
          body,
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });

        feedback = "";
        continue;
      }

      if (artRes.zeroDiff) {
        if (hasRetryBudget(state, manifest, "artificerAttempts")) {
          feedback =
            artRes.reason ||
            "Previous Artificer attempt produced zero working-tree changes. Apply the required edits in the target repository.";
          continue;
        }
        const reason =
          artRes.reason ||
          `Artificer produced zero diff and exhausted attempt limit (${state.retryCounts.artificerAttempts}).`;
        state.interruptedState = "IMPLEMENTING";
        state.state = "BLOCKED_DM";
        state.escalation = {
          reason,
          failedState: "IMPLEMENTING",
          summary: reason,
          archiveDir: artRes.archivedDir ?? null,
          occurredAt: new Date().toISOString(),
        };
        persistState(state);
        recordEvent({
          questId: state.questId,
          eventType: "quest_blocked",
          fromState: "IMPLEMENTING",
          toState: "BLOCKED_DM",
          actor: "guild",
          adapter: state.adapter,
          attempt: state.retryCounts.artificerAttempts,
          status: "fail",
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: reason,
        });
        safeNotify(
          onProgress,
          {
            type: "quest_blocked",
            persona: "guild",
            stage: "IMPLEMENTING",
            summary: reason,
          },
          secretValues
        );
        return { ok: false, questId: state.questId, questDir, state, pauseOrBlock: "BLOCKED_DM", reason };
      }

      const targetState = artRes.pauseOrBlock === "PAUSED_QUOTA" ? "PAUSED_QUOTA" : "BLOCKED_DM";
      state.interruptedState = "IMPLEMENTING";
      state.state = targetState;
      state.escalation = {
        reason: artRes.reason || `Artificer failed (${targetState})`,
        failedState: "IMPLEMENTING",
        summary: artRes.reason || `Artificer failed (${targetState})`,
        archiveDir: artRes.archivedDir ?? null,
        occurredAt: new Date().toISOString(),
      };
      persistState(state);
      recordEvent({
        questId: state.questId,
        eventType: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
        fromState: "IMPLEMENTING",
        toState: targetState,
        actor: "guild",
        adapter: state.adapter,
        attempt: state.retryCounts.artificerAttempts,
        status: "fail",
        gitShaBefore: state.lastCheckpointSha,
        gitShaAfter: state.lastCheckpointSha,
        summary: state.escalation.reason,
      });
      safeNotify(
        onProgress,
        {
          type: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
          persona: "guild",
          stage: "IMPLEMENTING",
          summary: state.escalation.reason,
        },
        secretValues
      );
      return {
        ok: false,
        questId: state.questId,
        questDir,
        state,
        pauseOrBlock: targetState,
        reason: state.escalation.reason,
      };
    }

    if (state.state === "GAUNTLET") {
      await assertImplementationCheckout(repoPath, state, gitOpts);
      await assertCleanWorkingTree(repoPath, gitOpts);

      const attempt = Math.max(1, state.retryCounts.artificerAttempts ?? 1);
      const logRelPath = `logs/gauntlet-${attempt}.log`;
      const reportRelPath = `artifacts/gauntlet-report-${attempt}.json`;
      const logFile = path.join(questDir, logRelPath);
      const reportOutPath = path.join(questDir, reportRelPath);

      const startMs = Date.now();
      const report = await runGauntlet({
        manifest,
        repoPath,
        questId: state.questId,
        attempt,
        logFile,
        reportOutPath,
        secretValues,
        onVerboseLine: verboseCb,
        onProgress,
      });
      const durationMs = Date.now() - startMs;
      lastGauntletReport = report;

      const reportSha = computeSha256(reportOutPath);
      const logSha = fs.existsSync(logFile) ? computeSha256(logFile) : null;
      const artifactRefs = [
        { name: "gauntlet_report", path: reportRelPath, sha256: reportSha },
        ...(logSha ? [{ name: "gauntlet_log", path: logRelPath, sha256: logSha }] : []),
      ];

      if (!report.preflightOk) {
        const reason = report.excerpt || "Gauntlet preflight failed";
        state.interruptedState = "GAUNTLET";
        state.state = "BLOCKED_DM";
        state.escalation = {
          reason,
          failedState: "GAUNTLET",
          summary: reason,
          archiveDir: null,
          occurredAt: new Date().toISOString(),
        };
        persistState(state);
        recordEvent({
          questId: state.questId,
          eventType: "gauntlet_failed",
          fromState: "GAUNTLET",
          toState: "BLOCKED_DM",
          actor: "guild",
          adapter: null,
          attempt,
          status: "fail",
          durationMs,
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: reason,
          artifactRefs,
        });
        recordEvent({
          questId: state.questId,
          eventType: "quest_blocked",
          fromState: "GAUNTLET",
          toState: "BLOCKED_DM",
          actor: "guild",
          adapter: null,
          attempt,
          status: "fail",
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: reason,
        });
        const preflightKey = `gauntlet-attempt-${attempt}-preflight`;
        await postPersonaComment({
          questDir,
          state,
          repoPath,
          gh,
          ghOpts,
          commentKey: preflightKey,
          role: "gauntlet",
          body: formatGauntletComment({
            questId: state.questId,
            commentKey: preflightKey,
            attempt,
            report,
            outcome: "blocked_preflight",
            durationMs,
          }),
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });
        safeNotify(
          onProgress,
          {
            type: "quest_blocked",
            persona: "guild",
            stage: "GAUNTLET",
            summary: reason,
          },
          secretValues
        );
        return { ok: false, questId: state.questId, questDir, state, pauseOrBlock: "BLOCKED_DM", reason };
      }

      if (report.verdict === "PASS") {
        const nextState = state.paladinEnabled ? "PALADIN" : "PR_PUBLISHING";
        state.state = nextState;
        persistState(state);
        recordEvent({
          questId: state.questId,
          eventType: "gauntlet_passed",
          fromState: "GAUNTLET",
          toState: nextState,
          actor: "guild",
          adapter: null,
          attempt,
          status: "ok",
          durationMs,
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: `Gauntlet passed on attempt ${attempt}`,
          artifactRefs,
        });
        const passKey = `gauntlet-attempt-${attempt}`;
        await postPersonaComment({
          questDir,
          state,
          repoPath,
          gh,
          ghOpts,
          commentKey: passKey,
          role: "gauntlet",
          body: formatGauntletComment({
            questId: state.questId,
            commentKey: passKey,
            attempt,
            report,
            outcome: "pass",
            durationMs,
          }),
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });
        continue;
      }

      state.retryCounts.gauntlet = (state.retryCounts.gauntlet ?? 0) + 1;
      const canRetry =
        hasRetryBudget(state, manifest, "gauntlet") &&
        hasRetryBudget(state, manifest, "artificerAttempts");

      if (canRetry) {
        state.state = "IMPLEMENTING";
        persistState(state);
        recordEvent({
          questId: state.questId,
          eventType: "gauntlet_failed",
          fromState: "GAUNTLET",
          toState: "IMPLEMENTING",
          actor: "guild",
          adapter: null,
          attempt,
          status: "fail",
          durationMs,
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: report.excerpt || `Gauntlet failed on attempt ${attempt}; retrying`,
          artifactRefs,
        });
        const retryKey = `gauntlet-attempt-${attempt}`;
        await postPersonaComment({
          questDir,
          state,
          repoPath,
          gh,
          ghOpts,
          commentKey: retryKey,
          role: "gauntlet",
          body: formatGauntletComment({
            questId: state.questId,
            commentKey: retryKey,
            attempt,
            report,
            outcome: "retry",
            durationMs,
          }),
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });
        feedback = report.excerpt || "Gauntlet verification failed.";
        continue;
      }

      const reason = `Gauntlet retry limit reached (${state.retryCounts.gauntlet}/${manifest.retryLimits.gauntlet + (state.grantedRetries.gauntlet ?? 0)})`;
      state.interruptedState = "GAUNTLET";
      state.state = "BLOCKED_DM";
      state.escalation = {
        reason,
        failedState: "GAUNTLET",
        summary: report.excerpt || reason,
        archiveDir: null,
        occurredAt: new Date().toISOString(),
      };
      persistState(state);
      recordEvent({
        questId: state.questId,
        eventType: "gauntlet_failed",
        fromState: "GAUNTLET",
        toState: "BLOCKED_DM",
        actor: "guild",
        adapter: null,
        attempt,
        status: "fail",
        durationMs,
        gitShaBefore: state.lastCheckpointSha,
        gitShaAfter: state.lastCheckpointSha,
        summary: report.excerpt || reason,
        artifactRefs,
      });
      recordEvent({
        questId: state.questId,
        eventType: "quest_blocked",
        fromState: "GAUNTLET",
        toState: "BLOCKED_DM",
        actor: "guild",
        adapter: null,
        attempt,
        status: "fail",
        gitShaBefore: state.lastCheckpointSha,
        gitShaAfter: state.lastCheckpointSha,
        summary: reason,
      });
      const limitKey = `gauntlet-attempt-${attempt}`;
      await postPersonaComment({
        questDir,
        state,
        repoPath,
        gh,
        ghOpts,
        commentKey: limitKey,
        role: "gauntlet",
        body: formatGauntletComment({
          questId: state.questId,
          commentKey: limitKey,
          attempt,
          report,
          outcome: "blocked_limit",
          durationMs,
        }),
        secretValues,
        persistState,
        enabled: commentsEnabled,
        onWarning: warningCb,
      });
      safeNotify(
        onProgress,
        {
          type: "quest_blocked",
          persona: "guild",
          stage: "GAUNTLET",
          summary: reason,
        },
        secretValues
      );
      return { ok: false, questId: state.questId, questDir, state, pauseOrBlock: "BLOCKED_DM", reason };
    }

    if (state.state === "PALADIN") {
      await assertImplementationCheckout(repoPath, state, gitOpts);
      const attempt = Math.max(1, state.retryCounts.artificerAttempts ?? 1);
      const gauntletReport = lastGauntletReport ?? readLatestJsonArtifact(questDir, "gauntlet-report-");

      const palRes = await runPaladinReview({
        guildRoot,
        questDir,
        state,
        manifest,
        repoPath,
        gitGlobalArgs: effective.gitGlobalArgs,
        attempt,
        gauntletReport,
        invokeAdapter,
        secretValues,
        recordEvent,
        onProgress,
      });

      if (!palRes.ok) {
        const targetState = palRes.pauseOrBlock === "PAUSED_QUOTA" ? "PAUSED_QUOTA" : "BLOCKED_DM";
        state.interruptedState = "PALADIN";
        state.state = targetState;
        state.escalation = {
          reason: palRes.reason || `Paladin failed (${targetState})`,
          failedState: "PALADIN",
          summary: palRes.reason || `Paladin failed (${targetState})`,
          archiveDir: null,
          occurredAt: new Date().toISOString(),
        };
        persistState(state);
        recordEvent({
          questId: state.questId,
          eventType: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
          fromState: "PALADIN",
          toState: targetState,
          actor: "guild",
          adapter: state.adapter,
          attempt,
          status: "fail",
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: state.escalation.reason,
        });
        safeNotify(
          onProgress,
          {
            type: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
            persona: "guild",
            stage: "PALADIN",
            summary: state.escalation.reason,
          },
          secretValues
        );
        return {
          ok: false,
          questId: state.questId,
          questDir,
          state,
          pauseOrBlock: targetState,
          reason: state.escalation.reason,
        };
      }

      if (palRes.report.verdict === "APPROVE") {
        state.state = "PR_PUBLISHING";
        persistState(state);
        const palApproveKey = `paladin-attempt-${attempt}`;
        await postPersonaComment({
          questDir,
          state,
          repoPath,
          gh,
          ghOpts,
          commentKey: palApproveKey,
          role: "paladin",
          body: formatPaladinComment({
            questId: state.questId,
            commentKey: palApproveKey,
            attempt,
            report: palRes.report,
            outcome: "approve",
            durationMs: palRes.durationMs,
          }),
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });
        continue;
      }

      state.retryCounts.paladin = (state.retryCounts.paladin ?? 0) + 1;
      const canRetry =
        hasRetryBudget(state, manifest, "paladin") &&
        hasRetryBudget(state, manifest, "artificerAttempts");

      if (canRetry) {
        state.state = "IMPLEMENTING";
        persistState(state);
        const palRetryKey = `paladin-attempt-${attempt}`;
        await postPersonaComment({
          questDir,
          state,
          repoPath,
          gh,
          ghOpts,
          commentKey: palRetryKey,
          role: "paladin",
          body: formatPaladinComment({
            questId: state.questId,
            commentKey: palRetryKey,
            attempt,
            report: palRes.report,
            outcome: "request_changes_retry",
            durationMs: palRes.durationMs,
          }),
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });
        feedback = formatPaladinFeedback(palRes.report);
        continue;
      }

      const reason = `Paladin retry limit reached (${state.retryCounts.paladin}/${manifest.retryLimits.paladin + (state.grantedRetries.paladin ?? 0)})`;
      state.interruptedState = "PALADIN";
      state.state = "BLOCKED_DM";
      state.escalation = {
        reason,
        failedState: "PALADIN",
        summary: palRes.report.summary || reason,
        archiveDir: null,
        occurredAt: new Date().toISOString(),
      };
      persistState(state);
      recordEvent({
        questId: state.questId,
        eventType: "quest_blocked",
        fromState: "PALADIN",
        toState: "BLOCKED_DM",
        actor: "guild",
        adapter: state.adapter,
        attempt,
        status: "fail",
        gitShaBefore: state.lastCheckpointSha,
        gitShaAfter: state.lastCheckpointSha,
        summary: reason,
      });
      const palBlockedKey = `paladin-attempt-${attempt}`;
      await postPersonaComment({
        questDir,
        state,
        repoPath,
        gh,
        ghOpts,
        commentKey: palBlockedKey,
        role: "paladin",
        body: formatPaladinComment({
          questId: state.questId,
          commentKey: palBlockedKey,
          attempt,
          report: palRes.report,
          outcome: "request_changes_blocked",
          durationMs: palRes.durationMs,
        }),
        secretValues,
        persistState,
        enabled: commentsEnabled,
        onWarning: warningCb,
      });
      safeNotify(
        onProgress,
        {
          type: "quest_blocked",
          persona: "guild",
          stage: "PALADIN",
          summary: reason,
        },
        secretValues
      );
      return { ok: false, questId: state.questId, questDir, state, pauseOrBlock: "BLOCKED_DM", reason };
    }

    if (state.state === "PR_PUBLISHING") {
      const currentBranch = await getCurrentBranch(repoPath, gitOpts);
      if (currentBranch !== state.branchName) {
        throw createCodeError(
          `Expected branch "${state.branchName}" for PR publishing, found "${currentBranch}".`,
          "BRANCH_MISMATCH"
        );
      }

      let headSha = await getHeadSha(repoPath, gitOpts);
      if (state.publishing?.squashedSha) {
        if (headSha !== state.publishing.squashedSha) {
          throw createCodeError(
            `PR publishing expected HEAD ${state.publishing.squashedSha}, found ${headSha}.`,
            "HEAD_MISMATCH"
          );
        }
      } else if (headSha !== state.lastCheckpointSha) {
        const adopted = await detectUnpersistedSquash(
          repoPath,
          state.baseSha,
          state.lastCheckpointSha,
          gitOpts
        );
        if (adopted) {
          state.publishing.squashedSha = adopted;
          persistState(state);
          recordEvent({
            questId: state.questId,
            eventType: "pr_squashed",
            fromState: "PR_PUBLISHING",
            toState: "PR_PUBLISHING",
            actor: "guild",
            adapter: null,
            status: "ok",
            gitShaBefore: state.lastCheckpointSha,
            gitShaAfter: adopted,
            summary: `Adopted unpersisted squashed commit ${adopted.slice(0, 7)}`,
          });
          headSha = adopted;
        } else {
          throw createCodeError(
            `PR publishing expected HEAD ${state.lastCheckpointSha}, found ${headSha}.`,
            "HEAD_MISMATCH"
          );
        }
      }

      if (!state.publishing.squashedSha) {
        const squashStart = Date.now();
        safeNotify(
          onProgress,
          {
            type: "step_started",
            persona: "guild",
            stage: "PR_PUBLISHING",
            step: "pr_squash",
            label: "Squashing checkpoint commits",
            detail: state.branchName,
          },
          secretValues
        );
        const commitMsg = formatCommitMessage(
          state.issueSnapshot.number,
          state.issueSnapshot.title
        );
        const { squashedSha } = await createSquashedCommit(
          repoPath,
          state.baseSha,
          state.lastCheckpointSha,
          commitMsg,
          gitOpts
        );
        state.publishing.squashedSha = squashedSha;
        persistState(state);
        recordEvent({
          questId: state.questId,
          eventType: "pr_squashed",
          fromState: "PR_PUBLISHING",
          toState: "PR_PUBLISHING",
          actor: "guild",
          adapter: null,
          status: "ok",
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: squashedSha,
          summary: commitMsg,
        });
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "guild",
            stage: "PR_PUBLISHING",
            step: "pr_squash",
            label: `Squashed commits (${squashedSha.slice(0, 7)})`,
            durationMs: Date.now() - squashStart,
          },
          secretValues
        );
      }

      if (state.publishing.pushedSha !== state.publishing.squashedSha) {
        const pushStart = Date.now();
        safeNotify(
          onProgress,
          {
            type: "step_started",
            persona: "guild",
            stage: "PR_PUBLISHING",
            step: "pr_push",
            label: "Pushing branch to origin",
            detail: state.branchName,
          },
          secretValues
        );
        try {
          await pushBranch(
            repoPath,
            state.branchName,
            state.publishing.squashedSha,
            gitOpts
          );
          state.publishing.pushedSha = state.publishing.squashedSha;
          persistState(state);
          recordEvent({
            questId: state.questId,
            eventType: "pr_pushed",
            fromState: "PR_PUBLISHING",
            toState: "PR_PUBLISHING",
            actor: "guild",
            adapter: null,
            status: "ok",
            gitShaBefore: state.publishing.squashedSha,
            gitShaAfter: state.publishing.squashedSha,
            summary: `Pushed ${state.branchName} to origin`,
          });
          safeNotify(
            onProgress,
            {
              type: "step_completed",
              persona: "guild",
              stage: "PR_PUBLISHING",
              step: "pr_push",
              label: `Pushed ${state.branchName}`,
              durationMs: Date.now() - pushStart,
            },
            secretValues
          );
        } catch (err) {
          const reason = err?.message || "Failed to push feature branch";
          safeNotify(
            onProgress,
            {
              type: "step_failed",
              persona: "guild",
              stage: "PR_PUBLISHING",
              step: "pr_push",
              label: "Push branch",
              summary: reason,
              durationMs: Date.now() - pushStart,
            },
            secretValues
          );
          state.interruptedState = "PR_PUBLISHING";
          state.state = "BLOCKED_DM";
          state.escalation = {
            reason,
            failedState: "PR_PUBLISHING",
            summary: reason,
            archiveDir: null,
            occurredAt: new Date().toISOString(),
          };
          persistState(state);
          recordEvent({
            questId: state.questId,
            eventType: "quest_blocked",
            fromState: "PR_PUBLISHING",
            toState: "BLOCKED_DM",
            actor: "guild",
            adapter: null,
            status: "fail",
            gitShaBefore: state.publishing.squashedSha,
            gitShaAfter: state.publishing.squashedSha,
            summary: reason,
          });
          safeNotify(
            onProgress,
            {
              type: "quest_blocked",
              persona: "guild",
              stage: "PR_PUBLISHING",
              summary: reason,
            },
            secretValues
          );
          return { ok: false, questId: state.questId, questDir, state, pauseOrBlock: "BLOCKED_DM", reason };
        }
      }

      if (!state.publishing.prNumber || !state.publishing.prUrl) {
        const prStart = Date.now();
        safeNotify(
          onProgress,
          {
            type: "step_started",
            persona: "guild",
            stage: "PR_PUBLISHING",
            step: "pr_open",
            label: "Opening Pull Request",
            detail: `${state.branchName} -> ${state.baseBranch}`,
          },
          secretValues
        );
        try {
          let pr = await gh.findOpenPullRequest(repoPath, state.branchName, ghOpts);
          if (!pr) {
            const gauntletReport =
              lastGauntletReport ?? readLatestJsonArtifact(questDir, "gauntlet-report-");
            const modifiedTests = await listModifiedPreexistingTests(
              repoPath,
              state.baseSha,
              state.lastCheckpointSha,
              manifest.testFilePatterns,
              gitOpts
            );
            const prBody = buildPrBody({
              questDir,
              state,
              gauntletReport,
              modifiedTests,
              secretValues,
            });
            const bodyInfo = writeArtifact(questDir, "artifacts/pr-body.md", prBody);
            const prTitle = `[Issue #${state.issueSnapshot.number}] ${state.issueSnapshot.title}`;
            pr = await gh.createPullRequest(
              {
                repoPath,
                base: state.baseBranch,
                head: state.branchName,
                title: prTitle,
                bodyFile: bodyInfo.absPath,
              },
              ghOpts
            );
          }
          state.publishing.prNumber = pr.number;
          state.publishing.prUrl = pr.url;
          persistState(state);
          safeNotify(
            onProgress,
            {
              type: "step_completed",
              persona: "guild",
              stage: "PR_PUBLISHING",
              step: "pr_open",
              label: `Opened PR #${pr.number}`,
              durationMs: Date.now() - prStart,
            },
            secretValues
          );
        } catch (err) {
          const reason = err?.message || "Failed to create or adopt GitHub Pull Request";
          safeNotify(
            onProgress,
            {
              type: "step_failed",
              persona: "guild",
              stage: "PR_PUBLISHING",
              step: "pr_open",
              label: "Open Pull Request",
              summary: reason,
              durationMs: Date.now() - prStart,
            },
            secretValues
          );
          state.interruptedState = "PR_PUBLISHING";
          state.state = "BLOCKED_DM";
          state.escalation = {
            reason,
            failedState: "PR_PUBLISHING",
            summary: reason,
            archiveDir: null,
            occurredAt: new Date().toISOString(),
          };
          persistState(state);
          recordEvent({
            questId: state.questId,
            eventType: "quest_blocked",
            fromState: "PR_PUBLISHING",
            toState: "BLOCKED_DM",
            actor: "guild",
            adapter: null,
            status: "fail",
            gitShaBefore: state.publishing.squashedSha,
            gitShaAfter: state.publishing.squashedSha,
            summary: reason,
          });
          safeNotify(
            onProgress,
            {
              type: "quest_blocked",
              persona: "guild",
              stage: "PR_PUBLISHING",
              summary: reason,
            },
            secretValues
          );
          return { ok: false, questId: state.questId, questDir, state, pauseOrBlock: "BLOCKED_DM", reason };
        }
      }

      state.pr = {
        number: state.publishing.prNumber,
        url: state.publishing.prUrl,
        state: "OPEN",
      };
      releaseCheckoutLease(guildRoot, state.repoSlug, state.questId);
      state.state = "AWAITING_PR_APPROVAL";
      state.interruptedState = null;
      persistState(state);
      recordEvent({
        questId: state.questId,
        eventType: "pr_opened",
        fromState: "PR_PUBLISHING",
        toState: "AWAITING_PR_APPROVAL",
        actor: "guild",
        adapter: null,
        status: "ok",
        gitShaBefore: state.publishing.squashedSha,
        gitShaAfter: state.publishing.squashedSha,
        summary: `PR #${state.pr.number} opened: ${state.pr.url}`,
      });
      safeNotify(
        onProgress,
        {
          type: "quest_checkpoint",
          persona: "guild",
          stage: "AWAITING_PR_APPROVAL",
          summary: `Checkpoint 2 ready — PR #${state.pr.number} awaiting review`,
        },
        secretValues
      );
      return { ok: true, questId: state.questId, questDir, state, pr: state.pr };
    }

    throw new Error(`Unexpected FSM state in execution loop: ${state.state}`);
  }
}

async function runDesigningAndHandleOutcome({
  guildRoot,
  questDir,
  state,
  manifest,
  localConfig,
  effective,
  repoPath,
  designFeedback = "",
  secretValues,
  persistState,
  recordEvent,
  gitOpts,
  gh,
  ghOpts = {},
  commentsEnabled = true,
  sleepFn,
  verbose,
  onVerboseLine,
  onProgress = null,
  onWarning = null,
}) {
  const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
  const warningCb = onWarning ?? verboseCb;
  const invokeAdapter = createRateLimitedRunner({
    guildRoot,
    questDir,
    state,
    manifest,
    localConfig,
    adapterName: state.adapter,
    model: state.model,
    effort: state.effort,
    secretValues,
    verbose,
    sleepFn,
    onVerboseLine,
    onProgress,
  });

  const headSha = await getHeadSha(repoPath, gitOpts);
  const designRes = await runIllusionistDesign({
    guildRoot,
    questDir,
    state,
    manifest,
    repoPath,
    gitGlobalArgs: effective.gitGlobalArgs,
    designFeedback,
    invokeAdapter,
    secretValues,
    persistState,
    recordEvent,
    onProgress,
  });

  if (designRes.ok) {
    const specPath = path.join(questDir, "spec.md");
    const baselinePath = path.join(questDir, "spec.baseline.md");
    const specText = fs.existsSync(specPath)
      ? fs.readFileSync(specPath, "utf8").replace(/\r\n/g, "\n")
      : "";
    const specUnresolved = specText ? findUnresolvedCheckpoints(specText) : [];
    const designUnresolved = designRes.unresolvedCheckpoints ?? [];
    const unresolvedCheckpoints = [...specUnresolved, ...designUnresolved];

    state.state = "AWAITING_SPEC_APPROVAL";
    state.interruptedState = null;
    persistState(state);

    const illusionistCommentKey = `illusionist-rev${state.specRevision}`;
    await postPersonaComment({
      questDir,
      state,
      repoPath,
      gh,
      ghOpts,
      commentKey: illusionistCommentKey,
      role: "illusionist",
      body: formatIllusionistComment({
        questId: state.questId,
        commentKey: illusionistCommentKey,
        specRevision: state.specRevision,
        designTitle: extractFirstH1Heading(designRes.designMarkdown),
        unresolvedCheckpoints: designUnresolved,
        durationMs: designRes.durationMs,
      }),
      secretValues,
      persistState,
      enabled: commentsEnabled,
      onWarning: warningCb,
    });

    safeNotify(
      onProgress,
      {
        type: "quest_checkpoint",
        persona: "guild",
        stage: "AWAITING_SPEC_APPROVAL",
        summary: "Checkpoint 1 ready (spec.md & design.md)",
      },
      secretValues
    );

    return {
      ok: true,
      questId: state.questId,
      questDir,
      state,
      specPath,
      baselinePath,
      designPath: designRes.designPath,
      designBaselinePath: designRes.baselinePath,
      unresolvedCheckpoints,
    };
  }

  const targetState = designRes.pauseOrBlock === "PAUSED_QUOTA" ? "PAUSED_QUOTA" : "BLOCKED_DM";
  state.interruptedState = "DESIGNING";
  state.state = targetState;
  state.escalation = {
    reason: designRes.reason || `Illusionist design failed (${targetState})`,
    failedState: "DESIGNING",
    summary: designRes.reason || `Illusionist design failed (${targetState})`,
    archiveDir: designRes.archivedDir ?? null,
    occurredAt: new Date().toISOString(),
  };
  persistState(state);
  recordEvent({
    questId: state.questId,
    eventType: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
    fromState: "DESIGNING",
    toState: targetState,
    actor: "guild",
    adapter: state.adapter,
    status: "fail",
    gitShaBefore: headSha,
    gitShaAfter: headSha,
    summary: state.escalation.reason,
  });
  safeNotify(
    onProgress,
    {
      type: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
      persona: "guild",
      stage: "DESIGNING",
      summary: state.escalation.reason,
    },
    secretValues
  );
  return {
    ok: false,
    questId: state.questId,
    questDir,
    state,
    pauseOrBlock: targetState,
    reason: state.escalation.reason,
  };
}

async function runAnalyzingAndHandleOutcome({
  guildRoot,
  questDir,
  state,
  manifest,
  localConfig,
  effective,
  repoPath,
  mode,
  runIllusionist,
  designFeedback = "",
  secretValues,
  persistState,
  recordEvent,
  gitOpts,
  gh,
  ghOpts = {},
  commentsEnabled = true,
  sleepFn,
  verbose,
  onVerboseLine,
  onProgress = null,
  onWarning = null,
}) {
  const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
  const warningCb = onWarning ?? verboseCb;
  const invokeAdapter = createRateLimitedRunner({
    guildRoot,
    questDir,
    state,
    manifest,
    localConfig,
    adapterName: state.adapter,
    model: state.model,
    effort: state.effort,
    secretValues,
    verbose,
    sleepFn,
    onVerboseLine,
    onProgress,
  });

  const revKey = String(state.specRevision ?? 1);
  if (!state.substeps || typeof state.substeps !== "object") {
    state.substeps = {};
  }
  if (!state.substeps[revKey] || typeof state.substeps[revKey] !== "object") {
    state.substeps[revKey] = { mode, lenses: {} };
  }
  const shouldRunIllusionist = Boolean(
    state.substeps[revKey].runIllusionist ?? (runIllusionist ?? state.illusionistEnabled)
  );
  state.substeps[revKey].runIllusionist = shouldRunIllusionist;
  persistState(state);

  const onPersonaComplete = async (payload) => {
    if (payload?.role !== "goldfish") {
      return;
    }
    const specRev = payload.specRevision ?? state.specRevision;
    const commentKey = `goldfish-rev${specRev}`;
    await postPersonaComment({
      questDir,
      state,
      repoPath,
      gh,
      ghOpts,
      commentKey,
      role: "goldfish",
      body: formatGoldfishComment({
        questId: state.questId,
        commentKey,
        specRevision: specRev,
        lensResults: payload.lensResults ?? [],
        durationMs: payload.durationMs,
      }),
      secretValues,
      persistState,
      enabled: commentsEnabled,
      onWarning: warningCb,
    });
  };

  const headSha = await getHeadSha(repoPath, gitOpts);
  const sageRes = await runSagePhase({
    guildRoot,
    questDir,
    state,
    manifest,
    repoPath,
    gitGlobalArgs: effective.gitGlobalArgs,
    mode,
    nextState: shouldRunIllusionist ? "DESIGNING" : "AWAITING_SPEC_APPROVAL",
    invokeAdapter,
    secretValues,
    persistState,
    recordEvent,
    onPersonaComplete,
    onProgress,
  });

  if (sageRes.ok) {
    if (shouldRunIllusionist) {
      state.state = "DESIGNING";
      state.interruptedState = null;
      persistState(state);

      const sageCommentKey = `sage-rev${state.specRevision}`;
      await postPersonaComment({
        questDir,
        state,
        repoPath,
        gh,
        ghOpts,
        commentKey: sageCommentKey,
        role: "sage",
        body: formatSageComment({
          questId: state.questId,
          commentKey: sageCommentKey,
          specRevision: state.specRevision,
          mode,
          specTitle: extractFirstH1Heading(sageRes.specMarkdown),
          unresolvedCheckpoints: sageRes.unresolvedCheckpoints ?? [],
          lenses: mode === "revise" ? [] : (state.lenses ?? []),
          nextStage: "designing",
          durationMs: sageRes.durationMs,
        }),
        secretValues,
        persistState,
        enabled: commentsEnabled,
        onWarning: warningCb,
      });

      return await runDesigningAndHandleOutcome({
        guildRoot,
        questDir,
        state,
        manifest,
        localConfig,
        effective,
        repoPath,
        designFeedback,
        secretValues,
        persistState,
        recordEvent,
        gitOpts,
        gh,
        ghOpts,
        commentsEnabled,
        sleepFn,
        verbose,
        onVerboseLine,
        onProgress,
        onWarning,
      });
    }

    state.state = "AWAITING_SPEC_APPROVAL";
    state.interruptedState = null;
    persistState(state);

    const sageCommentKey = `sage-rev${state.specRevision}`;
    await postPersonaComment({
      questDir,
      state,
      repoPath,
      gh,
      ghOpts,
      commentKey: sageCommentKey,
      role: "sage",
      body: formatSageComment({
        questId: state.questId,
        commentKey: sageCommentKey,
        specRevision: state.specRevision,
        mode,
        specTitle: extractFirstH1Heading(sageRes.specMarkdown),
        unresolvedCheckpoints: sageRes.unresolvedCheckpoints ?? [],
        lenses: mode === "revise" ? [] : (state.lenses ?? []),
        durationMs: sageRes.durationMs,
      }),
      secretValues,
      persistState,
      enabled: commentsEnabled,
      onWarning: warningCb,
    });

    safeNotify(
      onProgress,
      {
        type: "quest_checkpoint",
        persona: "guild",
        stage: "AWAITING_SPEC_APPROVAL",
        summary: "Checkpoint 1 ready (spec.md)",
      },
      secretValues
    );

    return {
      ok: true,
      questId: state.questId,
      questDir,
      state,
      specPath: sageRes.specPath,
      baselinePath: sageRes.baselinePath,
      unresolvedCheckpoints: sageRes.unresolvedCheckpoints ?? [],
    };
  }

  const targetState = sageRes.pauseOrBlock === "PAUSED_QUOTA" ? "PAUSED_QUOTA" : "BLOCKED_DM";
  state.interruptedState = "ANALYZING";
  state.state = targetState;
  state.escalation = {
    reason: sageRes.reason || `Sage analysis failed (${targetState})`,
    failedState: "ANALYZING",
    summary: sageRes.reason || `Sage analysis failed (${targetState})`,
    archiveDir: sageRes.archivedDir ?? null,
    occurredAt: new Date().toISOString(),
  };
  persistState(state);
  recordEvent({
    questId: state.questId,
    eventType: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
    fromState: "ANALYZING",
    toState: targetState,
    actor: "guild",
    adapter: state.adapter,
    status: "fail",
    gitShaBefore: headSha,
    gitShaAfter: headSha,
    summary: state.escalation.reason,
  });
  safeNotify(
    onProgress,
    {
      type: targetState === "PAUSED_QUOTA" ? "quest_paused" : "quest_blocked",
      persona: "guild",
      stage: "ANALYZING",
      summary: state.escalation.reason,
    },
    secretValues
  );
  return {
    ok: false,
    questId: state.questId,
    questDir,
    state,
    pauseOrBlock: targetState,
    reason: state.escalation.reason,
  };
}

/**
 * Starts a new quest: preflight, issue snapshot, context pack, and initial Sage/Goldfish EGM analysis.
 */
export async function startQuest({
  guildRoot,
  repoArg,
  configArg,
  issueNumber,
  lenses,
  branch,
  withPaladin,
  withIllusionist,
  comments,
  adapter,
  model,
  effort,
  verbose = false,
  offline = false,
  sleepFn,
  onVerboseLine = null,
  onProgress = null,
  onWarning = null,
  github,
  ghExec,
  signalContext = null,
}) {
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw createCodeError(`Invalid --issue value: ${String(issueNumber)}`, "INVALID_ARGUMENT");
  }

  const cliOverrides = {
    adapter,
    model,
    effort,
    branch,
    ...(withPaladin !== undefined ? { withPaladin } : {}),
    ...(withIllusionist !== undefined ? { withIllusionist } : {}),
    ...(comments !== undefined ? { issueComments: comments } : {}),
    ...(lenses !== undefined ? { lenses } : {}),
  };

  const { repoSlug, repoPath, manifest, localConfig, effective } = resolveConfig({
    guildRoot,
    repoArg,
    configArg,
    cliOverrides,
  });

  if (!repoPath || !fs.existsSync(repoPath)) {
    throw createCodeError(
      `Target repository path not found for "${repoSlug}": ${String(repoPath)}`,
      "REPO_NOT_FOUND"
    );
  }

  const questId = generateQuestId(repoSlug, num);
  const procLock = await acquireProcessLock(guildRoot, repoSlug, canonicalizePath(repoPath), questId);
  if (signalContext) {
    signalContext.releaseLock = procLock.release;
  }

  try {
    const secretValues = collectSecretValues(process.env, effective.secretEnvVars);
    const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
    const gitOpts = {
      guildRoot,
      gitGlobalArgs: effective.gitGlobalArgs,
      secretValues,
      onVerboseLine: verboseCb,
    };
    const gh = getGithubApi({ github });
    const ghOpts = {
      cwd: repoPath,
      secretValues,
      ...(ghExec ? { exec: ghExec } : {}),
    };

    await assertCleanWorkingTree(repoPath, gitOpts);
    const sync = await checkBaseSync(repoPath, effective.baseBranch, { ...gitOpts, offline });
    if (sync.behind > 0) {
      throw createCodeError(
        `Base branch "${effective.baseBranch}" is behind origin by ${sync.behind} commit(s). Sync before starting a quest.`,
        "BASE_BEHIND"
      );
    }

    const auth = await gh.checkAuth(ghOpts);
    if (!auth.ok) {
      throw createCodeError(`GitHub CLI authentication failed: ${auth.details}`, "GH_AUTH_ERROR");
    }

    const issueSnapshot = await gh.viewIssue(repoPath, num, ghOpts);
    const isBoss = Array.isArray(issueSnapshot.labels)
      ? issueSnapshot.labels.some((l) => String(l).toLowerCase() === "boss")
      : false;
    const selectedLenses =
      lenses !== undefined
        ? effective.lenses
        : isBoss
          ? [...manifest.defaultLenses]
          : ["combined"];

    const branchName = resolveBranchName(
      manifest.branchTemplate,
      issueSnapshot,
      effective.branchOverride
    );
    const issueBodySha256 = computeStringSha256(issueSnapshot.body ?? "");

    const state = createInitialState({
      questId,
      repoSlug,
      adapter: effective.adapter,
      model: effective.model,
      effort: effective.effort,
      paladinEnabled: effective.paladinEnabled,
      illusionistEnabled: effective.illusionistEnabled,
      lenses: selectedLenses,
      baseBranch: effective.baseBranch,
      branchName,
      issueSnapshot,
      issueBodySha256,
    });

    const { questDir } = initQuestStore(guildRoot, state);
    const { persistState, recordEvent } = makePersister(questDir, secretValues, signalContext);
    if (signalContext) {
      signalContext.activeQuestDir = questDir;
      signalContext.activeQuestId = questId;
      signalContext.activeState = state;
    }

    safeNotify(
      onProgress,
      {
        type: "quest_init",
        persona: "guild",
        stage: "INIT",
        questMeta: buildQuestMeta(state),
      },
      secretValues
    );

    try {
      const packStart = Date.now();
      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "guild",
          stage: "INIT",
          step: "context_pack",
          label: "Packing repository context",
          detail: repoSlug,
        },
        secretValues
      );
      await ensureFreshContextPack(questDir, repoPath, manifest, issueSnapshot, secretValues);
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "guild",
          stage: "INIT",
          step: "context_pack",
          label: "Packed repository context",
          durationMs: Date.now() - packStart,
        },
        secretValues
      );
      const headSha = await getHeadSha(repoPath, gitOpts);

      state.substeps["1"] = {
        mode: "initial",
        runIllusionist: Boolean(state.illusionistEnabled),
        lenses: {},
      };
      state.state = "ANALYZING";
      persistState(state);
      recordEvent({
        questId,
        eventType: "quest_started",
        fromState: "INIT",
        toState: "ANALYZING",
        actor: "guild",
        adapter: state.adapter,
        status: "ok",
        gitShaBefore: headSha,
        gitShaAfter: headSha,
        summary: `Started quest ${questId} for issue #${num}`,
      });

      const commentsEnabled = !offline && effective.issueComments !== false;
      return await runAnalyzingAndHandleOutcome({
        guildRoot,
        questDir,
        state,
        manifest,
        localConfig,
        effective,
        repoPath,
        mode: "initial",
        runIllusionist: Boolean(state.illusionistEnabled),
        secretValues,
        persistState,
        recordEvent,
        gitOpts,
        gh,
        ghOpts,
        commentsEnabled,
        sleepFn,
        verbose,
        onVerboseLine,
        onProgress,
        onWarning,
      });
    } catch (err) {
      if (state.state === "INIT") {
        state.state = "FAILED";
        state.escalation = {
          reason: err?.message || "Setup failed during INIT",
          failedState: "INIT",
          summary: err?.message || "Setup failed during INIT",
          archiveDir: null,
          occurredAt: new Date().toISOString(),
        };
        persistState(state);
        recordEvent({
          questId,
          eventType: "quest_terminal",
          fromState: "INIT",
          toState: "FAILED",
          actor: "guild",
          adapter: state.adapter,
          status: "failed",
          summary: state.escalation.reason,
        });
      }
      throw err;
    }
  } finally {
    procLock.release();
  }
}

/**
 * Feeds DM edits in `spec.md` (diffed against `spec.baseline.md`) back into Sage.
 */
export async function reviseSpec({
  guildRoot,
  questId,
  reAudit = false,
  verbose = false,
  offline = false,
  comments,
  configArg,
  repoArg,
  repoPath: repoPathOverride,
  sleepFn,
  onVerboseLine = null,
  onProgress = null,
  onWarning = null,
  github,
  ghExec,
  signalContext = null,
}) {
  const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
  const state = readState(questDir);
  const resolved = resolveConfig({
    guildRoot,
    repoArg: repoArg ?? repoSlug,
    configArg,
    cliOverrides: {
      adapter: state.adapter,
      model: state.model,
      effort: state.effort,
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      ...(comments !== undefined ? { issueComments: comments } : {}),
      lenses: state.lenses,
    },
  });
  const repoPath = repoPathOverride ?? resolved.repoPath;
  const { manifest, localConfig, effective } = resolved;

  const procLock = await acquireProcessLock(guildRoot, repoSlug, canonicalizePath(repoPath), questId);
  if (signalContext) {
    signalContext.releaseLock = procLock.release;
  }

  try {
    if (state.state !== "AWAITING_SPEC_APPROVAL") {
      throw createCodeError(
        `Cannot revise spec when quest is in state "${state.state}" (expected "AWAITING_SPEC_APPROVAL").`,
        "INVALID_STATE"
      );
    }

    const specPath = path.join(questDir, "spec.md");
    const baselinePath = path.join(questDir, "spec.baseline.md");
    if (!fs.existsSync(specPath) || !fs.existsSync(baselinePath)) {
      throw createCodeError("Missing spec.md or spec.baseline.md in quest directory.", "MISSING_SPEC");
    }

    const secretValues = collectSecretValues(process.env, effective.secretEnvVars);
    const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
    const gitOpts = {
      guildRoot,
      gitGlobalArgs: effective.gitGlobalArgs,
      secretValues,
      onVerboseLine: verboseCb,
    };
    const gh = getGithubApi({ github });
    const ghOpts = {
      cwd: repoPath,
      secretValues,
      ...(ghExec ? { exec: ghExec } : {}),
    };
    const commentsEnabled = !offline && effective.issueComments !== false;

    const specDiff = await diffFilesNoIndex(baselinePath, specPath, gitOpts);
    const designPath = path.join(questDir, "design.md");
    const designBaselinePath = path.join(questDir, "design.baseline.md");
    let designDiff = "";
    if (
      Boolean(state.illusionistEnabled) &&
      fs.existsSync(designPath) &&
      fs.existsSync(designBaselinePath)
    ) {
      designDiff = await diffFilesNoIndex(designBaselinePath, designPath, gitOpts);
    }

    const hasSpecDiff = specDiff.trim().length > 0;
    const hasDesignDiff = designDiff.trim().length > 0;
    if (!hasSpecDiff && !hasDesignDiff) {
      throw createCodeError(
        Boolean(state.illusionistEnabled)
          ? "No changes detected in spec.md or design.md; edit spec.md and/or design.md before running revise."
          : "No changes detected between spec.baseline.md and spec.md; edit spec.md before running revise.",
        "ZERO_SPEC_DIFF"
      );
    }

    const prevRevision = state.specRevision;
    let archivedSpecInfo = null;
    if (hasSpecDiff) {
      const dmEditedRaw = fs.readFileSync(specPath, "utf8");
      archivedSpecInfo = writeArtifact(questDir, `artifacts/spec-rev-${prevRevision}.md`, dmEditedRaw);
      writeArtifact(questDir, "artifacts/spec-diff.patch", specDiff);
    }

    let archivedDesignInfo = null;
    const designDiffRelPath = "artifacts/design-diff.patch";
    if (hasDesignDiff) {
      const dmEditedDesignRaw = fs.readFileSync(designPath, "utf8");
      archivedDesignInfo = writeArtifact(
        questDir,
        `artifacts/design-rev-${prevRevision}.md`,
        dmEditedDesignRaw
      );
      writeArtifact(questDir, designDiffRelPath, designDiff);
    } else {
      const staleDesignDiffPath = path.join(questDir, designDiffRelPath);
      if (fs.existsSync(staleDesignDiffPath)) {
        fs.rmSync(staleDesignDiffPath, { force: true });
      }
    }

    const { persistState, recordEvent } = makePersister(questDir, secretValues, signalContext);
    state.specRevision = prevRevision + 1;
    const revKey = String(state.specRevision);
    if (!state.substeps || typeof state.substeps !== "object") {
      state.substeps = {};
    }

    safeNotify(
      onProgress,
      {
        type: "quest_init",
        persona: "guild",
        stage: !hasSpecDiff && hasDesignDiff ? "DESIGNING" : "ANALYZING",
        questMeta: buildQuestMeta(state),
      },
      secretValues
    );

    const packStart = Date.now();
    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "guild",
        stage: !hasSpecDiff && hasDesignDiff ? "DESIGNING" : "ANALYZING",
        step: "context_pack",
        label: "Refreshing repository context",
        detail: `rev ${state.specRevision}`,
      },
      secretValues
    );
    await ensureFreshContextPack(questDir, repoPath, manifest, state.issueSnapshot, secretValues);
    safeNotify(
      onProgress,
      {
        type: "step_completed",
        persona: "guild",
        stage: !hasSpecDiff && hasDesignDiff ? "DESIGNING" : "ANALYZING",
        step: "context_pack",
        label: "Refreshed repository context",
        durationMs: Date.now() - packStart,
      },
      secretValues
    );
    const headSha = await getHeadSha(repoPath, gitOpts);

    if (!hasSpecDiff && hasDesignDiff) {
      const mode = "design_only";
      state.substeps[revKey] = {
        mode,
        runIllusionist: true,
        lenses: {},
      };
      state.state = "DESIGNING";
      persistState(state);
      recordEvent({
        questId,
        eventType: "spec_revised",
        fromState: "AWAITING_SPEC_APPROVAL",
        toState: "DESIGNING",
        actor: "dm",
        adapter: state.adapter,
        status: "ok",
        gitShaBefore: headSha,
        gitShaAfter: headSha,
        summary: `DM requested visual design revision ${state.specRevision} (mode=${mode})`,
        artifactRefs: [
          { name: "archived_design", path: archivedDesignInfo.path, sha256: archivedDesignInfo.sha256 },
        ],
      });

      const outcome = await runDesigningAndHandleOutcome({
        guildRoot,
        questDir,
        state,
        manifest,
        localConfig,
        effective,
        repoPath,
        secretValues,
        persistState,
        recordEvent,
        gitOpts,
        gh,
        ghOpts,
        commentsEnabled,
        sleepFn,
        verbose,
        onVerboseLine,
        onProgress,
        onWarning,
      });

      if (!outcome.ok) {
        return outcome;
      }

      const designDiffSummary = await diffFilesNoIndex(archivedDesignInfo.absPath, designPath, gitOpts);
      return {
        ...outcome,
        archivedDesignPath: archivedDesignInfo.absPath,
        designDiffSummary,
      };
    }

    const mode = reAudit ? "re_audit" : "revise";
    const runIllusionist = Boolean(state.illusionistEnabled);
    state.substeps[revKey] = {
      mode,
      runIllusionist,
      lenses: {},
    };
    state.state = "ANALYZING";
    persistState(state);
    recordEvent({
      questId,
      eventType: "spec_revised",
      fromState: "AWAITING_SPEC_APPROVAL",
      toState: "ANALYZING",
      actor: "dm",
      adapter: state.adapter,
      status: "ok",
      gitShaBefore: headSha,
      gitShaAfter: headSha,
      summary: `DM requested spec revision ${state.specRevision} (mode=${mode})`,
      artifactRefs: [
        { name: "archived_spec", path: archivedSpecInfo.path, sha256: archivedSpecInfo.sha256 },
        ...(archivedDesignInfo
          ? [{ name: "archived_design", path: archivedDesignInfo.path, sha256: archivedDesignInfo.sha256 }]
          : []),
      ],
    });

    const outcome = await runAnalyzingAndHandleOutcome({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      effective,
      repoPath,
      mode,
      runIllusionist,
      secretValues,
      persistState,
      recordEvent,
      gitOpts,
      gh,
      ghOpts,
      commentsEnabled,
      sleepFn,
      verbose,
      onVerboseLine,
      onProgress,
      onWarning,
    });

    if (!outcome.ok) {
      return outcome;
    }

    const diffSummary = await diffFilesNoIndex(archivedSpecInfo.absPath, specPath, gitOpts);
    let designDiffSummary;
    if (archivedDesignInfo && fs.existsSync(designPath)) {
      designDiffSummary = await diffFilesNoIndex(archivedDesignInfo.absPath, designPath, gitOpts);
    }
    return {
      ...outcome,
      archivedSpecPath: archivedSpecInfo.absPath,
      diffSummary,
      ...(archivedDesignInfo ? { archivedDesignPath: archivedDesignInfo.absPath } : {}),
      ...(designDiffSummary !== undefined ? { designDiffSummary } : {}),
    };
  } finally {
    procLock.release();
  }
}

/**
 * Approves Checkpoint 1 (`spec.md`), checks drift/checkpoints, acquires checkout lease,
 * creates the feature branch, and drives `IMPLEMENTING -> GAUNTLET -> [PALADIN] -> PR_PUBLISHING`.
 */
export async function approveSpec({
  guildRoot,
  questId,
  withPaladin,
  comments,
  allowOpenCheckpoints = false,
  force = false,
  verbose = false,
  offline = false,
  configArg,
  repoArg,
  repoPath: repoPathOverride,
  sleepFn,
  onVerboseLine = null,
  onProgress = null,
  onWarning = null,
  github,
  ghExec,
  signalContext = null,
}) {
  const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
  const state = readState(questDir);
  if (withPaladin === true) {
    state.paladinEnabled = true;
  }

  const resolved = resolveConfig({
    guildRoot,
    repoArg: repoArg ?? repoSlug,
    configArg,
    cliOverrides: {
      adapter: state.adapter,
      model: state.model,
      effort: state.effort,
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      ...(comments !== undefined ? { issueComments: comments } : {}),
      lenses: state.lenses,
    },
  });
  const repoPath = repoPathOverride ?? resolved.repoPath;
  const { manifest, localConfig, effective } = resolved;

  const procLock = await acquireProcessLock(guildRoot, repoSlug, canonicalizePath(repoPath), questId);
  if (signalContext) {
    signalContext.releaseLock = procLock.release;
  }

  try {
    if (state.state !== "AWAITING_SPEC_APPROVAL") {
      throw createCodeError(
        `Cannot approve spec when quest is in state "${state.state}" (expected "AWAITING_SPEC_APPROVAL").`,
        "INVALID_STATE"
      );
    }

    const specPath = path.join(questDir, "spec.md");
    const baselinePath = path.join(questDir, "spec.baseline.md");
    if (!fs.existsSync(specPath)) {
      throw createCodeError("Missing spec.md in quest directory.", "MISSING_SPEC");
    }

    const illusionistActive = Boolean(state.illusionistEnabled);
    const designPath = path.join(questDir, "design.md");
    const designBaselinePath = path.join(questDir, "design.baseline.md");
    let designNormalized = null;
    if (illusionistActive) {
      if (!fs.existsSync(designPath)) {
        throw createCodeError("Missing design.md in quest directory.", "MISSING_DESIGN");
      }
      designNormalized = fs.readFileSync(designPath, "utf8").replace(/\r\n/g, "\n");
    }

    const secretValues = collectSecretValues(process.env, effective.secretEnvVars);
    const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
    const gitOpts = {
      guildRoot,
      gitGlobalArgs: effective.gitGlobalArgs,
      secretValues,
      onVerboseLine: verboseCb,
    };
    const gh = getGithubApi({ github });
    const ghOpts = {
      cwd: repoPath,
      secretValues,
      ...(ghExec ? { exec: ghExec } : {}),
    };

    const rawSpec = fs.readFileSync(specPath, "utf8");
    const specNormalized = rawSpec.replace(/\r\n/g, "\n");

    const specUnresolved = findUnresolvedCheckpoints(specNormalized);
    const designUnresolved =
      designNormalized !== null ? findUnresolvedCheckpoints(designNormalized) : [];
    const unresolved = [...specUnresolved, ...designUnresolved];
    if (unresolved.length > 0 && !allowOpenCheckpoints) {
      const sourceLabel =
        specUnresolved.length > 0 && designUnresolved.length > 0
          ? "spec.md and design.md"
          : designUnresolved.length > 0
            ? "design.md"
            : "spec.md";
      throw createCodeError(
        `Unresolved 🛑 decision checkpoint(s) in ${sourceLabel} (${unresolved.length}):\n${unresolved.join("\n")}\nResolve them or pass --allow-open-checkpoints.`,
        "UNRESOLVED_CHECKPOINTS",
        { unresolved, specUnresolved, designUnresolved }
      );
    }

    await assertCleanWorkingTree(repoPath, gitOpts);

    const liveIssue = await gh.viewIssue(repoPath, state.issueSnapshot.number, ghOpts);
    const liveIssueSha = computeStringSha256(liveIssue.body ?? "");
    if (liveIssueSha !== state.issueBodySha256 && !force) {
      throw createCodeError(
        `GitHub Issue #${state.issueSnapshot.number} body changed since quest started. Re-run with --force to approve anyway.`,
        "ISSUE_DRIFT"
      );
    }

    const sync = await checkBaseSync(repoPath, state.baseBranch, { ...gitOpts, offline });
    if ((sync.ahead > 0 || sync.behind > 0) && !force) {
      throw createCodeError(
        `Base branch "${state.baseBranch}" is not in sync with origin (ahead=${sync.ahead}, behind=${sync.behind}). Re-run with --force to approve anyway.`,
        "BASE_BRANCH_DRIFT"
      );
    }

    await assertBranchAvailable(repoPath, state.branchName, { ...gitOpts, offline });

    const specWritten = writeArtifact(questDir, "spec.md", specNormalized);
    let manualDiffPath = null;
    if (fs.existsSync(baselinePath)) {
      const manualDiff = await diffFilesNoIndex(baselinePath, specPath, gitOpts);
      if (manualDiff.trim().length > 0) {
        const diffInfo = writeArtifact(questDir, "artifacts/manual-diff.patch", manualDiff);
        writeArtifact(questDir, "spec.baseline.md", specNormalized);
        manualDiffPath = diffInfo.path;
      }
    }

    let designSha256 = null;
    let designManualDiffPath = null;
    if (illusionistActive && designNormalized !== null) {
      const designWritten = writeArtifact(questDir, "design.md", designNormalized);
      designSha256 = designWritten.sha256;
      if (fs.existsSync(designBaselinePath)) {
        const designManualDiff = await diffFilesNoIndex(designBaselinePath, designPath, gitOpts);
        if (designManualDiff.trim().length > 0) {
          const diffInfo = writeArtifact(
            questDir,
            "artifacts/design-manual-diff.patch",
            designManualDiff
          );
          writeArtifact(questDir, "design.baseline.md", designNormalized);
          designManualDiffPath = diffInfo.path;
        }
      }
    }

    safeNotify(
      onProgress,
      {
        type: "quest_init",
        persona: "guild",
        stage: "IMPLEMENTING",
        questMeta: buildQuestMeta(state),
      },
      secretValues
    );

    acquireCheckoutLease(guildRoot, repoSlug, {
      questId,
      repoSlug,
      branchName: state.branchName,
    });

    let baseSha;
    const checkoutStart = Date.now();
    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "guild",
        stage: "IMPLEMENTING",
        step: "git_checkout",
        label: `Checking out ${state.branchName}`,
        detail: state.baseBranch,
      },
      secretValues
    );
    try {
      const checkout = await checkoutFeatureBranch(repoPath, state.baseBranch, state.branchName, {
        ...gitOpts,
        offline,
      });
      baseSha = checkout.baseSha;
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "guild",
          stage: "IMPLEMENTING",
          step: "git_checkout",
          label: `Checked out ${state.branchName}`,
          durationMs: Date.now() - checkoutStart,
        },
        secretValues
      );
    } catch (err) {
      safeNotify(
        onProgress,
        {
          type: "step_failed",
          persona: "guild",
          stage: "IMPLEMENTING",
          step: "git_checkout",
          label: `Checkout ${state.branchName}`,
          summary: err?.message || String(err),
          durationMs: Date.now() - checkoutStart,
        },
        secretValues
      );
      releaseCheckoutLease(guildRoot, repoSlug, questId);
      throw err;
    }

    const { persistState, recordEvent } = makePersister(questDir, secretValues, signalContext);
    state.baseSha = baseSha;
    state.lastCheckpointSha = baseSha;
    state.checkpoint1 = {
      specSha256: specWritten.sha256,
      manualDiffPath,
      designSha256: designSha256 ?? null,
      designManualDiffPath: designManualDiffPath ?? null,
      approvedAt: new Date().toISOString(),
    };
    state.state = "IMPLEMENTING";
    persistState(state);
    recordEvent({
      questId,
      eventType: "spec_approved",
      fromState: "AWAITING_SPEC_APPROVAL",
      toState: "IMPLEMENTING",
      actor: "dm",
      adapter: state.adapter,
      status: "ok",
      gitShaBefore: baseSha,
      gitShaAfter: baseSha,
      summary: `Approved spec (sha256=${specWritten.sha256.slice(0, 12)}) on branch ${state.branchName}`,
      artifactRefs: [
        { name: "spec", path: "spec.md", sha256: specWritten.sha256 },
        ...(designSha256 ? [{ name: "design", path: "design.md", sha256: designSha256 }] : []),
      ],
    });

    const invokeAdapter = createRateLimitedRunner({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      adapterName: state.adapter,
      model: state.model,
      effort: state.effort,
      secretValues,
      verbose,
      sleepFn,
      onVerboseLine,
      onProgress,
    });

    const commentsEnabled = !offline && effective.issueComments !== false;
    return await runExecutionLoop({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      effective,
      repoPath,
      secretValues,
      persistState,
      recordEvent,
      invokeAdapter,
      gitOpts,
      ghOpts,
      gh,
      commentsEnabled,
      verbose,
      onVerboseLine,
      onProgress,
      onWarning,
    });
  } finally {
    procLock.release();
  }
}

/**
 * Resumes an interrupted, quota-paused, blocked, or PR-awaiting quest.
 */
export async function resumeQuest({
  guildRoot,
  questId,
  adapter,
  model,
  effort,
  grantRetries,
  comments,
  verbose = false,
  offline = false,
  configArg,
  repoArg,
  repoPath: repoPathOverride,
  sleepFn,
  onVerboseLine = null,
  onProgress = null,
  onWarning = null,
  github,
  ghExec,
  signalContext = null,
}) {
  const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
  const state = readState(questDir);

  const resolved = resolveConfig({
    guildRoot,
    repoArg: repoArg ?? repoSlug,
    configArg,
    cliOverrides: {
      adapter: adapter !== undefined ? adapter : state.adapter,
      model: model !== undefined ? model : state.model,
      effort: effort !== undefined ? effort : state.effort,
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      ...(comments !== undefined ? { issueComments: comments } : {}),
      lenses: state.lenses,
    },
  });
  const repoPath = repoPathOverride ?? resolved.repoPath;
  const { manifest, localConfig, effective } = resolved;

  const procLock = await acquireProcessLock(guildRoot, repoSlug, canonicalizePath(repoPath), questId);
  if (signalContext) {
    signalContext.releaseLock = procLock.release;
  }

  try {
    const secretValues = collectSecretValues(process.env, effective.secretEnvVars);
    const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
    const gitOpts = {
      guildRoot,
      gitGlobalArgs: effective.gitGlobalArgs,
      secretValues,
      onVerboseLine: verboseCb,
    };
    const gh = getGithubApi({ github });
    const ghOpts = {
      cwd: repoPath,
      secretValues,
      ...(ghExec ? { exec: ghExec } : {}),
    };
    const commentsEnabled = !offline && effective.issueComments !== false;
    const { persistState, recordEvent } = makePersister(questDir, secretValues, signalContext);

    if (adapter !== undefined) state.adapter = effective.adapter;
    if (model !== undefined) state.model = effective.model;
    if (effort !== undefined) state.effort = effective.effort;

    if (TERMINAL_STATES.has(state.state)) {
      return { ok: true, questId, questDir, state, terminal: true };
    }

    if (state.state === "AWAITING_SPEC_APPROVAL") {
      persistState(state);
      return { ok: true, questId, questDir, state, awaiting: "checkpoint1" };
    }

    if (state.state === "AWAITING_PR_APPROVAL") {
      if (!state.pr?.number) {
        throw createCodeError("Quest is in AWAITING_PR_APPROVAL without state.pr.number.", "INVALID_STATE");
      }
      safeNotify(
        onProgress,
        {
          type: "quest_init",
          persona: "guild",
          stage: "AWAITING_PR_APPROVAL",
          questMeta: buildQuestMeta(state),
        },
        secretValues
      );
      const syncStart = Date.now();
      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "guild",
          stage: "AWAITING_PR_APPROVAL",
          step: "pr_sync",
          label: `Syncing PR #${state.pr.number} status`,
          detail: state.branchName,
        },
        secretValues
      );
      const prStatus = await gh.viewPullRequestState(repoPath, state.pr.number, ghOpts);
      state.pr.state = prStatus.state;
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "guild",
          stage: "AWAITING_PR_APPROVAL",
          step: "pr_sync",
          label: `PR #${state.pr.number} is ${prStatus.state}`,
          durationMs: Date.now() - syncStart,
        },
        secretValues
      );
      if (prStatus.state === "MERGED") {
        state.state = "COMPLETED";
        releaseCheckoutLease(guildRoot, repoSlug, questId);
        persistState(state);
        recordEvent({
          questId,
          eventType: "quest_terminal",
          fromState: "AWAITING_PR_APPROVAL",
          toState: "COMPLETED",
          actor: "dm",
          status: "ok",
          summary: `PR #${state.pr.number} merged`,
        });
        safeNotify(
          onProgress,
          {
            type: "quest_completed",
            persona: "guild",
            stage: "COMPLETED",
            summary: `PR #${state.pr.number} merged — Quest COMPLETED`,
          },
          secretValues
        );
      } else if (prStatus.state === "CLOSED") {
        state.state = "ABORTED";
        releaseCheckoutLease(guildRoot, repoSlug, questId);
        persistState(state);
        recordEvent({
          questId,
          eventType: "quest_terminal",
          fromState: "AWAITING_PR_APPROVAL",
          toState: "ABORTED",
          actor: "dm",
          status: "closed",
          summary: `PR #${state.pr.number} closed without merge`,
        });
        safeNotify(
          onProgress,
          {
            type: "quest_aborted",
            persona: "guild",
            stage: "AWAITING_PR_APPROVAL",
            summary: `PR #${state.pr.number} closed without merge — Quest ABORTED`,
          },
          secretValues
        );
      } else {
        persistState(state);
      }
      return { ok: true, questId, questDir, state, pr: state.pr };
    }

    let resumeTarget = state.state;
    const isPausedOrBlocked = state.state === "PAUSED_QUOTA" || state.state === "BLOCKED_DM";

    if (isPausedOrBlocked) {
      const failedState = state.interruptedState || state.escalation?.failedState;
      if (!failedState) {
        throw createCodeError(
          `Cannot resume quest from ${state.state}: missing interruptedState.`,
          "INVALID_STATE"
        );
      }
      resumeTarget = failedState;

      if (state.state === "BLOCKED_DM") {
        const gateMap = {
          ANALYZING: "spec",
          DESIGNING: "illusionist",
          IMPLEMENTING: "artificerAttempts",
          GAUNTLET: "gauntlet",
          PALADIN: "paladin",
        };
        const gate = gateMap[failedState];
        const explicitGrant = grantRetries !== undefined;
        let grantAmount = 0;

        if (explicitGrant) {
          const parsedGrant = Number(grantRetries);
          if (!Number.isInteger(parsedGrant) || parsedGrant <= 0) {
            throw createCodeError(`--grant-retries must be a positive integer, got: ${String(grantRetries)}`, "INVALID_ARGUMENT");
          }
          grantAmount = parsedGrant;
        } else if (gate && !hasRetryBudget(state, manifest, gate)) {
          grantAmount = 1;
        } else if (
          (failedState === "GAUNTLET" || failedState === "PALADIN") &&
          !hasRetryBudget(state, manifest, "artificerAttempts")
        ) {
          grantAmount = 1;
        }

        if (grantAmount > 0 && gate) {
          if (!state.grantedRetries || typeof state.grantedRetries !== "object") {
            state.grantedRetries = {
              spec: 0,
              illusionist: 0,
              gauntlet: 0,
              paladin: 0,
              artificerAttempts: 0,
            };
          }
          state.grantedRetries[gate] = (state.grantedRetries[gate] ?? 0) + grantAmount;
          if (failedState === "GAUNTLET" || failedState === "PALADIN") {
            state.grantedRetries.artificerAttempts =
              (state.grantedRetries.artificerAttempts ?? 0) + grantAmount;
          }
        }

        if (failedState === "GAUNTLET") {
          const latestGauntlet = readLatestJsonArtifact(questDir, "gauntlet-report-");
          if (
            latestGauntlet?.preflightOk !== false &&
            (grantAmount > 0 || !hasRetryBudget(state, manifest, "gauntlet"))
          ) {
            resumeTarget = "IMPLEMENTING";
          }
        } else if (failedState === "PALADIN") {
          const latestReview = readLatestJsonArtifact(questDir, "review-report-");
          if (
            latestReview?.verdict === "REQUEST_CHANGES" &&
            (grantAmount > 0 || !hasRetryBudget(state, manifest, "paladin"))
          ) {
            resumeTarget = "IMPLEMENTING";
          }
        }
      }
    } else if (!ACTIVE_STATES.has(state.state)) {
      throw createCodeError(`Cannot resume quest in state "${state.state}".`, "INVALID_STATE");
    }

    const initialFeedback = reconstructFeedback(questDir, state);

    state.state = resumeTarget;
    state.interruptedState = null;
    if (isPausedOrBlocked) {
      state.escalation = {
        reason: null,
        failedState: null,
        summary: null,
        archiveDir: null,
        occurredAt: null,
      };
    }
    persistState(state);

    safeNotify(
      onProgress,
      {
        type: "quest_init",
        persona: "guild",
        stage: resumeTarget,
        questMeta: buildQuestMeta(state),
      },
      secretValues
    );

    if (resumeTarget === "ANALYZING") {
      await assertCleanWorkingTree(repoPath, gitOpts);
      const packStart = Date.now();
      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "guild",
          stage: "ANALYZING",
          step: "context_pack",
          label: "Refreshing repository context",
          detail: repoSlug,
        },
        secretValues
      );
      await ensureFreshContextPack(questDir, repoPath, manifest, state.issueSnapshot, secretValues);
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "guild",
          stage: "ANALYZING",
          step: "context_pack",
          label: "Refreshed repository context",
          durationMs: Date.now() - packStart,
        },
        secretValues
      );
      const revKey = String(state.specRevision);
      const mode =
        state.substeps?.[revKey]?.mode || (state.specRevision > 1 ? "revise" : "initial");
      const runIllusionist =
        state.substeps?.[revKey]?.runIllusionist ?? Boolean(state.illusionistEnabled);

      return await runAnalyzingAndHandleOutcome({
        guildRoot,
        questDir,
        state,
        manifest,
        localConfig,
        effective,
        repoPath,
        mode,
        runIllusionist,
        secretValues,
        persistState,
        recordEvent,
        gitOpts,
        gh,
        ghOpts,
        commentsEnabled,
        sleepFn,
        verbose,
        onVerboseLine,
        onProgress,
        onWarning,
      });
    }

    if (resumeTarget === "DESIGNING") {
      await assertCleanWorkingTree(repoPath, gitOpts);
      const packStart = Date.now();
      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "guild",
          stage: "DESIGNING",
          step: "context_pack",
          label: "Refreshing repository context",
          detail: repoSlug,
        },
        secretValues
      );
      await ensureFreshContextPack(questDir, repoPath, manifest, state.issueSnapshot, secretValues);
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "guild",
          stage: "DESIGNING",
          step: "context_pack",
          label: "Refreshed repository context",
          durationMs: Date.now() - packStart,
        },
        secretValues
      );
      return await runDesigningAndHandleOutcome({
        guildRoot,
        questDir,
        state,
        manifest,
        localConfig,
        effective,
        repoPath,
        secretValues,
        persistState,
        recordEvent,
        gitOpts,
        gh,
        ghOpts,
        commentsEnabled,
        sleepFn,
        verbose,
        onVerboseLine,
        onProgress,
        onWarning,
      });
    }

    acquireCheckoutLease(guildRoot, repoSlug, {
      questId,
      repoSlug,
      branchName: state.branchName,
    });

    const currentBranch = await getCurrentBranch(repoPath, gitOpts);
    if (currentBranch !== state.branchName) {
      throw createCodeError(
        `Cannot resume ${resumeTarget}: expected branch "${state.branchName}", found "${currentBranch}".`,
        "BRANCH_MISMATCH"
      );
    }

    if (resumeTarget === "PR_PUBLISHING") {
      let headSha = await getHeadSha(repoPath, gitOpts);
      let rollbackTarget = state.publishing?.squashedSha || state.lastCheckpointSha;

      if (state.publishing?.squashedSha) {
        if (headSha !== state.publishing.squashedSha) {
          throw createCodeError(
            `Cannot resume PR_PUBLISHING: expected HEAD ${state.publishing.squashedSha}, found ${headSha}.`,
            "HEAD_MISMATCH"
          );
        }
      } else if (headSha !== state.lastCheckpointSha) {
        const adopted = await detectUnpersistedSquash(
          repoPath,
          state.baseSha,
          state.lastCheckpointSha,
          gitOpts
        );
        if (!adopted) {
          throw createCodeError(
            `Cannot resume PR_PUBLISHING: expected HEAD ${state.lastCheckpointSha}, found ${headSha}.`,
            "HEAD_MISMATCH"
          );
        }
        state.publishing.squashedSha = adopted;
        rollbackTarget = adopted;
        persistState(state);
        recordEvent({
          questId,
          eventType: "pr_squashed",
          fromState: "PR_PUBLISHING",
          toState: "PR_PUBLISHING",
          actor: "guild",
          adapter: null,
          status: "ok",
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: adopted,
          summary: `Adopted unpersisted squashed commit ${adopted.slice(0, 7)}`,
        });
      }

      try {
        await assertCleanWorkingTree(repoPath, gitOpts);
      } catch (err) {
        if (err?.code === "DIRTY_WORKING_TREE") {
          const archiveDir = path.join(questDir, "artifacts", `aborted-PR_PUBLISHING-crash-${Date.now()}`);
          const preIgnored = await snapshotIgnoredFiles(repoPath, gitOpts);
          await archiveAndRollback(repoPath, rollbackTarget, archiveDir, preIgnored, gitOpts);
        } else {
          throw err;
        }
      }
    } else {
      const headSha = await getHeadSha(repoPath, gitOpts);
      if (headSha !== state.lastCheckpointSha) {
        throw createCodeError(
          `Cannot resume ${resumeTarget}: expected HEAD ${state.lastCheckpointSha}, found ${headSha}.`,
          "HEAD_MISMATCH"
        );
      }
      try {
        await assertCleanWorkingTree(repoPath, gitOpts);
      } catch (err) {
        if (err?.code === "DIRTY_WORKING_TREE") {
          const archiveDir = path.join(questDir, "artifacts", `aborted-${resumeTarget}-crash-${Date.now()}`);
          const preIgnored = await snapshotIgnoredFiles(repoPath, gitOpts);
          await archiveAndRollback(repoPath, state.lastCheckpointSha, archiveDir, preIgnored, gitOpts);
        } else {
          throw err;
        }
      }
    }

    const invokeAdapter = createRateLimitedRunner({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      adapterName: state.adapter,
      model: state.model,
      effort: state.effort,
      secretValues,
      verbose,
      sleepFn,
      onVerboseLine,
      onProgress,
    });

    return await runExecutionLoop({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      effective,
      repoPath,
      secretValues,
      persistState,
      recordEvent,
      invokeAdapter,
      gitOpts,
      ghOpts,
      gh,
      commentsEnabled,
      initialFeedback,
      verbose,
      onVerboseLine,
      onProgress,
      onWarning,
    });
  } finally {
    procLock.release();
  }
}

/**
 * Aborts a quest, archiving and rolling back active checkout edits only if this quest
 * holds `active-checkout.json` (skipping repo Git mutations in pre-branch/post-PR states).
 */
export async function abortQuest({
  guildRoot,
  questId,
  toBase = false,
  verbose = false,
  configArg,
  repoArg,
  repoPath: repoPathOverride,
  onVerboseLine = null,
  signalContext = null,
}) {
  const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
  const state = readState(questDir);

  const resolved = resolveConfig({
    guildRoot,
    repoArg: repoArg ?? repoSlug,
    configArg,
    cliOverrides: {
      adapter: state.adapter,
      model: state.model,
      effort: state.effort,
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      lenses: state.lenses,
    },
  });
  const repoPath = repoPathOverride ?? resolved.repoPath;
  const { effective } = resolved;

  const procLock = await acquireProcessLock(guildRoot, repoSlug, canonicalizePath(repoPath), questId);
  if (signalContext) {
    signalContext.releaseLock = procLock.release;
  }

  try {
    const prevState = state.state;
    if (prevState === "ABORTED") {
      return { ok: true, questId, questDir, state, alreadyAborted: true };
    }
    if (prevState === "COMPLETED" || prevState === "FAILED") {
      throw createCodeError(
        `Cannot abort quest in terminal state "${prevState}".`,
        "INVALID_STATE"
      );
    }

    const secretValues = collectSecretValues(process.env, effective.secretEnvVars);
    const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
    const gitOpts = {
      guildRoot,
      gitGlobalArgs: effective.gitGlobalArgs,
      secretValues,
      onVerboseLine: verboseCb,
    };
    const { persistState, recordEvent } = makePersister(questDir, secretValues, signalContext);

    const activeCheckout = readCheckoutLease(guildRoot, repoSlug);
    const skipGitStates = new Set([
      "INIT",
      "ANALYZING",
      "DESIGNING",
      "AWAITING_SPEC_APPROVAL",
      "AWAITING_PR_APPROVAL",
    ]);

    let gitShaAfter = state.lastCheckpointSha || state.baseSha || null;

    if (!skipGitStates.has(prevState) && activeCheckout?.questId === questId) {
      const targetSha = toBase
        ? (state.baseSha || state.lastCheckpointSha)
        : (state.lastCheckpointSha || state.baseSha);
      if (targetSha) {
        const archiveDir = path.join(questDir, "artifacts", `aborted-${prevState}-${Date.now()}`);
        const preIgnored = await snapshotIgnoredFiles(repoPath, gitOpts);
        await archiveAndRollback(repoPath, targetSha, archiveDir, preIgnored, gitOpts);
        gitShaAfter = targetSha;
      }
      if (toBase && state.baseBranch) {
        const switched = await switchBranch(repoPath, state.baseBranch, gitOpts);
        gitShaAfter = switched.headSha;
      }
    }

    if (activeCheckout?.questId === questId) {
      releaseCheckoutLease(guildRoot, repoSlug, questId);
    }

    state.state = "ABORTED";
    state.interruptedState = null;
    persistState(state);
    recordEvent({
      questId,
      eventType: "quest_terminal",
      fromState: prevState,
      toState: "ABORTED",
      actor: "dm",
      adapter: state.adapter,
      status: "aborted",
      gitShaBefore: state.lastCheckpointSha || state.baseSha || null,
      gitShaAfter,
      summary: `Quest aborted from ${prevState}${toBase ? " (--to-base)" : ""}`,
    });

    return { ok: true, questId, questDir, state };
  } finally {
    procLock.release();
  }
}
