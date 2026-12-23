import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/index.mjs";
import {
  assertSandboxImageConfigured,
  resolveBranchName,
  resolveConfig,
  resolveRoleModelEffort,
  canonicalizePath,
} from "../config/manifest.mjs";
import {
  formatArtificerComment,
  formatGauntletComment,
  formatGoldfishComment,
  formatIllusionistComment,
  formatPaladinComment,
  formatPrReworkComment,
  formatSageComment,
  postPersonaComment,
  postPullRequestComment,
} from "../core/comments.mjs";
import { ensureFreshContextPack } from "../core/context-pack.mjs";
import {
  cleanupComposeRuntimeDir,
  computeWorktreeComposeIdentity,
  prepareWorktreeComposeContext,
} from "../core/docker-compose.mjs";
import { runGauntlet } from "../core/gauntlet.mjs";
import {
  archiveAndRollback,
  assertBranchAvailable,
  assertCleanWorkingTree,
  auditWriteChanges,
  checkBaseSync,
  checkoutFeatureBranch,
  createHandoffHookCommit,
  createSquashedCommit,
  createWorktree,
  detectUnpersistedHandoffCommit,
  detectUnpersistedSquash,
  detectUnpersistedWaveCheckpoint,
  diffFilesNoIndex,
  findWorktreeForBranch,
  getBranchHeadSha,
  getCurrentBranch,
  getHeadSha,
  listChangedFiles,
  listModifiedPreexistingTests,
  listWorktrees,
  pruneWorktrees,
  pushBranch,
  removeWorktree,
  resolveRefSha,
  snapshotIgnoredFiles,
  switchBranch,
  writeRangePatch,
} from "../core/git.mjs";
import * as defaultGithub from "../core/github.mjs";
import {
  buildHandoffTemplateContext,
  executeHandoffHooks,
  extractSpecOverview,
} from "../core/handoff-hooks.mjs";
import {
  buildAgentEnv,
  cleanupDockerContainers,
  createAdapterExec,
  ensureRuntimeDirs,
  teardownDockerComposeProject,
} from "../core/process.mjs";
import {
  formatPrFeedbackMarkdown,
  selectActionablePrFeedback,
} from "../core/pr-feedback.mjs";
import { normalizePersona, safeNotify } from "../core/progress.mjs";
import { collectSecretValues, redact } from "../core/redactor.mjs";
import { createContainerizedAdapterExec } from "../core/sandbox.mjs";
import {
  acquireCheckoutLease,
  acquireProcessLock,
  acquireQuestProcessLock,
  acquireWorktreeLease,
  appendEventSerialized,
  computeSha256,
  computeStringSha256,
  createInitialState,
  findQuestDir,
  generateQuestId,
  initQuestStore,
  readCheckoutLease,
  readState,
  readWorktreeLease,
  releaseCheckoutLease,
  releaseWorktreeLease,
  withRepoGitLock,
  writeArtifact,
  writeStateSerialized,
} from "../core/store.mjs";
import {
  formatGold,
  normalizeUsage,
  recordTokenUsageInState,
  summarizeTokenUsage,
} from "../core/usage.mjs";
import {
  DEFAULT_GOLDFISH_CONCURRENCY,
  extractFirstH1Heading,
  findUnresolvedCheckpoints,
  getEffectiveProtectedPaths,
  isValidGoldfishConcurrency,
} from "../core/validators.mjs";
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
const EXECUTION_SANDBOX_STATES = new Set([
  "IMPLEMENTING",
  "GAUNTLET",
  "PALADIN",
  "PR_PUBLISHING",
]);
const NON_CAP_PR_BLOCK_CODES = new Set([
  "REMOTE_HEAD_DRIFT",
  "LOCAL_HEAD_DRIFT",
  "EMPTY_PR_FEEDBACK",
]);

function sanitizeArtificerSandboxState(artificerSandbox) {
  if (!artificerSandbox || typeof artificerSandbox !== "object") {
    return { enabled: false, image: null };
  }
  return {
    enabled: Boolean(artificerSandbox.enabled),
    image:
      typeof artificerSandbox.image === "string" && artificerSandbox.image.trim().length > 0
        ? artificerSandbox.image.trim()
        : null,
  };
}

function assertSandboxReadyForAdapter(effective, adapterName, localConfig) {
  const sandboxConfig = effective?.artificerSandbox ?? null;
  if (sandboxConfig?.enabled !== true) {
    return;
  }
  const resolvedName = adapterName ?? effective?.adapter ?? localConfig?.defaultAdapter ?? "agy";
  const adapter = getAdapter(resolvedName, localConfig ?? {});
  if (adapter.supportsContainerSandbox === false) {
    return;
  }
  if (adapter.supportsContainerSandbox !== true) {
    throw createCodeError(
      `Adapter "${resolvedName}" does not support containerized Artificer sandboxing.`,
      "SANDBOX_UNSUPPORTED_ADAPTER"
    );
  }
  assertSandboxImageConfigured(sandboxConfig);
}

function defaultSleep(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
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

/**
 * @param {string} message
 * @param {string} code
 * @param {Record<string, any>} [extra]
 * @returns {import("../core/types.mjs").GuildError}
 */
function createCodeError(message, code, extra = {}) {
  const err = /** @type {import("../core/types.mjs").GuildError} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

const PERSONA_DISPLAY_NAMES = Object.freeze({
  sage: "Sage",
  goldfish: "Goldfish",
  illusionist: "Illusionist",
  artificer: "Artificer",
  paladin: "Paladin",
  bard: "Bard",
  gauntlet: "Gauntlet",
  guild: "Guild",
});

function formatPersonaDisplayName(personaId) {
  const key = String(personaId ?? "").trim().toLowerCase();
  if (Object.hasOwn(PERSONA_DISPLAY_NAMES, key)) {
    return PERSONA_DISPLAY_NAMES[key];
  }
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : "Guild";
}

/**
 * Builds CLI animator and progress metadata from a quest state snapshot.
 * @param {import("../core/types.mjs").QuestState | null | undefined} state
 * @returns {{
 *   questId: string | null,
 *   issueNumber: number | null,
 *   issueTitle: string,
 *   isBoss: boolean,
 *   illusionistEnabled: boolean,
 *   paladinEnabled: boolean,
 *   lenses: string[],
 *   initialGold: number,
 *   goldEstimated: boolean,
 * }}
 */
export function buildQuestMeta(state) {
  const labels = Array.isArray(state?.issueSnapshot?.labels) ? state.issueSnapshot.labels : [];
  const isBoss = labels.some((l) => String(l).toLowerCase() === "boss");
  const totals = state?.tokenUsage?.totals;
  const initialGold =
    typeof totals?.totalTokens === "number" &&
    Number.isFinite(totals.totalTokens) &&
    totals.totalTokens > 0
      ? Math.round(totals.totalTokens)
      : 0;
  const goldEstimated =
    (totals?.calls ?? 0) > 0 && (totals?.estimatedCalls ?? 0) > 0;
  return {
    questId: state?.questId ?? null,
    issueNumber: state?.issueSnapshot?.number ?? null,
    issueTitle: state?.issueSnapshot?.title ?? "",
    isBoss,
    illusionistEnabled: Boolean(state?.illusionistEnabled),
    paladinEnabled: Boolean(state?.paladinEnabled),
    lenses: Array.isArray(state?.lenses) ? [...state.lenses] : [],
    initialGold,
    goldEstimated,
  };
}

/**
 * Concurrency-safe disk-first usage recorder backed by serialized state writes.
 * Mutates `latest` inside `persistState`'s FIFO lock and mirrors `saved.tokenUsage`
 * back onto in-memory `state` only after disk persistence succeeds.
 * @param {import("../core/types.mjs").QuestState} state
 * @param {import("../core/types.mjs").StatePersister} persistState
 * @returns {(entry: Record<string, any>) => Promise<void>}
 */
export function createUsageRecorder(state, persistState) {
  return async function onUsageRecorded(entry) {
    const saved = await persistState((latest) => {
      recordTokenUsageInState(latest, entry);
      return latest;
    });
    if (saved?.tokenUsage) {
      state.tokenUsage = structuredClone(saved.tokenUsage);
    }
  };
}

/**
 * Emits an `invocation_failed` chronicle event when an intermediate `rate_limited`
 * retry burned non-zero tokens before cooling down, keeping Live and Replay 1-to-1.
 * @param {import("../core/types.mjs").QuestState} state
 * @param {(ev: import("../core/types.mjs").ChronicleEvent) => Promise<any>} recordEvent
 * @returns {(entry: Record<string, any>) => Promise<void>}
 */
export function createRateLimitEventRecorder(state, recordEvent) {
  return async function onRateLimitUsageEvent(entry) {
    if (!entry?.usage || !(entry.usage.totalTokens > 0)) {
      return;
    }
    await recordEvent({
      questId: state.questId,
      eventType: "invocation_failed",
      fromState: entry.stage ?? state.state,
      toState: entry.stage ?? state.state,
      actor: entry.persona,
      adapter: entry.adapter,
      step: entry.task,
      attempt: entry.attempt ?? entry.revision ?? undefined,
      status: "rate_limited",
      model: entry.model,
      effort: entry.effort,
      durationMs: entry.durationMs,
      usage: entry.usage,
      summary: `${entry.task} hit rate limit before retry (${formatGold(entry.usage.totalTokens, { estimated: entry.usage.estimated })})`,
    });
  };
}

function hasRetryBudget(state, manifest, key) {
  const limitMap = {
    spec: manifest.retryLimits.spec,
    illusionist: manifest.retryLimits.illusionist,
    gauntlet: manifest.retryLimits.gauntlet,
    paladin: manifest.retryLimits.paladin,
    prRework: manifest.retryLimits.prRework ?? 2,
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

/**
 * @param {string} questDir
 * @param {string[]} secretValues
 * @param {any} signalContext
 * @returns {{
 *   persistState: import("../core/types.mjs").StatePersister,
 *   recordEvent: (ev: import("../core/types.mjs").ChronicleEvent) => Promise<import("../core/types.mjs").ChronicleEvent>,
 * }}
 */
function makePersister(questDir, secretValues, signalContext) {
  /** @type {import("../core/types.mjs").StatePersister} */
  const persistState = async (stateOrUpdater) => {
    let arg;
    if (typeof stateOrUpdater === "function") {
      arg = async (current) => {
        const updated = await stateOrUpdater(current);
        const next = updated !== undefined ? updated : current;
        next.updatedAt = new Date().toISOString();
        return next;
      };
    } else {
      stateOrUpdater.updatedAt = new Date().toISOString();
      arg = stateOrUpdater;
    }
    const saved = await writeStateSerialized(questDir, arg);
    if (signalContext) {
      signalContext.activeQuestDir = questDir;
      signalContext.activeQuestId = saved.questId;
      signalContext.activeState = saved;
    }
    return saved;
  };
  persistState.supportsUpdater = true;

  const recordEvent = async (ev) => {
    return await appendEventSerialized(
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

function resolveQuestWorktreePath(guildRoot, effective, repoSlug, issueNumber, questId) {
  const questHash8 = computeStringSha256(questId).slice(0, 8);
  const rootDir = effective?.worktree?.rootDir || path.join(guildRoot, ".runtime", "quest-wt");
  return path.join(rootDir, `${repoSlug}-i${issueNumber}-${questHash8}`);
}

/**
 * @param {{ cliWorktree?: boolean, state?: import("../core/types.mjs").QuestState | null, effective?: any }} params
 * @returns {"in_place" | "worktree"}
 */
function resolveEffectiveCheckoutMode({ cliWorktree, state, effective }) {
  if (state?.baseSha) {
    const lockedMode = state.checkoutMode === "worktree" ? "worktree" : "in_place";
    if (cliWorktree !== undefined) {
      const requestedMode = cliWorktree ? "worktree" : "in_place";
      if (requestedMode !== lockedMode) {
        throw createCodeError(
          `Cannot override checkoutMode to "${requestedMode}" after branch/worktree creation (quest is locked to "${lockedMode}").`,
          "CHECKOUT_MODE_LOCKED",
          { lockedMode, requestedMode }
        );
      }
    }
    return lockedMode;
  }
  if (cliWorktree !== undefined) {
    return cliWorktree ? "worktree" : "in_place";
  }
  if (state?.checkoutMode === "worktree" || state?.checkoutMode === "in_place") {
    return state.checkoutMode;
  }
  return effective?.worktree?.enabled ? "worktree" : "in_place";
}

async function acquireQuestLock(
  guildRoot,
  repoSlug,
  canonicalRepoPath,
  questId,
  questDir,
  checkoutMode,
  options = {}
) {
  if (checkoutMode === "worktree") {
    return await acquireQuestProcessLock(
      questDir,
      { repoSlug, canonicalRepoPath, questId },
      options
    );
  }
  return await acquireProcessLock(guildRoot, repoSlug, canonicalRepoPath, questId, options);
}

async function withAnalyzeWorktree(
  {
    guildRoot,
    repoSlug,
    mainRepoPath,
    baseBranch,
    questId,
    checkoutMode,
    requireCleanInPlace = true,
    gitOpts,
    signalContext = null,
  },
  fn
) {
  if (checkoutMode !== "worktree") {
    if (requireCleanInPlace) {
      await assertCleanWorkingTree(mainRepoPath, gitOpts);
    }
    return await fn(mainRepoPath);
  }

  const runtimeDirs = ensureRuntimeDirs(guildRoot);
  const questHash8 = computeStringSha256(questId).slice(0, 8);
  const analyzeWtPath = path.join(runtimeDirs.worktreesRoot, `${questHash8}-analyze`);

  await withRepoGitLock(guildRoot, repoSlug, async () => {
    if (fs.existsSync(analyzeWtPath)) {
      await removeWorktree(mainRepoPath, analyzeWtPath, gitOpts);
    }
    const baseSha = await resolveRefSha(mainRepoPath, baseBranch, gitOpts);
    await createWorktree(mainRepoPath, analyzeWtPath, baseSha, gitOpts);
  });

  signalContext?.activeWorktrees?.set(analyzeWtPath, {
    repoPath: mainRepoPath,
    gitOpts,
    guildRoot,
    repoSlug,
  });

  try {
    return await fn(analyzeWtPath);
  } finally {
    try {
      await withRepoGitLock(guildRoot, repoSlug, async () => {
        await removeWorktree(mainRepoPath, analyzeWtPath, gitOpts);
      });
    } catch {
      // Best-effort ephemeral analyze worktree cleanup
    }
    signalContext?.activeWorktrees?.delete(analyzeWtPath);
  }
}

/**
 * Cleans up any orphaned ephemeral worktrees belonging to `questId` from both
 * `git worktree list` and `<guildRoot>/.runtime/wt/`, then runs `git worktree prune`.
 * @param {string} guildRoot
 * @param {string} repoPath
 * @param {string} questId
 * @param {Record<string, any>} [gitOpts]
 * @param {{ excludePaths?: string[], repoSlug?: string | null }} [options]
 * @returns {Promise<{ removed: string[] }>}
 */
export async function cleanupQuestWorktrees(
  guildRoot,
  repoPath,
  questId,
  gitOpts = {},
  { excludePaths = [], repoSlug = null } = {}
) {
  if (!guildRoot || !repoPath || !questId) {
    return { removed: [] };
  }
  const questHash8 = computeStringSha256(questId).slice(0, 8);
  const prefix = `${questHash8}-`;
  const canonRepo = canonicalizePath(repoPath);
  const excludedSet = new Set(
    (Array.isArray(excludePaths) ? excludePaths : [])
      .filter((p) => typeof p === "string" && p.trim().length > 0)
      .map((p) => canonicalizePath(p))
  );

  const runSerialized = (fn) =>
    repoSlug ? withRepoGitLock(guildRoot, repoSlug, fn) : fn();

  return await runSerialized(async () => {
    const candidateMap = new Map();

    try {
      const worktrees = await listWorktrees(repoPath, gitOpts);
      for (const wt of worktrees) {
        if (!wt?.path) continue;
        const canonWt = canonicalizePath(wt.path);
        if (canonWt === canonRepo || excludedSet.has(canonWt)) continue;
        if (path.basename(wt.path).startsWith(prefix)) {
          candidateMap.set(canonWt, wt.path);
        }
      }
    } catch {
      // Best-effort scan if git worktree list fails
    }

    const wtRoot = path.join(guildRoot, ".runtime", "wt");
    if (fs.existsSync(wtRoot)) {
      try {
        for (const entry of fs.readdirSync(wtRoot, { withFileTypes: true })) {
          if (!entry.name.startsWith(prefix)) continue;
          const fullPath = path.join(wtRoot, entry.name);
          const canonWt = canonicalizePath(fullPath);
          if (excludedSet.has(canonWt)) continue;
          candidateMap.set(canonWt, fullPath);
        }
      } catch {
        // Best-effort filesystem scan
      }
    }

    const removed = [];
    for (const wtPath of candidateMap.values()) {
      try {
        const res = await removeWorktree(repoPath, wtPath, gitOpts);
        if (res.removed) {
          removed.push(wtPath);
        }
      } catch {
        // Best-effort removal
      }
    }

    if (candidateMap.size > 0) {
      try {
        await pruneWorktrees(repoPath, gitOpts);
      } catch {
        // Best-effort prune
      }
    }

    return { removed };
  });
}

async function teardownQuestWorktree({
  guildRoot,
  mainRepoPath,
  state,
  effective,
  gitOpts,
  manualKeepWorktree = false,
  onWarning = null,
  dockerExec = null,
  skipContainerCleanup = false,
}) {
  if (!skipContainerCleanup) {
    await cleanupDockerContainers(state.questId, {
      ...(dockerExec ? { exec: dockerExec } : {}),
      includeStopped: true,
    }).catch(() => {});
  }

  const composeProject = state.worktree?.composeProject ?? null;
  const teardownOnCleanup = effective?.worktree?.dockerCompose?.teardownOnCleanup !== false;
  const shouldTeardownCompose = Boolean(composeProject) && teardownOnCleanup;

  if (shouldTeardownCompose) {
    await teardownDockerComposeProject({
      projectName: composeProject,
      cwd: state.worktree?.path || mainRepoPath || process.cwd(),
      ...(dockerExec ? { exec: dockerExec } : {}),
    }).catch(() => {});
    try {
      cleanupComposeRuntimeDir(guildRoot, state.questId);
    } catch {
      // Best-effort cleanup of compose runtime dir
    }
    if (state.worktree) {
      state.worktree.composeTornDownAt = new Date().toISOString();
    }
  }

  if (manualKeepWorktree) {
    if (shouldTeardownCompose || !composeProject) {
      await releaseWorktreeLease(guildRoot, state.repoSlug, state.questId);
    } else if (typeof onWarning === "function") {
      onWarning(
        `[guild:warn] Keeping worktree "${state.worktree?.path}" (cleanupOn="manual") with active Compose project "${composeProject}" (teardownOnCleanup=false); slot ${state.worktree?.slot ?? "?"} remains reserved to prevent port collisions.`,
        "stderr"
      );
    }
    return;
  }

  try {
    cleanupComposeRuntimeDir(guildRoot, state.questId);
  } catch {
    // Best-effort cleanup of compose runtime dir
  }

  if (state.worktree?.path) {
    if (mainRepoPath && fs.existsSync(mainRepoPath)) {
      await withRepoGitLock(guildRoot, state.repoSlug, async () => {
        await removeWorktree(mainRepoPath, state.worktree.path, gitOpts);
      });
    } else if (fs.existsSync(state.worktree.path)) {
      try {
        fs.rmSync(state.worktree.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Best-effort removal
      }
    }
  }

  await releaseWorktreeLease(guildRoot, state.repoSlug, state.questId);
  if (state.worktree) {
    state.worktree.removedAt = new Date().toISOString();
  }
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

function formatReworkCommitMessage(issueNumber, prNumber, reworkRound) {
  const round = Number.isInteger(reworkRound) && reworkRound > 0 ? reworkRound : 1;
  const prPart =
    Number.isInteger(Number(prNumber)) && Number(prNumber) > 0
      ? `PR #${Number(prNumber)}`
      : "PR";
  const full = `fix(issue-${issueNumber}): address ${prPart} review feedback (r${round})`;
  if (full.length <= 72) {
    return full;
  }
  const compact = `fix(issue-${issueNumber}): address ${prPart} feedback (r${round})`;
  return compact.length <= 72 ? compact : compact.slice(0, 72).trimEnd();
}

function readLatestJsonArtifactWithAttempt(questDir, prefix) {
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
  const file = files[0];
  const attempt = Number.parseInt(file.slice(prefix.length), 10) || 0;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(artifactsDir, file), "utf8"));
    return { data, attempt, file };
  } catch {
    return null;
  }
}

function readLatestJsonArtifact(questDir, prefix) {
  return readLatestJsonArtifactWithAttempt(questDir, prefix)?.data ?? null;
}

function readPrFeedbackArtifact(questDir) {
  const prFeedbackPath = path.join(questDir, "artifacts", "pr-feedback.md");
  if (!fs.existsSync(prFeedbackPath)) {
    return "";
  }
  try {
    return fs.readFileSync(prFeedbackPath, "utf8");
  } catch {
    return "";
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

function formatGauntletRetryFeedback(report) {
  if (
    !report ||
    report.verdict !== "FAIL" ||
    report.preflightOk === false ||
    report.failureKind === "timeout"
  ) {
    return "";
  }

  const parts = [];
  const failures = Array.isArray(report.failureSummary?.failures)
    ? report.failureSummary.failures
    : [];
  if (failures.length > 0) {
    const MAX_SUMMARY_FAILURES = 20;
    const listed = failures.slice(0, MAX_SUMMARY_FAILURES);
    const total =
      Number.isInteger(report.failureSummary?.totalFailures) &&
      report.failureSummary.totalFailures >= failures.length
        ? report.failureSummary.totalFailures
        : failures.length;
    const summaryLines = ["### Failing Tests Summary"];
    for (const f of listed) {
      const cmdTag = f.command ? `[${f.command}] ` : "";
      const loc = f.file
        ? Number.isInteger(f.line) && f.line > 0
          ? `${f.file}:${f.line}`
          : f.file
        : "";
      const name = String(f.name ?? "").replace(/\s+/g, " ").trim();
      const reason = f.reason ? String(f.reason).replace(/\s+/g, " ").trim() : "";
      let line = `- ${cmdTag}`;
      if (loc && name) {
        line += `${loc} — ${name}`;
      } else if (loc) {
        line += loc;
      } else {
        line += name || "failing test";
      }
      if (reason) {
        line += `: ${reason}`;
      }
      summaryLines.push(line);
    }
    if (total > listed.length) {
      summaryLines.push(`_(+${total - listed.length} more failing test(s))_`);
    }
    parts.push(summaryLines.join("\n"));
  }

  const excerpt = typeof report.excerpt === "string" ? report.excerpt.trim() : "";
  if (excerpt.length > 0) {
    parts.push(excerpt);
  }
  return parts.join("\n\n");
}

function reconstructFeedback(questDir, state, { prevState = null } = {}) {
  const effectivePrev = prevState ?? state?.state ?? null;
  const attempt = state.retryCounts?.artificerAttempts ?? 0;
  const reworkActive =
    Array.isArray(state.pr?.pendingReviewIds) && state.pr.pendingReviewIds.length > 0;
  const reworkStartAttempt = Number.isInteger(state.pr?.reworkStartAttempt)
    ? state.pr.reworkStartAttempt
    : 0;

  const paladinEntry = readLatestJsonArtifactWithAttempt(questDir, "review-report-");
  const gauntletEntry = readLatestJsonArtifactWithAttempt(questDir, "gauntlet-report-");
  const gauntletAttempt = Number.isInteger(gauntletEntry?.data?.attempt)
    ? gauntletEntry.data.attempt
    : (gauntletEntry?.attempt ?? 0);

  if (reworkActive) {
    if (
      attempt > 0 &&
      paladinEntry &&
      paladinEntry.attempt === attempt &&
      paladinEntry.attempt > reworkStartAttempt &&
      paladinEntry.data?.verdict === "REQUEST_CHANGES"
    ) {
      return { feedback: formatPaladinFeedback(paladinEntry.data), hasCodeFeedback: true };
    }
    if (
      gauntletEntry &&
      gauntletAttempt > reworkStartAttempt &&
      gauntletEntry.data?.verdict === "FAIL"
    ) {
      if (
        gauntletEntry.data.preflightOk === false ||
        gauntletEntry.data.failureKind === "timeout"
      ) {
        return { feedback: "", hasCodeFeedback: false };
      }
      const gauntletFeedback = formatGauntletRetryFeedback(gauntletEntry.data);
      if (gauntletFeedback) {
        return { feedback: gauntletFeedback, hasCodeFeedback: true };
      }
    }
    if (
      paladinEntry &&
      paladinEntry.attempt > reworkStartAttempt &&
      paladinEntry.data?.verdict === "REQUEST_CHANGES"
    ) {
      return { feedback: formatPaladinFeedback(paladinEntry.data), hasCodeFeedback: true };
    }
    const prFeedback = readPrFeedbackArtifact(questDir);
    if (prFeedback.trim().length > 0) {
      return { feedback: prFeedback, hasCodeFeedback: true };
    }
  } else if (attempt > 0) {
    if (
      paladinEntry &&
      paladinEntry.attempt === attempt &&
      paladinEntry.data?.verdict === "REQUEST_CHANGES"
    ) {
      return { feedback: formatPaladinFeedback(paladinEntry.data), hasCodeFeedback: true };
    }
    if (gauntletEntry && gauntletEntry.data?.verdict === "FAIL") {
      if (
        gauntletEntry.data.preflightOk === false ||
        gauntletEntry.data.failureKind === "timeout"
      ) {
        return { feedback: "", hasCodeFeedback: false };
      }
      const gauntletFeedback = formatGauntletRetryFeedback(gauntletEntry.data);
      if (gauntletFeedback) {
        return { feedback: gauntletFeedback, hasCodeFeedback: true };
      }
    }
    if (paladinEntry && paladinEntry.data?.verdict === "REQUEST_CHANGES") {
      return { feedback: formatPaladinFeedback(paladinEntry.data), hasCodeFeedback: true };
    }
  }

  if (effectivePrev === "PAUSED_QUOTA") {
    return { feedback: "", hasCodeFeedback: false };
  }

  if (state.escalation?.summary) {
    const failed = state.escalation.failedState;
    if (failed === "GAUNTLET" || failed === "PALADIN") {
      return { feedback: state.escalation.summary, hasCodeFeedback: true };
    }
    if (state.artificer?.activeAttempt) {
      return { feedback: "", hasCodeFeedback: false };
    }
    return { feedback: state.escalation.summary, hasCodeFeedback: false };
  }

  return { feedback: "", hasCodeFeedback: false };
}

function ensurePublishingState(state) {
  const existing =
    state.publishing && typeof state.publishing === "object" ? state.publishing : {};
  state.publishing = {
    handoffHooksApplied: Boolean(existing.handoffHooksApplied),
    handoffHooksSha: existing.handoffHooksSha ?? null,
    squashBaseSha: existing.squashBaseSha ?? null,
    expectedRemoteSha: existing.expectedRemoteSha ?? null,
    squashedSha: existing.squashedSha ?? null,
    pushedSha: existing.pushedSha ?? null,
    prNumber: existing.prNumber ?? null,
    prUrl: existing.prUrl ?? null,
  };
  return state.publishing;
}

function ensurePrState(state) {
  const existing = state.pr && typeof state.pr === "object" ? state.pr : {};
  state.pr = {
    number: existing.number ?? null,
    url: existing.url ?? null,
    state: existing.state ?? null,
    headSha: existing.headSha ?? null,
    reviewDecision: existing.reviewDecision ?? null,
    reworkRound:
      Number.isInteger(existing.reworkRound) && existing.reworkRound >= 0
        ? existing.reworkRound
        : 0,
    reworkStartAttempt: Number.isInteger(existing.reworkStartAttempt)
      ? existing.reworkStartAttempt
      : null,
    processedReviewIds: Array.isArray(existing.processedReviewIds)
      ? [...new Set(existing.processedReviewIds.map(String).filter(Boolean))]
      : [],
    pendingReviewIds: Array.isArray(existing.pendingReviewIds)
      ? [...new Set(existing.pendingReviewIds.map(String).filter(Boolean))]
      : [],
    lastFeedbackSha256: existing.lastFeedbackSha256 ?? null,
    lastSyncedAt: existing.lastSyncedAt ?? null,
  };
  return state.pr;
}

async function adoptUnpersistedHandoffCommitIfPresent({
  repoPath,
  questDir,
  state,
  gitOpts,
  persistState,
  recordEvent,
}) {
  if (state.publishing.handoffHooksApplied) {
    return null;
  }
  const adoptedHookSha = await detectUnpersistedHandoffCommit(
    repoPath,
    state.lastCheckpointSha,
    gitOpts
  );
  if (!adoptedHookSha) {
    return null;
  }

  const prevSha = state.lastCheckpointSha;
  const patchRelPath = "artifacts/handoff-hooks.patch";
  const patchAbsPath = path.join(questDir, patchRelPath);
  await writeRangePatch(repoPath, prevSha, adoptedHookSha, patchAbsPath, gitOpts);
  const filesChanged = await listChangedFiles(repoPath, prevSha, adoptedHookSha, gitOpts);
  const patchSha256 = computeSha256(patchAbsPath);

  state.lastCheckpointSha = adoptedHookSha;
  state.publishing.handoffHooksApplied = true;
  state.publishing.handoffHooksSha = adoptedHookSha;
  await persistState(state);
  await recordEvent({
    questId: state.questId,
    eventType: "handoff_hooks_applied",
    fromState: "PR_PUBLISHING",
    toState: "PR_PUBLISHING",
    actor: "guild",
    adapter: null,
    status: "ok",
    filesChanged,
    gitShaBefore: prevSha,
    gitShaAfter: adoptedHookSha,
    summary: `Adopted unpersisted handoff hooks commit ${adoptedHookSha.slice(0, 7)}`,
    artifactRefs: [
      {
        name: "handoff_hooks_patch",
        path: patchRelPath,
        sha256: patchSha256,
      },
    ],
  });
  return adoptedHookSha;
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
      const exitVal = cmd.timedOut ? "timeout" : cmd.exitCode;
      lines.push(`- \`${cmd.name}\` (${reqLabel}): **${statusLabel}** (exit ${exitVal}, ${cmd.durationMs}ms)`);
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

  if (state?.tokenUsage?.totals?.totalTokens > 0) {
    const summary = summarizeTokenUsage(state.tokenUsage);
    const fmtInt = (n) => formatGold(n, { suffix: "" });
    lines.push(
      "",
      "## Gold & Token Usage",
      "",
      "| Persona | Calls | Input | Output | Thinking | Cache Read | Gold | Share |",
      "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |"
    );
    for (const p of summary.personas) {
      lines.push(
        `| ${formatPersonaDisplayName(p.persona)} | ${p.calls} | ${fmtInt(p.inputTokens)} | ${fmtInt(p.outputTokens)} | ${fmtInt(p.thinkingTokens)} | ${fmtInt(p.cacheReadTokens)} | ${formatGold(p.totalTokens, { estimated: p.estimated })} | ${p.sharePct.toFixed(1)}% |`
      );
    }
    const totals = summary.totals;
    lines.push(
      `| **Total** | **${totals.calls}** | **${fmtInt(totals.inputTokens)}** | **${fmtInt(totals.outputTokens)}** | **${fmtInt(totals.thinkingTokens)}** | **${fmtInt(totals.cacheReadTokens)}** | **${formatGold(totals.totalTokens, { estimated: summary.estimated })}** | **100.0%** |`
    );
    if (summary.bottleneckTask) {
      const bt = summary.bottleneckTask;
      const btPersona = summary.personas.find((p) => p.persona === bt.persona);
      const btTask = btPersona?.tasks?.find((t) => t.task === bt.task);
      const btEstimated = btTask ? Boolean(btTask.estimated) : summary.estimated;
      lines.push(
        "",
        `- **Top Bottleneck Task:** \`${bt.task}\` (${formatPersonaDisplayName(bt.persona)} — ${formatGold(bt.totalTokens, { estimated: btEstimated })}, ${bt.sharePct.toFixed(1)}%)`
      );
    }
  }

  lines.push("");
  return redact(lines.join("\n"), secretValues);
}

/**
 * Wraps `adapter.run` with control-plane `exec`, allowlisted env isolation,
 * secret redaction, and bounded `rate_limited` exponential backoff with jitter
 * (up to 3 retries, <= 60000ms total).
 * @param {{
 *   guildRoot: string,
 *   questDir?: string | null,
 *   state?: import("../core/types.mjs").QuestState | null,
 *   manifest?: Record<string, any> | null,
 *   localConfig?: Record<string, any> | null,
 *   adapterName?: string | null,
 *   model?: string | null,
 *   effort?: string | null,
 *   cliModel?: string | null,
 *   cliEffort?: string | null,
 *   workerModel?: string | null,
 *   workerEffort?: string | null,
 *   secretValues?: string[],
 *   verbose?: boolean,
 *   sleepFn?: (ms: number, signal?: AbortSignal | null) => Promise<void>,
 *   onVerboseLine?: ((line: string, stream: string) => void) | null,
 *   onProgress?: ((ev: Record<string, any>) => void) | null,
 *   onUsageRecorded?: ((entry: Record<string, any>) => Promise<void> | void) | null,
 *   onRateLimitUsageEvent?: ((entry: Record<string, any>) => Promise<void> | void) | null,
 *   signalContext?: Record<string, any> | null,
 * }} params
 * @returns {(request?: Record<string, any>) => Promise<Record<string, any>>}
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
  cliModel = undefined,
  cliEffort = undefined,
  workerModel = undefined,
  workerEffort = undefined,
  sandboxConfig = null,
  spawnFn = undefined,
  removeContainerFn = undefined,
  secretValues = [],
  verbose = false,
  sleepFn = defaultSleep,
  onVerboseLine = null,
  onProgress = null,
  onUsageRecorded = null,
  onRateLimitUsageEvent = null,
  signalContext = null,
}) {
  const resolvedAdapter = adapterName ?? state?.adapter ?? localConfig?.defaultAdapter ?? "agy";
  const effectiveCliModel =
    cliModel !== undefined
      ? cliModel
      : model !== undefined
        ? (model !== localConfig?.model ? model : null)
        : undefined;
  const effectiveCliEffort =
    cliEffort !== undefined
      ? cliEffort
      : effort !== undefined
        ? (effort !== localConfig?.effort ? effort : null)
        : undefined;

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
    const signal = request.signal ?? null;
    if (signal?.aborted) {
      return {
        status: "aborted",
        exitCode: null,
        durationMs: 0,
        resultText: "",
        error: "Invocation aborted by control plane",
      };
    }

    const role = request.role || "agent";
    const profile = request.modelProfile ?? "default";
    const persona = normalizePersona(role);
    const timeoutSec = manifest?.timeoutsSec?.[role];
    const timeoutMs = request.timeoutMs ?? (timeoutSec ? timeoutSec * 1000 : 240_000);
    const roleResolved = resolveRoleModelEffort({
      role,
      profile,
      state,
      localConfig,
      cliModel: effectiveCliModel,
      cliEffort: effectiveCliEffort,
      workerModel,
      workerEffort,
      activeAdapter: resolvedAdapter,
    });

    const wantsSandbox =
      sandboxConfig?.enabled === true && request.permissionMode === "workspace_write";
    let exec;
    let adapterRequest = request;

    if (wantsSandbox) {
      if (adapter.supportsContainerSandbox === false) {
        exec = createAdapterExec({
          cwd: request.cwd ?? questDir,
          env,
          secretValues: mergedSecrets,
          logDir: questDir ? path.join(questDir, "logs") : null,
          logPrefix: request.logPrefix || role,
          onVerboseLine: verboseCb,
          activePids: signalContext?.activePids ?? null,
          signal,
        });
      } else if (adapter.supportsContainerSandbox !== true) {
        throw createCodeError(
          `Adapter "${resolvedAdapter}" does not support containerized Artificer sandboxing.`,
          "SANDBOX_UNSUPPORTED_ADAPTER"
        );
      } else {
        assertSandboxImageConfigured(sandboxConfig);
        const normPromptDir = (sandboxConfig.containerPromptDir || "/guild-prompt").replace(
          /\/+$/,
          ""
        );
        const promptMounts = [];
        let containerPromptFile = request.promptFile;
        if (typeof request.promptFile === "string" && request.promptFile.length > 0) {
          containerPromptFile = `${normPromptDir}/${path.basename(request.promptFile)}`;
          promptMounts.push({
            hostPath: request.promptFile,
            containerPath: containerPromptFile,
          });
        }
        if (Array.isArray(request.readOnlyRefFiles)) {
          for (const ref of request.readOnlyRefFiles) {
            if (!ref) continue;
            const hostPath = typeof ref === "string" ? ref : ref.hostPath;
            if (typeof hostPath !== "string" || hostPath.length === 0) continue;
            const containerPath =
              typeof ref === "object" &&
              typeof ref.containerPath === "string" &&
              ref.containerPath.startsWith("/")
                ? ref.containerPath
                : `${normPromptDir}/${path.basename(hostPath)}`;
            promptMounts.push({ hostPath, containerPath });
          }
        }
        let containerSchemaPath = request.outputSchemaPath;
        if (typeof request.outputSchemaPath === "string" && request.outputSchemaPath.length > 0) {
          containerSchemaPath = `${normPromptDir}/${path.basename(request.outputSchemaPath)}`;
          promptMounts.push({
            hostPath: request.outputSchemaPath,
            containerPath: containerSchemaPath,
          });
        }

        exec = createContainerizedAdapterExec({
          questId: state?.questId || "quest",
          step: request.step || role,
          workspacePath: request.cwd ?? questDir,
          runtimeDirs,
          promptMounts,
          sandboxConfig,
          baseEnv: process.env,
          requiredEnvVars: adapter.requiredEnvVars(),
          secretEnvNames: localConfig?.secretEnvVars ?? [],
          extraSecretValues: mergedSecrets,
          logDir: questDir ? path.join(questDir, "logs") : null,
          logPrefix: request.logPrefix || role,
          onVerboseLine: verboseCb,
          activePids: signalContext?.activePids ?? null,
          activeContainers: signalContext?.activeContainers ?? null,
          signal,
          ...(spawnFn ? { spawnFn } : {}),
          ...(removeContainerFn ? { removeContainerFn } : {}),
        });

        adapterRequest = {
          ...request,
          promptFile: containerPromptFile,
          ...(containerSchemaPath !== undefined ? { outputSchemaPath: containerSchemaPath } : {}),
          cwd: sandboxConfig.containerRepoPath || "/workspace",
          sandboxed: true,
          disableInnerSandbox: Boolean(sandboxConfig.disableAdapterInnerSandbox),
          containerBinaryPath:
            localConfig?.adapters?.[resolvedAdapter]?.containerBinaryPath ?? null,
        };
      }
    } else {
      exec = createAdapterExec({
        cwd: request.cwd ?? questDir,
        env,
        secretValues: mergedSecrets,
        logDir: questDir ? path.join(questDir, "logs") : null,
        logPrefix: request.logPrefix || role,
        onVerboseLine: verboseCb,
        activePids: signalContext?.activePids ?? null,
        signal,
      });
    }

    let remainingBudgetMs = RATE_LIMIT_MAX_TOTAL_MS;

    for (let retryIdx = 0; retryIdx <= RATE_LIMIT_MAX_RETRIES; retryIdx += 1) {
      if (signal?.aborted) {
        return {
          status: "aborted",
          exitCode: null,
          durationMs: 0,
          resultText: "",
          error: "Invocation aborted by control plane",
        };
      }

      const effectiveModel = request.model ?? roleResolved.model ?? null;
      const effectiveEffort = request.effort ?? roleResolved.effort ?? null;

      const result = await adapter.run({
        ...adapterRequest,
        model: effectiveModel ?? undefined,
        effort: effectiveEffort ?? undefined,
        timeoutMs,
        exec,
        signal,
      });

      const normalizedUsage = normalizeUsage(result?.usage);
      const makeUsageEntry = (effectiveStatus) => ({
        ts: new Date().toISOString(),
        persona,
        task: request.step || role,
        stage: request.stage ?? state?.state ?? null,
        revision: request.revision ?? null,
        attempt: request.attempt ?? null,
        adapter: resolvedAdapter,
        model: effectiveModel,
        effort: effectiveEffort,
        status: effectiveStatus,
        durationMs: result?.durationMs ?? 0,
        usage: normalizedUsage,
      });

      if (result.status !== "rate_limited") {
        if (
          typeof onUsageRecorded === "function" &&
          (result.status !== "aborted" ||
            (normalizedUsage && normalizedUsage.totalTokens > 0))
        ) {
          await onUsageRecorded(makeUsageEntry(result.status));
        }
        return {
          ...result,
          resolvedModel: effectiveModel,
          resolvedEffort: effectiveEffort,
          ...(normalizedUsage ? { usage: normalizedUsage } : { usage: undefined }),
        };
      }

      if (retryIdx >= RATE_LIMIT_MAX_RETRIES) {
        const exhaustedResult = {
          ...result,
          status: "quota_exhausted",
          rateLimitExhausted: true,
          resolvedModel: effectiveModel,
          resolvedEffort: effectiveEffort,
          ...(normalizedUsage ? { usage: normalizedUsage } : { usage: undefined }),
        };
        if (
          typeof onUsageRecorded === "function" &&
          normalizedUsage &&
          normalizedUsage.totalTokens > 0
        ) {
          await onUsageRecorded(makeUsageEntry("quota_exhausted"));
        }
        return exhaustedResult;
      }

      const hasRateLimitTokens = Boolean(
        normalizedUsage && normalizedUsage.totalTokens > 0
      );
      if (hasRateLimitTokens) {
        const rateLimitEntry = makeUsageEntry("rate_limited");
        if (typeof onUsageRecorded === "function") {
          await onUsageRecorded(rateLimitEntry);
        }
        if (typeof onRateLimitUsageEvent === "function") {
          await onRateLimitUsageEvent(rateLimitEntry);
        }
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
          ...(hasRateLimitTokens ? { usage: normalizedUsage } : {}),
        },
        mergedSecrets
      );
      await sleepFn(delayMs, signal);
      if (signal?.aborted) {
        return {
          status: "aborted",
          exitCode: null,
          durationMs: 0,
          resultText: "",
          error: "Invocation aborted by control plane",
        };
      }
      safeNotify(
        onProgress,
        {
          type: "step_retry",
          retryKind: "rate_limit",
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
  mainRepoPath = null,
  composeContext = null,
  secretValues,
  persistState,
  recordEvent,
  invokeAdapter,
  gitOpts,
  ghOpts,
  gh,
  commentsEnabled = true,
  initialFeedback = "",
  initialHasCodeFeedback = false,
  verbose = false,
  onVerboseLine = null,
  onProgress = null,
  onWarning = null,
  signalContext = null,
}) {
  const ghRepoPath = mainRepoPath || repoPath;
  let feedback = initialFeedback;
  let hasCodeFeedback = Boolean(initialHasCodeFeedback);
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
        await persistState(state);
        await recordEvent({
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
        effective,
        localConfig,
        repoPath,
        mainRepoPath: ghRepoPath,
        gitGlobalArgs: effective.gitGlobalArgs,
        feedback,
        hasCodeFeedback,
        invokeAdapter,
        secretValues,
        persistState,
        recordEvent,
        onProgress,
        onWarning: warningCb,
        signalContext,
      });

      if (artRes.ok) {
        if (artRes.checkpointSha) {
          state.lastCheckpointSha = artRes.checkpointSha;
        }
        state.state = "GAUNTLET";
        await persistState(state);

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
          waveSummary: artRes.waveSummary,
          usage: artRes.usage,
          taskBreakdown: artRes.taskBreakdown,
        });
        await postPersonaComment({
          questDir,
          state,
          repoPath: ghRepoPath,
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
        hasCodeFeedback = false;
        continue;
      }

      if (artRes.zeroDiff) {
        if (hasRetryBudget(state, manifest, "artificerAttempts")) {
          const isReworkZeroDiff =
            Array.isArray(state.pr?.pendingReviewIds) && state.pr.pendingReviewIds.length > 0;
          if (isReworkZeroDiff) {
            const prFeedbackBody =
              readPrFeedbackArtifact(questDir).trim() ||
              (typeof feedback === "string" ? feedback.trim() : "");
            feedback = prFeedbackBody
              ? `Previous Artificer attempt produced zero working-tree changes. Apply the required edits in the target repository to address the PR review feedback below.\n\n${prFeedbackBody}`
              : artRes.reason ||
                "Previous Artificer attempt produced zero working-tree changes. Apply the required edits in the target repository.";
            hasCodeFeedback = true;
          } else {
            feedback =
              artRes.reason ||
              "Previous Artificer attempt produced zero working-tree changes. Apply the required edits in the target repository.";
            hasCodeFeedback = false;
          }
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
        await persistState(state);
        await recordEvent({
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
      await persistState(state);
      await recordEvent({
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
        composeContext,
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
        await persistState(state);
        await recordEvent({
          questId: state.questId,
          eventType: "gauntlet_failed",
          fromState: "GAUNTLET",
          toState: "BLOCKED_DM",
          actor: "guild",
          adapter: null,
          attempt,
          status: "fail",
          failureKind: "preflight",
          durationMs,
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: reason,
          artifactRefs,
        });
        await recordEvent({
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
          repoPath: ghRepoPath,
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
        await persistState(state);
        await recordEvent({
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
          repoPath: ghRepoPath,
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

      if (report.failureKind === "timeout") {
        const timedOutCmds = (report.commands ?? [])
          .filter((c) => c.required && c.timedOut)
          .map((c) => c.name);
        const timeoutSec = manifest.timeoutsSec?.gauntlet ?? 300;
        const reason = `Gauntlet timed out on required command(s): ${timedOutCmds.join(", ") || "unknown"} (timeoutsSec.gauntlet=${timeoutSec}s). Raise timeoutsSec.gauntlet in repos/${state.repoSlug}.json or inspect slow/hanging tests, then run \`guild quest resume ${state.questId}\`.`;
        state.interruptedState = "GAUNTLET";
        state.state = "BLOCKED_DM";
        state.escalation = {
          reason,
          failedState: "GAUNTLET",
          summary: report.excerpt || reason,
          archiveDir: null,
          occurredAt: new Date().toISOString(),
        };
        await persistState(state);
        await recordEvent({
          questId: state.questId,
          eventType: "gauntlet_failed",
          fromState: "GAUNTLET",
          toState: "BLOCKED_DM",
          actor: "guild",
          adapter: null,
          attempt,
          status: "fail",
          failureKind: "timeout",
          durationMs,
          gitShaBefore: state.lastCheckpointSha,
          gitShaAfter: state.lastCheckpointSha,
          summary: reason,
          artifactRefs,
        });
        await recordEvent({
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
        const timeoutKey = `gauntlet-attempt-${attempt}-timeout`;
        await postPersonaComment({
          questDir,
          state,
          repoPath: ghRepoPath,
          gh,
          ghOpts,
          commentKey: timeoutKey,
          role: "gauntlet",
          body: formatGauntletComment({
            questId: state.questId,
            commentKey: timeoutKey,
            attempt,
            report,
            outcome: "blocked_timeout",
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

      state.retryCounts.gauntlet = (state.retryCounts.gauntlet ?? 0) + 1;
      const canRetry =
        hasRetryBudget(state, manifest, "gauntlet") &&
        hasRetryBudget(state, manifest, "artificerAttempts");

      if (canRetry) {
        state.state = "IMPLEMENTING";
        await persistState(state);
        await recordEvent({
          questId: state.questId,
          eventType: "gauntlet_failed",
          fromState: "GAUNTLET",
          toState: "IMPLEMENTING",
          actor: "guild",
          adapter: null,
          attempt,
          status: "fail",
          failureKind: "command_failure",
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
          repoPath: ghRepoPath,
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
        feedback = formatGauntletRetryFeedback(report) || "Gauntlet verification failed.";
        hasCodeFeedback = true;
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
      await persistState(state);
      await recordEvent({
        questId: state.questId,
        eventType: "gauntlet_failed",
        fromState: "GAUNTLET",
        toState: "BLOCKED_DM",
        actor: "guild",
        adapter: null,
        attempt,
        status: "fail",
        failureKind: "command_failure",
        durationMs,
        gitShaBefore: state.lastCheckpointSha,
        gitShaAfter: state.lastCheckpointSha,
        summary: report.excerpt || reason,
        artifactRefs,
      });
      await recordEvent({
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
        repoPath: ghRepoPath,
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
        await persistState(state);
        await recordEvent({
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
        await persistState(state);
        const palApproveKey = `paladin-attempt-${attempt}`;
        await postPersonaComment({
          questDir,
          state,
          repoPath: ghRepoPath,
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
            usage: palRes.usage,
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
        await persistState(state);
        const palRetryKey = `paladin-attempt-${attempt}`;
        await postPersonaComment({
          questDir,
          state,
          repoPath: ghRepoPath,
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
            usage: palRes.usage,
          }),
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });
        feedback = formatPaladinFeedback(palRes.report);
        hasCodeFeedback = true;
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
      await persistState(state);
      await recordEvent({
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
        repoPath: ghRepoPath,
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
          usage: palRes.usage,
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
      ensurePublishingState(state);
      ensurePrState(state);
      if (!state.publishing.prNumber && state.pr.number) {
        state.publishing.prNumber = state.pr.number;
      }
      if (!state.publishing.prUrl && state.pr.url) {
        state.publishing.prUrl = state.pr.url;
      }
      const isPrRework = Boolean(
        (state.publishing.prNumber || state.pr?.number) && state.publishing.squashBaseSha
      );
      const squashParentSha = state.publishing.squashBaseSha || state.baseSha;
      const currentBranch = await getCurrentBranch(repoPath, gitOpts);
      if (currentBranch !== state.branchName) {
        throw createCodeError(
          `Expected branch "${state.branchName}" for PR publishing, found "${currentBranch}".`,
          "BRANCH_MISMATCH"
        );
      }

      let headSha = await getHeadSha(repoPath, gitOpts);
      if (state.publishing.squashedSha) {
        if (headSha !== state.publishing.squashedSha) {
          throw createCodeError(
            `PR publishing expected HEAD ${state.publishing.squashedSha}, found ${headSha}.`,
            "HEAD_MISMATCH"
          );
        }
      } else if (headSha !== state.lastCheckpointSha) {
        if (!isPrRework) {
          const adoptedHookSha = await adoptUnpersistedHandoffCommitIfPresent({
            repoPath,
            questDir,
            state,
            gitOpts,
            persistState,
            recordEvent,
          });
          if (adoptedHookSha) {
            headSha = adoptedHookSha;
          }
        }

        if (headSha !== state.lastCheckpointSha) {
          const adopted = await detectUnpersistedSquash(
            repoPath,
            squashParentSha,
            state.lastCheckpointSha,
            gitOpts
          );
          if (adopted) {
            state.publishing.squashedSha = adopted;
            await persistState(state);
            await recordEvent({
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
      }

      if (
        !isPrRework &&
        !state.publishing.squashedSha &&
        !state.publishing.handoffHooksApplied &&
        Array.isArray(manifest.handoffHooks) &&
        manifest.handoffHooks.length > 0
      ) {
        const hooksStart = Date.now();
        safeNotify(
          onProgress,
          {
            type: "step_started",
            persona: "guild",
            stage: "PR_PUBLISHING",
            step: "handoff_hooks",
            label: "Applying declarative handoff hooks",
            detail: `${manifest.handoffHooks.length} hook(s)`,
          },
          secretValues
        );

        const preHookSha = state.lastCheckpointSha;
        let preIgnoredSet = new Set();
        let preIgnoredSnapshotted = false;
        let hooksWritten = false;

        try {
          preIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);
          preIgnoredSnapshotted = true;
          await assertCleanWorkingTree(repoPath, gitOpts);

          const gauntletReport =
            lastGauntletReport ?? readLatestJsonArtifact(questDir, "gauntlet-report-");
          const changedFiles = await listChangedFiles(
            repoPath,
            state.baseSha,
            preHookSha,
            gitOpts
          );
          const modifiedTests = await listModifiedPreexistingTests(
            repoPath,
            state.baseSha,
            preHookSha,
            manifest.testFilePatterns,
            gitOpts
          );
          const context = buildHandoffTemplateContext({
            questDir,
            state,
            gauntletReport,
            changedFiles,
            modifiedTests,
          });

          const hookResult = executeHandoffHooks({
            repoPath,
            hooks: manifest.handoffHooks,
            context,
            secretValues,
          });
          hooksWritten =
            Array.isArray(hookResult.changedPaths) && hookResult.changedPaths.length > 0;

          const hookAudit = await auditWriteChanges(
            repoPath,
            state.baseSha,
            preHookSha,
            getEffectiveProtectedPaths(manifest),
            manifest.testFilePatterns,
            preIgnoredSet,
            {
              ...gitOpts,
              ownedPaths: hookResult.targetPaths,
              allowedProtectedPaths: hookResult.targetPaths,
              allowZeroDiff: true,
            }
          );

          const keyFn = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
          const auditedSet = new Set((hookAudit.filesChanged ?? []).map(keyFn));
          const ignoredTargets = hookResult.changedPaths.filter(
            (p) => !auditedSet.has(keyFn(p))
          );
          if (
            hookResult.changedPaths.length > 0 &&
            (hookAudit.zeroDiff || ignoredTargets.length > 0)
          ) {
            const targetList =
              ignoredTargets.length > 0
                ? ignoredTargets.join(", ")
                : hookResult.changedPaths.join(", ");
            throw createCodeError(
              `Handoff hook target path(s) matched .gitignore and would not be committed: ${targetList}`,
              "HANDOFF_TARGET_IGNORED",
              { files: ignoredTargets.length > 0 ? ignoredTargets : hookResult.changedPaths }
            );
          }

          if (hookResult.changedPaths.length === 0 && hookAudit.zeroDiff) {
            state.publishing.handoffHooksApplied = true;
            state.publishing.handoffHooksSha = preHookSha;
            await persistState(state);
            await recordEvent({
              questId: state.questId,
              eventType: "handoff_hooks_applied",
              fromState: "PR_PUBLISHING",
              toState: "PR_PUBLISHING",
              actor: "guild",
              adapter: null,
              status: "noop",
              durationMs: Date.now() - hooksStart,
              filesChanged: [],
              gitShaBefore: preHookSha,
              gitShaAfter: preHookSha,
              summary: "Handoff hooks produced no file changes",
              artifactRefs: [],
            });
          } else {
            const patchRelPath = "artifacts/handoff-hooks.patch";
            const patchAbsPath = path.join(questDir, patchRelPath);
            const { sha: hookSha } = await createHandoffHookCommit(
              repoPath,
              patchAbsPath,
              gitOpts
            );
            const patchSha256 = computeSha256(patchAbsPath);
            state.lastCheckpointSha = hookSha;
            state.publishing.handoffHooksApplied = true;
            state.publishing.handoffHooksSha = hookSha;
            headSha = hookSha;
            await persistState(state);
            await recordEvent({
              questId: state.questId,
              eventType: "handoff_hooks_applied",
              fromState: "PR_PUBLISHING",
              toState: "PR_PUBLISHING",
              actor: "guild",
              adapter: null,
              status: "ok",
              durationMs: Date.now() - hooksStart,
              filesChanged: hookAudit.filesChanged,
              gitShaBefore: preHookSha,
              gitShaAfter: hookSha,
              summary: `Applied ${hookResult.results.length} handoff hook(s) (${hookAudit.filesChanged.join(", ")})`,
              artifactRefs: [
                {
                  name: "handoff_hooks_patch",
                  path: patchRelPath,
                  sha256: patchSha256,
                },
              ],
            });
          }

          safeNotify(
            onProgress,
            {
              type: "step_completed",
              persona: "guild",
              stage: "PR_PUBLISHING",
              step: "handoff_hooks",
              label:
                hookResult.changedPaths.length === 0 && hookAudit.zeroDiff
                  ? "Handoff hooks produced no changes"
                  : `Applied handoff hooks (${state.publishing.handoffHooksSha.slice(0, 7)})`,
              durationMs: Date.now() - hooksStart,
            },
            secretValues
          );
        } catch (err) {
          let needsRollback = hooksWritten || err?.code === "HANDOFF_TARGET_IGNORED";
          if (!needsRollback) {
            try {
              await assertCleanWorkingTree(repoPath, gitOpts);
            } catch (cleanErr) {
              if (cleanErr?.code === "DIRTY_WORKING_TREE") {
                needsRollback = true;
              }
            }
          }
          if (!needsRollback && preIgnoredSnapshotted) {
            try {
              const postIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);
              const keyFn = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
              const preIgnoredNorm = new Set([...preIgnoredSet].map(keyFn));
              for (const p of postIgnoredSet) {
                if (!preIgnoredNorm.has(keyFn(p))) {
                  needsRollback = true;
                  break;
                }
              }
            } catch {
              // Best-effort ignored-file check
            }
          }
          if (!needsRollback) {
            try {
              const currentHead = await getHeadSha(repoPath, gitOpts);
              if (currentHead !== preHookSha) {
                needsRollback = true;
              }
            } catch {
              // Best-effort HEAD check
            }
          }

          let rolledBack = false;
          const candidateArchiveDir = path.join(
            questDir,
            "artifacts",
            `aborted-PR_PUBLISHING-hooks-${Date.now()}`
          );
          if (needsRollback) {
            await archiveAndRollback(
              repoPath,
              preHookSha,
              candidateArchiveDir,
              preIgnoredSet,
              gitOpts
            );
            rolledBack = true;
          }

          const rawReason = err?.message || "Failed to apply declarative handoff hooks";
          const reason = redact(
            err?.code && !rawReason.includes(err.code) ? `[${err.code}] ${rawReason}` : rawReason,
            secretValues
          );
          safeNotify(
            onProgress,
            {
              type: "step_failed",
              persona: "guild",
              stage: "PR_PUBLISHING",
              step: "handoff_hooks",
              label: "Apply handoff hooks",
              summary: reason,
              durationMs: Date.now() - hooksStart,
            },
            secretValues
          );
          state.interruptedState = "PR_PUBLISHING";
          state.state = "BLOCKED_DM";
          state.escalation = {
            reason,
            failedState: "PR_PUBLISHING",
            summary: reason,
            archiveDir: rolledBack ? candidateArchiveDir : null,
            occurredAt: new Date().toISOString(),
          };
          await persistState(state);
          await recordEvent({
            questId: state.questId,
            eventType: "quest_blocked",
            fromState: "PR_PUBLISHING",
            toState: "BLOCKED_DM",
            actor: "guild",
            adapter: null,
            status: "fail",
            gitShaBefore: preHookSha,
            gitShaAfter: preHookSha,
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
          return {
            ok: false,
            questId: state.questId,
            questDir,
            state,
            pauseOrBlock: "BLOCKED_DM",
            reason,
          };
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
        const commitMsg = isPrRework
          ? formatReworkCommitMessage(
              state.issueSnapshot.number,
              state.publishing.prNumber || state.pr.number,
              state.pr.reworkRound || 1
            )
          : formatCommitMessage(state.issueSnapshot.number, state.issueSnapshot.title);
        const { squashedSha } = await createSquashedCommit(
          repoPath,
          squashParentSha,
          state.lastCheckpointSha,
          commitMsg,
          gitOpts
        );
        state.publishing.squashedSha = squashedSha;
        await persistState(state);
        await recordEvent({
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
            {
              ...gitOpts,
              ...(state.publishing.expectedRemoteSha
                ? { expectedRemoteSha: state.publishing.expectedRemoteSha }
                : {}),
            }
          );
          state.publishing.pushedSha = state.publishing.squashedSha;
          await persistState(state);
          await recordEvent({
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
          await persistState(state);
          await recordEvent({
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
          let pr = await gh.findOpenPullRequest(ghRepoPath, state.branchName, ghOpts);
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
                repoPath: ghRepoPath,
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
          await persistState(state);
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
          await persistState(state);
          await recordEvent({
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

      if (isPrRework && commentsEnabled) {
        const reworkRound = state.pr.reworkRound || 1;
        const reworkCommentKey = `pr-rework-round-${reworkRound}`;
        const gauntletReport =
          lastGauntletReport ?? readLatestJsonArtifact(questDir, "gauntlet-report-");
        const reworkFilesChanged = await listChangedFiles(
          repoPath,
          squashParentSha,
          state.publishing.pushedSha || state.publishing.squashedSha,
          gitOpts
        );
        const reworkBody = formatPrReworkComment({
          questId: state.questId,
          commentKey: reworkCommentKey,
          reworkRound,
          prNumber: state.publishing.prNumber || state.pr.number,
          pushedSha: state.publishing.pushedSha || state.publishing.squashedSha,
          gauntletReport,
          filesChanged: reworkFilesChanged,
        });
        await postPullRequestComment({
          questDir,
          state,
          repoPath: ghRepoPath,
          gh,
          ghOpts,
          commentKey: reworkCommentKey,
          role: "guild",
          body: reworkBody,
          secretValues,
          persistState,
          enabled: commentsEnabled,
          onWarning: warningCb,
        });
      }

      const mergedProcessedIds = [
        ...new Set(
          [
            ...(Array.isArray(state.pr.processedReviewIds) ? state.pr.processedReviewIds : []),
            ...(Array.isArray(state.pr.pendingReviewIds) ? state.pr.pendingReviewIds : []),
          ]
            .map(String)
            .filter(Boolean)
        ),
      ];
      const finalPrNumber = state.publishing.prNumber ?? state.pr.number;
      const finalPrUrl = state.publishing.prUrl ?? state.pr.url;
      const finalHeadSha =
        state.publishing.pushedSha ?? state.publishing.squashedSha ?? state.pr.headSha;
      const finalReworkRound = state.pr.reworkRound ?? 0;

      state.pr = {
        ...state.pr,
        number: finalPrNumber,
        url: finalPrUrl,
        state: "OPEN",
        headSha: finalHeadSha,
        reviewDecision: isPrRework ? null : state.pr.reviewDecision,
        reworkRound: finalReworkRound,
        reworkStartAttempt: null,
        processedReviewIds: mergedProcessedIds,
        pendingReviewIds: [],
        lastSyncedAt: new Date().toISOString(),
      };
      state.publishing.squashBaseSha = null;
      state.publishing.expectedRemoteSha = null;
      if (state.checkoutMode === "worktree") {
        if (effective?.worktree?.cleanupOn === "pr_opened") {
          await teardownQuestWorktree({
            guildRoot,
            mainRepoPath: ghRepoPath,
            state,
            effective,
            gitOpts,
            manualKeepWorktree: false,
            onWarning: warningCb,
          });
        }
      } else {
        releaseCheckoutLease(guildRoot, state.repoSlug, state.questId);
      }
      state.state = "AWAITING_PR_APPROVAL";
      state.interruptedState = null;
      await persistState(state);
      await recordEvent({
        questId: state.questId,
        eventType: isPrRework ? "pr_updated" : "pr_opened",
        fromState: "PR_PUBLISHING",
        toState: "AWAITING_PR_APPROVAL",
        actor: "guild",
        adapter: null,
        status: "ok",
        prNumber: state.pr.number,
        prUrl: state.pr.url,
        ...(isPrRework ? { reworkRound: finalReworkRound } : {}),
        gitShaBefore: isPrRework ? squashParentSha : state.publishing.squashedSha,
        gitShaAfter: finalHeadSha,
        summary: isPrRework
          ? `PR #${state.pr.number} updated (rework round #${finalReworkRound}, ${(finalHeadSha || "").slice(0, 7)})`
          : `PR #${state.pr.number} opened: ${state.pr.url}`,
      });
      safeNotify(
        onProgress,
        {
          type: "quest_checkpoint",
          persona: "guild",
          stage: "AWAITING_PR_APPROVAL",
          summary: isPrRework
            ? `Checkpoint 2 updated — PR #${state.pr.number} rework round #${finalReworkRound} pushed`
            : `Checkpoint 2 ready — PR #${state.pr.number} awaiting review`,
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
  mainRepoPath = null,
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
  signalContext = null,
}) {
  const ghRepoPath = mainRepoPath || repoPath;
  const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
  const warningCb = onWarning ?? verboseCb;
  const invokeAdapter = createRateLimitedRunner({
    guildRoot,
    questDir,
    state,
    manifest,
    localConfig,
    adapterName: state.adapter,
    cliModel: effective?.cliModel ?? state.cliModel,
    cliEffort: effective?.cliEffort ?? state.cliEffort,
    secretValues,
    verbose,
    sleepFn,
    onVerboseLine,
    onProgress,
    onUsageRecorded: createUsageRecorder(state, persistState),
    onRateLimitUsageEvent: createRateLimitEventRecorder(state, recordEvent),
    signalContext,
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
    await persistState(state);

    const illusionistCommentKey = `illusionist-rev${state.specRevision}`;
    await postPersonaComment({
      questDir,
      state,
      repoPath: ghRepoPath,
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
        usage: designRes.usage,
        taskBreakdown: designRes.taskBreakdown,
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
  await persistState(state);
  await recordEvent({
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
  mainRepoPath = null,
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
  signalContext = null,
}) {
  const ghRepoPath = mainRepoPath || repoPath;
  const verboseCb = createVerbosePrinter(verbose, onVerboseLine);
  const warningCb = onWarning ?? verboseCb;
  const invokeAdapter = createRateLimitedRunner({
    guildRoot,
    questDir,
    state,
    manifest,
    localConfig,
    adapterName: state.adapter,
    cliModel: effective?.cliModel ?? state.cliModel,
    cliEffort: effective?.cliEffort ?? state.cliEffort,
    secretValues,
    verbose,
    sleepFn,
    onVerboseLine,
    onProgress,
    onUsageRecorded: createUsageRecorder(state, persistState),
    onRateLimitUsageEvent: createRateLimitEventRecorder(state, recordEvent),
    signalContext,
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
  await persistState(state);

  const onPersonaComplete = async (payload) => {
    if (payload?.role !== "goldfish") {
      return;
    }
    const specRev = payload.specRevision ?? state.specRevision;
    const commentKey = `goldfish-rev${specRev}`;
    await postPersonaComment({
      questDir,
      state,
      repoPath: ghRepoPath,
      gh,
      ghOpts,
      commentKey,
      role: "goldfish",
      body: formatGoldfishComment({
        questId: state.questId,
        commentKey,
        specRevision: specRev,
        lensResults: payload.lensResults ?? [],
        usage: payload.usage,
        durationMs: payload.durationMs,
      }),
      secretValues,
      persistState,
      enabled: commentsEnabled,
      onWarning: warningCb,
    });
  };

  const headSha = await getHeadSha(repoPath, gitOpts);
  const resolvedGoldfishConcurrency = isValidGoldfishConcurrency(effective?.goldfishConcurrency)
    ? effective.goldfishConcurrency
    : isValidGoldfishConcurrency(state.goldfishConcurrency)
      ? state.goldfishConcurrency
      : DEFAULT_GOLDFISH_CONCURRENCY;
  const sageRes = await runSagePhase({
    guildRoot,
    questDir,
    state,
    manifest,
    repoPath,
    gitGlobalArgs: effective.gitGlobalArgs,
    mode,
    nextState: shouldRunIllusionist ? "DESIGNING" : "AWAITING_SPEC_APPROVAL",
    goldfishConcurrency: resolvedGoldfishConcurrency,
    invokeAdapter,
    secretValues,
    persistState,
    recordEvent,
    onPersonaComplete,
    onProgress,
    signalContext,
  });

  if (sageRes.ok) {
    if (shouldRunIllusionist) {
      state.state = "DESIGNING";
      state.interruptedState = null;
      await persistState(state);

      const sageCommentKey = `sage-rev${state.specRevision}`;
      await postPersonaComment({
        questDir,
        state,
        repoPath: ghRepoPath,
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
          usage: sageRes.usage,
          taskBreakdown: sageRes.taskBreakdown,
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
        mainRepoPath: ghRepoPath,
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
        signalContext,
      });
    }

    state.state = "AWAITING_SPEC_APPROVAL";
    state.interruptedState = null;
    await persistState(state);

    const sageCommentKey = `sage-rev${state.specRevision}`;
    await postPersonaComment({
      questDir,
      state,
      repoPath: ghRepoPath,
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
        usage: sageRes.usage,
        taskBreakdown: sageRes.taskBreakdown,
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
  await persistState(state);
  await recordEvent({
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
 * @param {Record<string, any>} params
 * @returns {Promise<import("../core/types.mjs").QuestActionResult>}
 */
export async function startQuest({
  guildRoot,
  repoArg,
  configArg,
  issueNumber,
  lenses,
  goldfishConcurrency,
  branch,
  withPaladin,
  withIllusionist,
  parallel,
  maxWorkers,
  workerModel,
  workerEffort,
  worktree,
  sandbox,
  sandboxImage,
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
    ...(parallel !== undefined ? { parallel } : {}),
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    ...(workerModel !== undefined ? { workerModel } : {}),
    ...(workerEffort !== undefined ? { workerEffort } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(sandboxImage !== undefined ? { sandboxImage } : {}),
    ...(comments !== undefined ? { issueComments: comments } : {}),
    ...(lenses !== undefined ? { lenses } : {}),
    ...(goldfishConcurrency !== undefined ? { goldfishConcurrency } : {}),
  };

  const { repoSlug, repoPath, manifest, localConfig, effective } = resolveConfig({
    guildRoot,
    repoArg,
    configArg,
    cliOverrides,
  });

  // Fail fast on unknown adapter before acquiring locks, calling GitHub, or creating a quest store.
  getAdapter(effective.adapter, localConfig);

  if (!repoPath || !fs.existsSync(repoPath)) {
    throw createCodeError(
      `Target repository path not found for "${repoSlug}": ${String(repoPath)}`,
      "REPO_NOT_FOUND"
    );
  }

  const mainRepoPath = repoPath;
  const checkoutMode = resolveEffectiveCheckoutMode({
    cliWorktree: worktree,
    state: null,
    effective,
  });

  const questId = generateQuestId(repoSlug, num);
  let procLock = null;
  if (checkoutMode !== "worktree") {
    procLock = await acquireProcessLock(guildRoot, repoSlug, canonicalizePath(mainRepoPath), questId);
    if (signalContext) {
      signalContext.releaseLock = procLock.release;
    }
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
      cwd: mainRepoPath,
      secretValues,
      ...(ghExec ? { exec: ghExec } : {}),
    };

    if (checkoutMode === "worktree") {
      const sync = await withRepoGitLock(guildRoot, repoSlug, () =>
        checkBaseSync(mainRepoPath, effective.baseBranch, { ...gitOpts, offline })
      );
      if (sync.behind > 0) {
        throw createCodeError(
          `Base branch "${effective.baseBranch}" is behind origin by ${sync.behind} commit(s). Sync before starting a quest.`,
          "BASE_BEHIND"
        );
      }
    } else {
      await assertCleanWorkingTree(mainRepoPath, gitOpts);
      const sync = await checkBaseSync(mainRepoPath, effective.baseBranch, { ...gitOpts, offline });
      if (sync.behind > 0) {
        throw createCodeError(
          `Base branch "${effective.baseBranch}" is behind origin by ${sync.behind} commit(s). Sync before starting a quest.`,
          "BASE_BEHIND"
        );
      }
    }

    const auth = await gh.checkAuth(ghOpts);
    if (!auth.ok) {
      throw createCodeError(`GitHub CLI authentication failed: ${auth.details}`, "GH_AUTH_ERROR");
    }

    const issueSnapshot = await gh.viewIssue(mainRepoPath, num, ghOpts);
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
      cliModel: effective.cliModel,
      cliEffort: effective.cliEffort,
      artificerParallel: effective.artificerParallel,
      artificerSandbox: sanitizeArtificerSandboxState(effective.artificerSandbox),
      checkoutMode,
      paladinEnabled: effective.paladinEnabled,
      illusionistEnabled: effective.illusionistEnabled,
      lenses: selectedLenses,
      goldfishConcurrency: effective.goldfishConcurrency,
      baseBranch: effective.baseBranch,
      branchName,
      issueSnapshot,
      issueBodySha256,
    });

    const { questDir } = initQuestStore(guildRoot, state);
    if (checkoutMode === "worktree") {
      procLock = await acquireQuestLock(
        guildRoot,
        repoSlug,
        canonicalizePath(mainRepoPath),
        questId,
        questDir,
        "worktree"
      );
      if (signalContext) {
        signalContext.releaseLock = procLock.release;
      }
    }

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
      return await withAnalyzeWorktree(
        {
          guildRoot,
          repoSlug,
          mainRepoPath,
          baseBranch: effective.baseBranch,
          questId,
          checkoutMode,
          requireCleanInPlace: false,
          gitOpts,
          signalContext,
        },
        async (analyzeRepoPath) => {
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
          await ensureFreshContextPack(
            questDir,
            analyzeRepoPath,
            manifest,
            issueSnapshot,
            secretValues
          );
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
          const headSha = await getHeadSha(analyzeRepoPath, gitOpts);

          state.substeps["1"] = {
            mode: "initial",
            runIllusionist: Boolean(state.illusionistEnabled),
            lenses: {},
          };
          state.state = "ANALYZING";
          await persistState(state);
          await recordEvent({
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
            repoPath: analyzeRepoPath,
            mainRepoPath,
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
            signalContext,
          });
        }
      );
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
        await persistState(state);
        await recordEvent({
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
    if (procLock) {
      procLock.release();
    }
  }
}

/**
 * Feeds DM edits in `spec.md` (diffed against `spec.baseline.md`) back into Sage.
 * @param {Record<string, any>} params
 * @returns {Promise<import("../core/types.mjs").QuestActionResult>}
 */
export async function reviseSpec({
  guildRoot,
  questId,
  reAudit = false,
  goldfishConcurrency,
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
      ...(state.cliModel ? { model: state.cliModel } : {}),
      ...(state.cliEffort ? { effort: state.cliEffort } : {}),
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      ...(comments !== undefined ? { issueComments: comments } : {}),
      lenses: state.lenses,
      ...(goldfishConcurrency !== undefined
        ? { goldfishConcurrency }
        : isValidGoldfishConcurrency(state.goldfishConcurrency)
          ? { goldfishConcurrency: state.goldfishConcurrency }
          : {}),
    },
  });
  const mainRepoPath = repoPathOverride ?? resolved.repoPath;
  const { manifest, localConfig, effective } = resolved;
  const checkoutMode = state.checkoutMode === "worktree" ? "worktree" : "in_place";

  const procLock = await acquireQuestLock(
    guildRoot,
    repoSlug,
    canonicalizePath(mainRepoPath),
    questId,
    questDir,
    checkoutMode
  );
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
      cwd: mainRepoPath,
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
        state.illusionistEnabled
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
    if (
      goldfishConcurrency !== undefined ||
      !isValidGoldfishConcurrency(state.goldfishConcurrency)
    ) {
      state.goldfishConcurrency = effective.goldfishConcurrency;
    }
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

    return await withAnalyzeWorktree(
      {
        guildRoot,
        repoSlug,
        mainRepoPath,
        baseBranch: state.baseBranch,
        questId,
        checkoutMode,
        requireCleanInPlace: false,
        gitOpts,
        signalContext,
      },
      async (analyzeRepoPath) => {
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
        await ensureFreshContextPack(
          questDir,
          analyzeRepoPath,
          manifest,
          state.issueSnapshot,
          secretValues
        );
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
        const headSha = await getHeadSha(analyzeRepoPath, gitOpts);

        if (!hasSpecDiff && hasDesignDiff) {
          const mode = "design_only";
          state.substeps[revKey] = {
            mode,
            runIllusionist: true,
            lenses: {},
          };
          state.state = "DESIGNING";
          await persistState(state);
          await recordEvent({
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
              {
                name: "archived_design",
                path: archivedDesignInfo.path,
                sha256: archivedDesignInfo.sha256,
              },
            ],
          });

          const outcome = await runDesigningAndHandleOutcome({
            guildRoot,
            questDir,
            state,
            manifest,
            localConfig,
            effective,
            repoPath: analyzeRepoPath,
            mainRepoPath,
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
            signalContext,
          });

          if (!outcome.ok) {
            return outcome;
          }

          const designDiffSummary = await diffFilesNoIndex(
            archivedDesignInfo.absPath,
            designPath,
            gitOpts
          );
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
        await persistState(state);
        await recordEvent({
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
              ? [
                  {
                    name: "archived_design",
                    path: archivedDesignInfo.path,
                    sha256: archivedDesignInfo.sha256,
                  },
                ]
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
          repoPath: analyzeRepoPath,
          mainRepoPath,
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
          signalContext,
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
      }
    );
  } finally {
    procLock.release();
  }
}

/**
 * Approves Checkpoint 1 (`spec.md`), checks drift/checkpoints, acquires checkout lease,
 * creates the feature branch, and drives `IMPLEMENTING -> GAUNTLET -> [PALADIN] -> PR_PUBLISHING`.
 * @param {Record<string, any>} params
 * @returns {Promise<import("../core/types.mjs").QuestActionResult>}
 */
export async function approveSpec({
  guildRoot,
  questId,
  withPaladin,
  parallel,
  maxWorkers,
  workerModel,
  workerEffort,
  worktree,
  sandbox,
  sandboxImage,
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

  const persistedParallel = state.artificerParallel ?? null;
  const persistedSandbox = state.artificerSandbox ?? null;
  const resolved = resolveConfig({
    guildRoot,
    repoArg: repoArg ?? repoSlug,
    configArg,
    cliOverrides: {
      adapter: state.adapter,
      ...(state.cliModel ? { model: state.cliModel } : {}),
      ...(state.cliEffort ? { effort: state.cliEffort } : {}),
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      ...(parallel !== undefined
        ? { parallel }
        : persistedParallel?.enabled !== undefined
          ? { parallel: persistedParallel.enabled }
          : {}),
      ...(maxWorkers !== undefined
        ? { maxWorkers }
        : persistedParallel?.maxWorkers !== undefined
          ? { maxWorkers: persistedParallel.maxWorkers }
          : {}),
      ...(workerModel !== undefined
        ? { workerModel }
        : persistedParallel?.workerModel
          ? { workerModel: persistedParallel.workerModel }
          : {}),
      ...(workerEffort !== undefined
        ? { workerEffort }
        : persistedParallel?.workerEffort
          ? { workerEffort: persistedParallel.workerEffort }
          : {}),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(sandbox !== undefined
        ? { sandbox }
        : persistedSandbox?.enabled !== undefined
          ? { sandbox: persistedSandbox.enabled }
          : {}),
      ...(sandboxImage !== undefined
        ? { sandboxImage }
        : persistedSandbox?.image
          ? { sandboxImage: persistedSandbox.image }
          : {}),
      ...(comments !== undefined ? { issueComments: comments } : {}),
      lenses: state.lenses,
    },
  });
  const mainRepoPath = repoPathOverride ?? resolved.repoPath;
  const { manifest, localConfig, effective } = resolved;

  const checkoutMode = resolveEffectiveCheckoutMode({
    cliWorktree: worktree,
    state,
    effective,
  });

  const procLock = await acquireQuestLock(
    guildRoot,
    repoSlug,
    canonicalizePath(mainRepoPath),
    questId,
    questDir,
    checkoutMode
  );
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

    assertSandboxReadyForAdapter(effective, state.adapter, localConfig);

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
      cwd: mainRepoPath,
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

    if (checkoutMode !== "worktree") {
      await assertCleanWorkingTree(mainRepoPath, gitOpts);
    }

    const liveIssue = await gh.viewIssue(mainRepoPath, state.issueSnapshot.number, ghOpts);
    const liveIssueSha = computeStringSha256(liveIssue.body ?? "");
    if (liveIssueSha !== state.issueBodySha256 && !force) {
      throw createCodeError(
        `GitHub Issue #${state.issueSnapshot.number} body changed since quest started. Re-run with --force to approve anyway.`,
        "ISSUE_DRIFT"
      );
    }

    if (checkoutMode !== "worktree") {
      const sync = await checkBaseSync(mainRepoPath, state.baseBranch, { ...gitOpts, offline });
      if ((sync.ahead > 0 || sync.behind > 0) && !force) {
        throw createCodeError(
          `Base branch "${state.baseBranch}" is not in sync with origin (ahead=${sync.ahead}, behind=${sync.behind}). Re-run with --force to approve anyway.`,
          "BASE_BRANCH_DRIFT"
        );
      }

      await assertBranchAvailable(mainRepoPath, state.branchName, { ...gitOpts, offline });
    }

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

    state.checkoutMode = checkoutMode;

    let baseSha;
    let executionRepoPath = mainRepoPath;
    let composeContext = null;

    if (checkoutMode === "worktree") {
      const worktreePath = resolveQuestWorktreePath(
        guildRoot,
        effective,
        repoSlug,
        state.issueSnapshot.number,
        questId
      );
      const checkoutStart = Date.now();
      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "guild",
          stage: "IMPLEMENTING",
          step: "git_checkout",
          label: `Creating worktree for ${state.branchName}`,
          detail: state.baseBranch,
        },
        secretValues
      );

      let lease = null;
      let composeIdentity = null;
      let leaseAcquired = false;
      let worktreeCreated = false;
      let composePrepared = false;

      try {
        await withRepoGitLock(guildRoot, repoSlug, async () => {
          const sync = await checkBaseSync(mainRepoPath, state.baseBranch, { ...gitOpts, offline });
          if ((sync.ahead > 0 || sync.behind > 0) && !force) {
            throw createCodeError(
              `Base branch "${state.baseBranch}" is not in sync with origin (ahead=${sync.ahead}, behind=${sync.behind}). Re-run with --force to approve anyway.`,
              "BASE_BRANCH_DRIFT"
            );
          }

          await assertBranchAvailable(mainRepoPath, state.branchName, { ...gitOpts, offline });
          baseSha = await resolveRefSha(mainRepoPath, state.baseBranch, gitOpts);

          lease = await acquireWorktreeLease(guildRoot, repoSlug, {
            questId,
            branchName: state.branchName,
            worktreePath,
            maxSlots: effective.worktree.maxSlots,
          });
          leaseAcquired = true;

          composeIdentity = computeWorktreeComposeIdentity({
            repoSlug,
            issueNumber: state.issueSnapshot.number,
            questId,
            slot: lease.slot,
            dockerComposeConfig: effective.worktree.dockerCompose,
          });
          if (composeIdentity) {
            lease = await acquireWorktreeLease(guildRoot, repoSlug, {
              questId,
              branchName: state.branchName,
              worktreePath,
              composeProject: composeIdentity.projectName,
              portEnv: composeIdentity.portEnv,
              maxSlots: effective.worktree.maxSlots,
              update: true,
            });
          }

          await createWorktree(mainRepoPath, worktreePath, baseSha, {
            ...gitOpts,
            branchName: state.branchName,
          });
          worktreeCreated = true;
        });

        composeContext = prepareWorktreeComposeContext({
          guildRoot,
          worktreePath,
          questId,
          repoSlug,
          issueNumber: state.issueSnapshot.number,
          slot: lease.slot,
          dockerComposeConfig: effective.worktree.dockerCompose,
        });
        composePrepared = true;

        executionRepoPath = worktreePath;
        state.worktree = {
          path: worktreePath,
          slot: lease.slot,
          composeProject: composeIdentity?.projectName ?? null,
          portEnv: composeIdentity?.portEnv ?? {},
          createdAt: new Date().toISOString(),
          removedAt: null,
          composeTornDownAt: null,
        };

        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "guild",
            stage: "IMPLEMENTING",
            step: "git_checkout",
            label: `Created worktree ${state.branchName} (slot ${lease.slot})`,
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
            label: `Create worktree ${state.branchName}`,
            summary: err?.message || String(err),
            durationMs: Date.now() - checkoutStart,
          },
          secretValues
        );
        if (composePrepared) {
          try {
            cleanupComposeRuntimeDir(guildRoot, questId);
          } catch {
            // Best-effort rollback
          }
        }
        if (worktreeCreated) {
          await withRepoGitLock(guildRoot, repoSlug, () =>
            removeWorktree(mainRepoPath, worktreePath, gitOpts)
          ).catch(() => {});
        }
        if (leaseAcquired) {
          await releaseWorktreeLease(guildRoot, repoSlug, questId).catch(() => {});
        }
        throw err;
      }
    } else {
      acquireCheckoutLease(guildRoot, repoSlug, {
        questId,
        repoSlug,
        branchName: state.branchName,
      });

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
        const checkout = await checkoutFeatureBranch(mainRepoPath, state.baseBranch, state.branchName, {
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
    }

    const { persistState, recordEvent } = makePersister(questDir, secretValues, signalContext);
    state.baseSha = baseSha;
    state.lastCheckpointSha = baseSha;
    state.artificerParallel = { ...effective.artificerParallel };
    state.artificerSandbox = sanitizeArtificerSandboxState(effective.artificerSandbox);
    state.checkpoint1 = {
      specSha256: specWritten.sha256,
      manualDiffPath,
      designSha256: designSha256 ?? null,
      designManualDiffPath: designManualDiffPath ?? null,
      approvedAt: new Date().toISOString(),
    };
    state.state = "IMPLEMENTING";
    await persistState(state);
    await recordEvent({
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
      cliModel: effective.cliModel,
      cliEffort: effective.cliEffort,
      workerModel: effective.artificerParallel?.workerModel,
      workerEffort: effective.artificerParallel?.workerEffort,
      sandboxConfig: effective.artificerSandbox,
      secretValues,
      verbose,
      sleepFn,
      onVerboseLine,
      onProgress,
      onUsageRecorded: createUsageRecorder(state, persistState),
      onRateLimitUsageEvent: createRateLimitEventRecorder(state, recordEvent),
      signalContext,
    });

    const commentsEnabled = !offline && effective.issueComments !== false;
    return await runExecutionLoop({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      effective,
      repoPath: executionRepoPath,
      mainRepoPath,
      composeContext,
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
      signalContext,
    });
  } finally {
    procLock.release();
  }
}

/**
 * Shared Checkpoint 2 (`AWAITING_PR_APPROVAL`) handler: polls GitHub PR status/reviews,
 * synchronizes terminal `MERGED`/`CLOSED` states, runs pre-rework safety gates (drift,
 * actionable content, retry caps, checkout lease, clean tree/branch check), writes
 * `artifacts/pr-feedback.md`, and loops back into `IMPLEMENTING` on `CHANGES_REQUESTED`.
 */
async function handleAwaitingPrApproval({
  guildRoot,
  questDir,
  questId,
  repoSlug,
  repoPath,
  state,
  manifest,
  localConfig,
  effective,
  gh,
  ghOpts,
  gitOpts,
  secretValues,
  persistState,
  recordEvent,
  commentsEnabled,
  sleepFn,
  verbose,
  onVerboseLine,
  onProgress,
  onWarning,
  signalContext,
}) {
  ensurePrState(state);
  ensurePublishingState(state);
  if (!state.pr?.number) {
    throw createCodeError(
      "Quest is in AWAITING_PR_APPROVAL without state.pr.number.",
      "INVALID_STATE"
    );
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

  const prStatus =
    typeof gh.viewPullRequestReview === "function"
      ? await gh.viewPullRequestReview(repoPath, state.pr.number, ghOpts)
      : await gh.viewPullRequestState(repoPath, state.pr.number, ghOpts);
  const normalizedPrState = String(prStatus?.state ?? "").trim().toUpperCase();
  state.pr.state = normalizedPrState || state.pr.state;
  if (prStatus?.url) {
    state.pr.url = prStatus.url;
  }
  state.pr.reviewDecision = prStatus?.reviewDecision ?? null;
  state.pr.lastSyncedAt = new Date().toISOString();

  safeNotify(
    onProgress,
    {
      type: "step_completed",
      persona: "guild",
      stage: "AWAITING_PR_APPROVAL",
      step: "pr_sync",
      label: `PR #${state.pr.number} is ${state.pr.state}`,
      durationMs: Date.now() - syncStart,
    },
    secretValues
  );

  // Terminal PR states take strict precedence over review status and head drift checks.
  const mainRepoPath = repoPath;
  const warningCb = onWarning ?? createVerbosePrinter(verbose, onVerboseLine);

  if (normalizedPrState === "MERGED") {
    state.state = "COMPLETED";
    state.interruptedState = null;
    if (state.checkoutMode === "worktree") {
      if (state.worktree?.path && state.worktree.removedAt === null) {
        await teardownQuestWorktree({
          guildRoot,
          mainRepoPath,
          state,
          effective,
          gitOpts,
          manualKeepWorktree: effective?.worktree?.cleanupOn === "manual",
          onWarning: warningCb,
        });
      } else if (
        effective?.worktree?.cleanupOn !== "manual" ||
        effective?.worktree?.dockerCompose?.teardownOnCleanup !== false ||
        !state.worktree?.composeProject
      ) {
        await releaseWorktreeLease(guildRoot, repoSlug, questId);
      }
    } else {
      releaseCheckoutLease(guildRoot, repoSlug, questId);
    }
    await persistState(state);
    await recordEvent({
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
    return { ok: true, questId, questDir, state, pr: state.pr };
  }

  if (normalizedPrState === "CLOSED") {
    state.state = "ABORTED";
    state.interruptedState = null;
    if (state.checkoutMode === "worktree") {
      if (state.worktree?.path && state.worktree.removedAt === null) {
        await teardownQuestWorktree({
          guildRoot,
          mainRepoPath,
          state,
          effective,
          gitOpts,
          manualKeepWorktree: effective?.worktree?.cleanupOn === "manual",
          onWarning: warningCb,
        });
      } else if (
        effective?.worktree?.cleanupOn !== "manual" ||
        effective?.worktree?.dockerCompose?.teardownOnCleanup !== false ||
        !state.worktree?.composeProject
      ) {
        await releaseWorktreeLease(guildRoot, repoSlug, questId);
      }
    } else {
      releaseCheckoutLease(guildRoot, repoSlug, questId);
    }
    await persistState(state);
    await recordEvent({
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
    return { ok: true, questId, questDir, state, pr: state.pr };
  }

  const selection = selectActionablePrFeedback(prStatus, {
    processedReviewIds: state.pr.processedReviewIds,
  });

  if (!selection.hasChangesRequested) {
    await persistState(state);
    return { ok: true, questId, questDir, state, pr: state.pr, awaiting: "checkpoint2" };
  }

  const escalateFromPrApproval = async ({
    code,
    reason,
    gitShaBefore = null,
    gitShaAfter = null,
    extraEscalation = {},
  }) => {
    const safeReason = redact(reason, secretValues);
    state.interruptedState = "AWAITING_PR_APPROVAL";
    state.state = "BLOCKED_DM";
    state.escalation = {
      reason: safeReason,
      failedState: "AWAITING_PR_APPROVAL",
      code,
      summary: safeReason,
      archiveDir: null,
      occurredAt: new Date().toISOString(),
      ...extraEscalation,
    };
    await persistState(state);
    await recordEvent({
      questId,
      eventType: "quest_blocked",
      fromState: "AWAITING_PR_APPROVAL",
      toState: "BLOCKED_DM",
      actor: "guild",
      adapter: state.adapter ?? null,
      status: "fail",
      code,
      gitShaBefore,
      gitShaAfter,
      summary: safeReason,
    });
    safeNotify(
      onProgress,
      {
        type: "quest_blocked",
        persona: "guild",
        stage: "AWAITING_PR_APPROVAL",
        summary: safeReason,
      },
      secretValues
    );
    return {
      ok: false,
      questId,
      questDir,
      state,
      pauseOrBlock: "BLOCKED_DM",
      reason: safeReason,
    };
  };

  // Gate 1: remoteHeadSha drift check (before empty-review check and before any local Git mutation or lease acquisition)
  const expectedHeadSha =
    state.pr.headSha || state.publishing?.pushedSha || state.publishing?.squashedSha || null;
  const remoteHeadSha = prStatus?.remoteHeadSha || null;
  if (!remoteHeadSha || !expectedHeadSha || remoteHeadSha !== expectedHeadSha) {
    const reason =
      `Remote PR #${state.pr.number} head SHA drifted (expected ${expectedHeadSha ?? "unknown"}, remote ${remoteHeadSha ?? "unknown"}). ` +
      `Manual commits or force-pushes were detected on origin/${state.branchName}; refusing to mutate local branch.`;
    return await escalateFromPrApproval({
      code: "REMOTE_HEAD_DRIFT",
      reason,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: remoteHeadSha,
      extraEscalation: { expectedHeadSha, remoteHeadSha },
    });
  }

  // Gate 2: Actionable feedback content check
  if (!selection.hasActionableContent) {
    const reason =
      `PR #${state.pr.number} has CHANGES_REQUESTED review(s) (${selection.reviewIds.join(", ")}) ` +
      `with empty review text and 0 unresolved inline diff comments.`;
    return await escalateFromPrApproval({
      code: "EMPTY_PR_FEEDBACK",
      reason,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: expectedHeadSha,
    });
  }

  // Gate 3: Retry & attempt cap enforcement
  if (
    !hasRetryBudget(state, manifest, "prRework") ||
    !hasRetryBudget(state, manifest, "artificerAttempts")
  ) {
    const prReworkUsed = state.retryCounts?.prRework ?? 0;
    const prReworkLimit =
      (manifest.retryLimits.prRework ?? 2) + (state.grantedRetries?.prRework ?? 0);
    const artUsed = state.retryCounts?.artificerAttempts ?? 0;
    const artLimit =
      manifest.retryLimits.maxArtificerAttempts + (state.grantedRetries?.artificerAttempts ?? 0);
    const reason =
      `PR rework retry limit reached (prRework=${prReworkUsed}/${prReworkLimit}, artificerAttempts=${artUsed}/${artLimit}). ` +
      `Run \`guild quest resume ${questId} --grant-retries 1\` to grant another rework round.`;
    return await escalateFromPrApproval({
      code: "PR_REWORK_LIMIT_REACHED",
      reason,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: expectedHeadSha,
    });
  }

  // Gate 4: Checkout lease / worktree re-attach + clean tree + local branch integrity + atomic transition
  assertSandboxReadyForAdapter(effective, state.adapter, localConfig);
  let executionRepoPath = mainRepoPath;
  let composeContext = null;
  let feedbackMarkdown = "";

  if (state.checkoutMode === "worktree") {
    const worktreePath =
      state.worktree?.path ||
      resolveQuestWorktreePath(
        guildRoot,
        effective,
        repoSlug,
        state.issueSnapshot.number,
        questId
      );
    const hadExistingWorktree = Boolean(state.worktree?.path && fs.existsSync(state.worktree.path));
    const hadExistingLease = Boolean(readWorktreeLease(guildRoot, repoSlug, questId));
    let createdFreshWorktree = false;
    let acquiredFreshLease = false;

    try {
      if (hadExistingWorktree) {
        let lease = await acquireWorktreeLease(guildRoot, repoSlug, {
          questId,
          branchName: state.branchName,
          worktreePath,
          maxSlots: effective.worktree.maxSlots,
        });
        acquiredFreshLease = !hadExistingLease;
        const composeIdentity = computeWorktreeComposeIdentity({
          repoSlug,
          issueNumber: state.issueSnapshot.number,
          questId,
          slot: lease.slot,
          dockerComposeConfig: effective.worktree.dockerCompose,
        });
        if (composeIdentity) {
          lease = await acquireWorktreeLease(guildRoot, repoSlug, {
            questId,
            branchName: state.branchName,
            worktreePath,
            composeProject: composeIdentity.projectName,
            portEnv: composeIdentity.portEnv,
            maxSlots: effective.worktree.maxSlots,
            update: true,
          });
        }

        await assertCleanWorkingTree(worktreePath, gitOpts);
        const currentBranch = await getCurrentBranch(worktreePath, gitOpts);
        if (currentBranch !== state.branchName) {
          throw createCodeError(
            `Worktree "${worktreePath}" is on branch "${currentBranch}", expected "${state.branchName}".`,
            "LOCAL_HEAD_DRIFT",
            { expectedHeadSha }
          );
        }
        const verifiedHeadSha = await getHeadSha(worktreePath, gitOpts);
        if (verifiedHeadSha !== expectedHeadSha) {
          throw createCodeError(
            `Worktree HEAD on "${state.branchName}" is ${verifiedHeadSha}, expected ${expectedHeadSha}.`,
            "LOCAL_HEAD_DRIFT",
            { expectedHeadSha, localBranchSha: verifiedHeadSha }
          );
        }

        state.worktree = {
          path: worktreePath,
          slot: lease.slot,
          composeProject: composeIdentity?.projectName ?? null,
          portEnv: composeIdentity?.portEnv ?? {},
          createdAt: state.worktree?.createdAt ?? new Date().toISOString(),
          removedAt: null,
          composeTornDownAt: null,
        };
      } else {
        let lease = null;
        let composeIdentity = null;
        await withRepoGitLock(guildRoot, repoSlug, async () => {
          await pruneWorktrees(mainRepoPath, gitOpts);
          const localBranchSha = await getBranchHeadSha(mainRepoPath, state.branchName, gitOpts);
          if (!localBranchSha || localBranchSha !== expectedHeadSha) {
            throw createCodeError(
              `Local branch "${state.branchName}" is at ${localBranchSha ?? "missing"}, expected ${expectedHeadSha}. Refusing to re-attach worktree.`,
              "LOCAL_HEAD_DRIFT",
              { expectedHeadSha, localBranchSha }
            );
          }
          const existingWt = await findWorktreeForBranch(mainRepoPath, state.branchName, gitOpts);
          if (existingWt) {
            throw createCodeError(
              `Local branch "${state.branchName}" is already checked out at "${existingWt.path}". Refusing to mutate external checkout.`,
              "LOCAL_HEAD_DRIFT",
              { expectedHeadSha, localBranchSha }
            );
          }

          lease = await acquireWorktreeLease(guildRoot, repoSlug, {
            questId,
            branchName: state.branchName,
            worktreePath,
            maxSlots: effective.worktree.maxSlots,
          });
          acquiredFreshLease = !hadExistingLease;
          composeIdentity = computeWorktreeComposeIdentity({
            repoSlug,
            issueNumber: state.issueSnapshot.number,
            questId,
            slot: lease.slot,
            dockerComposeConfig: effective.worktree.dockerCompose,
          });
          if (composeIdentity) {
            lease = await acquireWorktreeLease(guildRoot, repoSlug, {
              questId,
              branchName: state.branchName,
              worktreePath,
              composeProject: composeIdentity.projectName,
              portEnv: composeIdentity.portEnv,
              maxSlots: effective.worktree.maxSlots,
              update: true,
            });
          }

          await createWorktree(mainRepoPath, worktreePath, state.branchName, {
            ...gitOpts,
            existingBranch: true,
            branchName: state.branchName,
          });
          createdFreshWorktree = true;
        });

        const verifiedHeadSha = await getHeadSha(worktreePath, gitOpts);
        if (verifiedHeadSha !== expectedHeadSha) {
          throw createCodeError(
            `Re-attached worktree HEAD on "${state.branchName}" is ${verifiedHeadSha}, expected ${expectedHeadSha}.`,
            "LOCAL_HEAD_DRIFT",
            { expectedHeadSha, localBranchSha: verifiedHeadSha }
          );
        }

        state.worktree = {
          path: worktreePath,
          slot: lease.slot,
          composeProject: composeIdentity?.projectName ?? null,
          portEnv: composeIdentity?.portEnv ?? {},
          createdAt: state.worktree?.createdAt ?? new Date().toISOString(),
          removedAt: null,
          composeTornDownAt: null,
        };
      }

      composeContext = prepareWorktreeComposeContext({
        guildRoot,
        worktreePath,
        questId,
        repoSlug,
        issueNumber: state.issueSnapshot.number,
        slot: state.worktree.slot,
        dockerComposeConfig: effective.worktree.dockerCompose,
      });
      executionRepoPath = worktreePath;

      const nextReworkRound = (state.pr.reworkRound ?? 0) + 1;
      const capturedAt = new Date().toISOString();
      feedbackMarkdown = formatPrFeedbackMarkdown({
        prNumber: state.pr.number,
        prUrl: state.pr.url,
        remoteHeadSha,
        reworkRound: nextReworkRound,
        reviews: selection.reviews,
        inlineComments: selection.inlineComments,
        capturedAt,
        secretValues,
      });
      const feedbackArtifact = writeArtifact(questDir, "artifacts/pr-feedback.md", feedbackMarkdown);

      if (!state.retryCounts || typeof state.retryCounts !== "object") {
        state.retryCounts = {
          spec: 0,
          illusionist: 0,
          gauntlet: 0,
          paladin: 0,
          prRework: 0,
          artificerAttempts: 0,
        };
      }
      state.publishing.prNumber = state.publishing.prNumber ?? state.pr.number;
      state.publishing.prUrl = state.publishing.prUrl ?? state.pr.url;
      state.lastCheckpointSha = expectedHeadSha;
      state.publishing.squashBaseSha = expectedHeadSha;
      state.publishing.expectedRemoteSha = expectedHeadSha;
      state.publishing.squashedSha = null;
      state.publishing.pushedSha = null;
      state.retryCounts.prRework = (state.retryCounts.prRework ?? 0) + 1;
      state.pr.reworkRound = nextReworkRound;
      state.pr.reworkStartAttempt = state.retryCounts.artificerAttempts ?? 0;
      state.pr.pendingReviewIds = [...selection.reviewIds];
      state.pr.lastFeedbackSha256 = feedbackArtifact.sha256;
      state.state = "IMPLEMENTING";
      state.interruptedState = null;

      await persistState(state);
      await recordEvent({
        questId,
        eventType: "pr_feedback_received",
        fromState: "AWAITING_PR_APPROVAL",
        toState: "IMPLEMENTING",
        actor: "dm",
        adapter: state.adapter ?? null,
        status: "ok",
        prNumber: state.pr.number,
        prUrl: state.pr.url,
        reworkRound: nextReworkRound,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        summary: `PR #${state.pr.number} CHANGES_REQUESTED received (rework round #${nextReworkRound}, ${selection.reviews.length} review(s), ${selection.inlineComments.length} inline comment(s))`,
        artifactRefs: [
          {
            name: "pr_feedback",
            path: feedbackArtifact.path,
            sha256: feedbackArtifact.sha256,
          },
        ],
      });
    } catch (err) {
      if (createdFreshWorktree) {
        try {
          cleanupComposeRuntimeDir(guildRoot, questId);
        } catch {
          // Best-effort cleanup
        }
        await withRepoGitLock(guildRoot, repoSlug, () =>
          removeWorktree(mainRepoPath, worktreePath, gitOpts)
        ).catch(() => {});
      }
      if (acquiredFreshLease) {
        await releaseWorktreeLease(guildRoot, repoSlug, questId).catch(() => {});
      }
      if (err?.code === "DIRTY_WORKING_TREE" || err?.code === "LOCAL_HEAD_DRIFT") {
        return await escalateFromPrApproval({
          code: "LOCAL_HEAD_DRIFT",
          reason: err.message,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: err.localBranchSha ?? null,
        });
      }
      throw err;
    }
  } else {
    acquireCheckoutLease(guildRoot, repoSlug, {
      questId,
      repoSlug,
      branchName: state.branchName,
    });

    try {
      await assertCleanWorkingTree(mainRepoPath, gitOpts);
      const localBranchSha = await getBranchHeadSha(mainRepoPath, state.branchName, gitOpts);
      if (!localBranchSha || localBranchSha !== expectedHeadSha) {
        throw createCodeError(
          `Local branch "${state.branchName}" is at ${localBranchSha ?? "missing"}, expected ${expectedHeadSha}. Refusing to mutate local checkout.`,
          "LOCAL_HEAD_DRIFT",
          { expectedHeadSha, localBranchSha }
        );
      }

      const currentBranch = await getCurrentBranch(mainRepoPath, gitOpts);
      if (currentBranch !== state.branchName) {
        await switchBranch(mainRepoPath, state.branchName, gitOpts);
      }

      const verifiedHeadSha = await getHeadSha(mainRepoPath, gitOpts);
      if (verifiedHeadSha !== expectedHeadSha) {
        throw createCodeError(
          `Checked-out HEAD on "${state.branchName}" is ${verifiedHeadSha}, expected ${expectedHeadSha}.`,
          "LOCAL_HEAD_DRIFT",
          { expectedHeadSha, localBranchSha: verifiedHeadSha }
        );
      }

      const nextReworkRound = (state.pr.reworkRound ?? 0) + 1;
      const capturedAt = new Date().toISOString();
      feedbackMarkdown = formatPrFeedbackMarkdown({
        prNumber: state.pr.number,
        prUrl: state.pr.url,
        remoteHeadSha,
        reworkRound: nextReworkRound,
        reviews: selection.reviews,
        inlineComments: selection.inlineComments,
        capturedAt,
        secretValues,
      });
      const feedbackArtifact = writeArtifact(questDir, "artifacts/pr-feedback.md", feedbackMarkdown);

      if (!state.retryCounts || typeof state.retryCounts !== "object") {
        state.retryCounts = {
          spec: 0,
          illusionist: 0,
          gauntlet: 0,
          paladin: 0,
          prRework: 0,
          artificerAttempts: 0,
        };
      }
      state.publishing.prNumber = state.publishing.prNumber ?? state.pr.number;
      state.publishing.prUrl = state.publishing.prUrl ?? state.pr.url;
      state.lastCheckpointSha = expectedHeadSha;
      state.publishing.squashBaseSha = expectedHeadSha;
      state.publishing.expectedRemoteSha = expectedHeadSha;
      state.publishing.squashedSha = null;
      state.publishing.pushedSha = null;
      state.retryCounts.prRework = (state.retryCounts.prRework ?? 0) + 1;
      state.pr.reworkRound = nextReworkRound;
      state.pr.reworkStartAttempt = state.retryCounts.artificerAttempts ?? 0;
      state.pr.pendingReviewIds = [...selection.reviewIds];
      state.pr.lastFeedbackSha256 = feedbackArtifact.sha256;
      state.state = "IMPLEMENTING";
      state.interruptedState = null;

      await persistState(state);
      await recordEvent({
        questId,
        eventType: "pr_feedback_received",
        fromState: "AWAITING_PR_APPROVAL",
        toState: "IMPLEMENTING",
        actor: "dm",
        adapter: state.adapter ?? null,
        status: "ok",
        prNumber: state.pr.number,
        prUrl: state.pr.url,
        reworkRound: nextReworkRound,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        summary: `PR #${state.pr.number} CHANGES_REQUESTED received (rework round #${nextReworkRound}, ${selection.reviews.length} review(s), ${selection.inlineComments.length} inline comment(s))`,
        artifactRefs: [
          {
            name: "pr_feedback",
            path: feedbackArtifact.path,
            sha256: feedbackArtifact.sha256,
          },
        ],
      });
    } catch (err) {
      releaseCheckoutLease(guildRoot, repoSlug, questId);
      if (err?.code === "DIRTY_WORKING_TREE" || err?.code === "LOCAL_HEAD_DRIFT") {
        return await escalateFromPrApproval({
          code: "LOCAL_HEAD_DRIFT",
          reason: err.message,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: err.localBranchSha ?? null,
        });
      }
      throw err;
    }
  }

  const invokeAdapter = createRateLimitedRunner({
    guildRoot,
    questDir,
    state,
    manifest,
    localConfig,
    adapterName: state.adapter,
    cliModel: effective.cliModel,
    cliEffort: effective.cliEffort,
    workerModel: effective.artificerParallel?.workerModel,
    workerEffort: effective.artificerParallel?.workerEffort,
    sandboxConfig: effective.artificerSandbox,
    secretValues,
    verbose,
    sleepFn,
    onVerboseLine,
    onProgress,
    onUsageRecorded: createUsageRecorder(state, persistState),
    onRateLimitUsageEvent: createRateLimitEventRecorder(state, recordEvent),
    signalContext,
  });

  return await runExecutionLoop({
    guildRoot,
    questDir,
    state,
    manifest,
    localConfig,
    effective,
    repoPath: executionRepoPath,
    mainRepoPath,
    composeContext,
    secretValues,
    persistState,
    recordEvent,
    invokeAdapter,
    gitOpts,
    ghOpts,
    gh,
    commentsEnabled,
    initialFeedback: feedbackMarkdown,
    initialHasCodeFeedback: true,
    verbose,
    onVerboseLine,
    onProgress,
    onWarning,
    signalContext,
  });
}

/**
 * Resumes an interrupted, quota-paused, blocked, or PR-awaiting quest.
 * @param {Record<string, any>} params
 * @returns {Promise<import("../core/types.mjs").QuestActionResult>}
 */
export async function resumeQuest({
  guildRoot,
  questId,
  adapter,
  model,
  effort,
  goldfishConcurrency,
  parallel,
  maxWorkers,
  workerModel,
  workerEffort,
  sandbox,
  sandboxImage,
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
  const persistedParallel = state.artificerParallel ?? null;
  const adapterChanged = adapter !== undefined && adapter !== state.adapter;
  const persistedSandbox = state.artificerSandbox ?? null;

  const resolved = resolveConfig({
    guildRoot,
    repoArg: repoArg ?? repoSlug,
    configArg,
    cliOverrides: {
      adapter: adapter !== undefined ? adapter : state.adapter,
      ...(model !== undefined
        ? { model }
        : !adapterChanged && state.cliModel
          ? { model: state.cliModel }
          : {}),
      ...(effort !== undefined ? { effort } : state.cliEffort ? { effort: state.cliEffort } : {}),
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      ...(parallel !== undefined
        ? { parallel }
        : persistedParallel?.enabled !== undefined
          ? { parallel: persistedParallel.enabled }
          : {}),
      ...(maxWorkers !== undefined
        ? { maxWorkers }
        : persistedParallel?.maxWorkers !== undefined
          ? { maxWorkers: persistedParallel.maxWorkers }
          : {}),
      ...(workerModel !== undefined
        ? { workerModel }
        : !adapterChanged && persistedParallel?.workerModel
          ? { workerModel: persistedParallel.workerModel }
          : {}),
      ...(workerEffort !== undefined
        ? { workerEffort }
        : persistedParallel?.workerEffort
          ? { workerEffort: persistedParallel.workerEffort }
          : {}),
      ...(sandbox !== undefined
        ? { sandbox }
        : persistedSandbox?.enabled !== undefined
          ? { sandbox: persistedSandbox.enabled }
          : {}),
      ...(sandboxImage !== undefined
        ? { sandboxImage }
        : persistedSandbox?.image
          ? { sandboxImage: persistedSandbox.image }
          : {}),
      ...(comments !== undefined ? { issueComments: comments } : {}),
      lenses: state.lenses,
      ...(goldfishConcurrency !== undefined
        ? { goldfishConcurrency }
        : isValidGoldfishConcurrency(state.goldfishConcurrency)
          ? { goldfishConcurrency: state.goldfishConcurrency }
          : {}),
    },
  });
  const mainRepoPath = repoPathOverride ?? resolved.repoPath;
  const { manifest, localConfig, effective } = resolved;

  // Validate adapter fail-fast before acquiring lock or mutating persisted quest state.
  getAdapter(effective.adapter, localConfig);

  const checkoutMode = state.checkoutMode === "worktree" ? "worktree" : "in_place";

  const procLock = await acquireQuestLock(
    guildRoot,
    repoSlug,
    canonicalizePath(mainRepoPath),
    questId,
    questDir,
    checkoutMode
  );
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
      cwd: mainRepoPath,
      secretValues,
      ...(ghExec ? { exec: ghExec } : {}),
    };
    const commentsEnabled = !offline && effective.issueComments !== false;
    const { persistState, recordEvent } = makePersister(questDir, secretValues, signalContext);

    if (adapterChanged) {
      state.adapter = effective.adapter;
      state.model = effective.model;
      state.cliModel = model !== undefined ? effective.cliModel : null;
      if (state.artificerParallel) {
        state.artificerParallel = {
          ...state.artificerParallel,
          workerModel: workerModel !== undefined ? effective.artificerParallel.workerModel : null,
        };
      }
    } else if (adapter !== undefined) {
      state.adapter = effective.adapter;
    }
    if (model !== undefined) {
      state.model = effective.model;
      state.cliModel = effective.cliModel;
    }
    if (effort !== undefined) {
      state.effort = effective.effort;
      state.cliEffort = effective.cliEffort;
    }
    if (
      parallel !== undefined ||
      maxWorkers !== undefined ||
      workerModel !== undefined ||
      workerEffort !== undefined ||
      !state.artificerParallel
    ) {
      state.artificerParallel = { ...effective.artificerParallel };
    }
    if (sandbox !== undefined || sandboxImage !== undefined || !state.artificerSandbox) {
      state.artificerSandbox = sanitizeArtificerSandboxState(effective.artificerSandbox);
    }
    if (
      goldfishConcurrency !== undefined ||
      !isValidGoldfishConcurrency(state.goldfishConcurrency)
    ) {
      state.goldfishConcurrency = effective.goldfishConcurrency;
    }

    if (TERMINAL_STATES.has(state.state)) {
      return { ok: true, questId, questDir, state, terminal: true };
    }

    if (state.state === "AWAITING_SPEC_APPROVAL") {
      await persistState(state);
      return { ok: true, questId, questDir, state, awaiting: "checkpoint1" };
    }

    if (state.state === "AWAITING_PR_APPROVAL") {
      return await handleAwaitingPrApproval({
        guildRoot,
        questDir,
        questId,
        repoSlug,
        repoPath: mainRepoPath,
        state,
        manifest,
        localConfig,
        effective,
        gh,
        ghOpts,
        gitOpts,
        secretValues,
        persistState,
        recordEvent,
        commentsEnabled,
        sleepFn,
        verbose,
        onVerboseLine,
        onProgress,
        onWarning,
        signalContext,
      });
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
          AWAITING_PR_APPROVAL: "prRework",
        };
        const gate = gateMap[failedState];
        const latestGauntlet =
          failedState === "GAUNTLET"
            ? readLatestJsonArtifact(questDir, "gauntlet-report-")
            : null;
        const isNonCodeGauntletBlock =
          failedState === "GAUNTLET" &&
          (latestGauntlet?.preflightOk === false || latestGauntlet?.failureKind === "timeout");
        const isNonCapPrApprovalBlock =
          failedState === "AWAITING_PR_APPROVAL" &&
          NON_CAP_PR_BLOCK_CODES.has(state.escalation?.code);
        const explicitGrant = grantRetries !== undefined;
        let grantAmount = 0;

        if (explicitGrant) {
          const parsedGrant = Number(grantRetries);
          if (!Number.isInteger(parsedGrant) || parsedGrant <= 0) {
            throw createCodeError(`--grant-retries must be a positive integer, got: ${String(grantRetries)}`, "INVALID_ARGUMENT");
          }
          grantAmount = parsedGrant;
        } else if (
          !isNonCodeGauntletBlock &&
          !isNonCapPrApprovalBlock &&
          gate &&
          !hasRetryBudget(state, manifest, gate)
        ) {
          grantAmount = 1;
        } else if (
          !isNonCodeGauntletBlock &&
          !isNonCapPrApprovalBlock &&
          (failedState === "GAUNTLET" ||
            failedState === "PALADIN" ||
            failedState === "AWAITING_PR_APPROVAL") &&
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
              prRework: 0,
              artificerAttempts: 0,
            };
          }
          state.grantedRetries[gate] = (state.grantedRetries[gate] ?? 0) + grantAmount;
          if (
            failedState === "GAUNTLET" ||
            failedState === "PALADIN" ||
            failedState === "AWAITING_PR_APPROVAL"
          ) {
            state.grantedRetries.artificerAttempts =
              (state.grantedRetries.artificerAttempts ?? 0) + grantAmount;
          }
        }

        if (failedState === "GAUNTLET") {
          if (
            !isNonCodeGauntletBlock &&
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

    if (EXECUTION_SANDBOX_STATES.has(resumeTarget)) {
      assertSandboxReadyForAdapter(effective, state.adapter, localConfig);
    }

    const prevStateBeforeResume = state.state;
    const { feedback: initialFeedback, hasCodeFeedback: initialHasCodeFeedback } =
      reconstructFeedback(questDir, state, { prevState: prevStateBeforeResume });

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
    await persistState(state);

    if (resumeTarget === "AWAITING_PR_APPROVAL") {
      return await handleAwaitingPrApproval({
        guildRoot,
        questDir,
        questId,
        repoSlug,
        repoPath: mainRepoPath,
        state,
        manifest,
        localConfig,
        effective,
        gh,
        ghOpts,
        gitOpts,
        secretValues,
        persistState,
        recordEvent,
        commentsEnabled,
        sleepFn,
        verbose,
        onVerboseLine,
        onProgress,
        onWarning,
        signalContext,
      });
    }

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
      return await withAnalyzeWorktree(
        {
          guildRoot,
          repoSlug,
          mainRepoPath,
          baseBranch: state.baseBranch,
          questId,
          checkoutMode,
          requireCleanInPlace: true,
          gitOpts,
          signalContext,
        },
        async (analyzeRepoPath) => {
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
          await ensureFreshContextPack(
            questDir,
            analyzeRepoPath,
            manifest,
            state.issueSnapshot,
            secretValues
          );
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
            repoPath: analyzeRepoPath,
            mainRepoPath,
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
            signalContext,
          });
        }
      );
    }

    if (resumeTarget === "DESIGNING") {
      return await withAnalyzeWorktree(
        {
          guildRoot,
          repoSlug,
          mainRepoPath,
          baseBranch: state.baseBranch,
          questId,
          checkoutMode,
          requireCleanInPlace: true,
          gitOpts,
          signalContext,
        },
        async (analyzeRepoPath) => {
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
          await ensureFreshContextPack(
            questDir,
            analyzeRepoPath,
            manifest,
            state.issueSnapshot,
            secretValues
          );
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
            repoPath: analyzeRepoPath,
            mainRepoPath,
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
            signalContext,
          });
        }
      );
    }

    let executionRepoPath = mainRepoPath;
    let composeContext = null;

    if (checkoutMode === "worktree") {
      await cleanupQuestWorktrees(guildRoot, mainRepoPath, questId, gitOpts, {
        excludePaths: [state.worktree?.path].filter(Boolean),
        repoSlug,
      });

      const worktreePath =
        state.worktree?.path ||
        resolveQuestWorktreePath(
          guildRoot,
          effective,
          repoSlug,
          state.issueSnapshot.number,
          questId
        );

      if (!fs.existsSync(worktreePath)) {
        let lease = null;
        let composeIdentity = null;
        await withRepoGitLock(guildRoot, repoSlug, async () => {
          await pruneWorktrees(mainRepoPath, gitOpts);
          const otherWt = await findWorktreeForBranch(mainRepoPath, state.branchName, gitOpts);
          if (otherWt) {
            throw createCodeError(
              `Cannot resume ${resumeTarget}: branch "${state.branchName}" is already checked out at "${otherWt.path}".`,
              "BRANCH_CHECKED_OUT_ELSEWHERE",
              { branchName: state.branchName, existingWorktreePath: otherWt.path }
            );
          }

          const branchSha = await getBranchHeadSha(mainRepoPath, state.branchName, gitOpts);
          const expectedSha = state.publishing?.squashedSha || state.lastCheckpointSha;
          if (!branchSha || (expectedSha && branchSha !== expectedSha)) {
            throw createCodeError(
              `Cannot resume ${resumeTarget}: worktree "${worktreePath}" is missing and branch "${state.branchName}" is at ${branchSha ?? "missing"} (expected ${expectedSha ?? "unknown"}).`,
              "WORKTREE_MISSING",
              { worktreePath, branchName: state.branchName, expectedSha, actualSha: branchSha }
            );
          }

          lease = await acquireWorktreeLease(guildRoot, repoSlug, {
            questId,
            branchName: state.branchName,
            worktreePath,
            maxSlots: effective.worktree.maxSlots,
          });
          composeIdentity = computeWorktreeComposeIdentity({
            repoSlug,
            issueNumber: state.issueSnapshot.number,
            questId,
            slot: lease.slot,
            dockerComposeConfig: effective.worktree.dockerCompose,
          });
          if (composeIdentity) {
            lease = await acquireWorktreeLease(guildRoot, repoSlug, {
              questId,
              branchName: state.branchName,
              worktreePath,
              composeProject: composeIdentity.projectName,
              portEnv: composeIdentity.portEnv,
              maxSlots: effective.worktree.maxSlots,
              update: true,
            });
          }

          await createWorktree(mainRepoPath, worktreePath, state.branchName, {
            ...gitOpts,
            existingBranch: true,
            branchName: state.branchName,
          });
        });

        state.worktree = {
          path: worktreePath,
          slot: lease.slot,
          composeProject: composeIdentity?.projectName ?? null,
          portEnv: composeIdentity?.portEnv ?? {},
          createdAt: state.worktree?.createdAt ?? new Date().toISOString(),
          removedAt: null,
          composeTornDownAt: null,
        };
        await persistState(state);
      } else {
        let lease = await acquireWorktreeLease(guildRoot, repoSlug, {
          questId,
          branchName: state.branchName,
          worktreePath,
          maxSlots: effective.worktree.maxSlots,
        });
        const composeIdentity = computeWorktreeComposeIdentity({
          repoSlug,
          issueNumber: state.issueSnapshot.number,
          questId,
          slot: lease.slot,
          dockerComposeConfig: effective.worktree.dockerCompose,
        });
        if (composeIdentity) {
          lease = await acquireWorktreeLease(guildRoot, repoSlug, {
            questId,
            branchName: state.branchName,
            worktreePath,
            composeProject: composeIdentity.projectName,
            portEnv: composeIdentity.portEnv,
            maxSlots: effective.worktree.maxSlots,
            update: true,
          });
        }
        const nextComposeProject = composeIdentity?.projectName ?? null;
        const nextPortEnv = composeIdentity?.portEnv ?? {};
        const worktreeMetaChanged =
          !state.worktree ||
          state.worktree.path !== worktreePath ||
          state.worktree.slot !== lease.slot ||
          state.worktree.composeProject !== nextComposeProject ||
          JSON.stringify(state.worktree.portEnv ?? {}) !== JSON.stringify(nextPortEnv) ||
          state.worktree.removedAt !== null;
        if (worktreeMetaChanged) {
          state.worktree = {
            path: worktreePath,
            slot: lease.slot,
            composeProject: nextComposeProject,
            portEnv: nextPortEnv,
            createdAt: state.worktree?.createdAt ?? new Date().toISOString(),
            removedAt: null,
            composeTornDownAt: null,
          };
          await persistState(state);
        }
      }

      composeContext = prepareWorktreeComposeContext({
        guildRoot,
        worktreePath,
        questId,
        repoSlug,
        issueNumber: state.issueSnapshot.number,
        slot: state.worktree.slot,
        dockerComposeConfig: effective.worktree.dockerCompose,
      });
      executionRepoPath = worktreePath;
    } else {
      acquireCheckoutLease(guildRoot, repoSlug, {
        questId,
        repoSlug,
        branchName: state.branchName,
      });

      await cleanupQuestWorktrees(guildRoot, mainRepoPath, questId, gitOpts);
    }

    const currentBranch = await getCurrentBranch(executionRepoPath, gitOpts);
    if (currentBranch !== state.branchName) {
      throw createCodeError(
        `Cannot resume ${resumeTarget}: expected branch "${state.branchName}", found "${currentBranch}".`,
        "BRANCH_MISMATCH"
      );
    }

    if (resumeTarget === "PR_PUBLISHING") {
      ensurePublishingState(state);
      ensurePrState(state);
      const isPrRework = Boolean(
        (state.publishing.prNumber || state.pr?.number) && state.publishing.squashBaseSha
      );
      const squashParentSha = state.publishing.squashBaseSha || state.baseSha;
      let headSha = await getHeadSha(executionRepoPath, gitOpts);
      let rollbackTarget = state.publishing.squashedSha || state.lastCheckpointSha;

      if (state.publishing.squashedSha) {
        if (headSha !== state.publishing.squashedSha) {
          throw createCodeError(
            `Cannot resume PR_PUBLISHING: expected HEAD ${state.publishing.squashedSha}, found ${headSha}.`,
            "HEAD_MISMATCH"
          );
        }
      } else if (headSha !== state.lastCheckpointSha) {
        if (!isPrRework) {
          const adoptedHookSha = await adoptUnpersistedHandoffCommitIfPresent({
            repoPath: executionRepoPath,
            questDir,
            state,
            gitOpts,
            persistState,
            recordEvent,
          });
          if (adoptedHookSha) {
            rollbackTarget = adoptedHookSha;
            headSha = adoptedHookSha;
          }
        }

        if (headSha !== state.lastCheckpointSha) {
          const adopted = await detectUnpersistedSquash(
            executionRepoPath,
            squashParentSha,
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
          headSha = adopted;
          await persistState(state);
          await recordEvent({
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
      }

      try {
        await assertCleanWorkingTree(executionRepoPath, gitOpts);
      } catch (err) {
        if (err?.code === "DIRTY_WORKING_TREE") {
          const archiveDir = path.join(questDir, "artifacts", `aborted-PR_PUBLISHING-crash-${Date.now()}`);
          const preIgnored = await snapshotIgnoredFiles(executionRepoPath, gitOpts);
          await archiveAndRollback(executionRepoPath, rollbackTarget, archiveDir, preIgnored, gitOpts);
        } else {
          throw err;
        }
      }
    } else {
      const headSha = await getHeadSha(executionRepoPath, gitOpts);
      if (headSha !== state.lastCheckpointSha) {
        let adoptedWaveSha = null;
        if (resumeTarget === "IMPLEMENTING" && Number.isInteger(state.artificer?.activeAttempt)) {
          const activeAttempt = state.artificer.activeAttempt;
          const wavesObj = state.artificer.waves ?? {};
          const totalWaves = Number.isInteger(state.artificer.totalWaves)
            ? state.artificer.totalWaves
            : Math.max(1, Object.keys(wavesObj).length);
          let nextWaveIndex = 1;
          for (let wIdx = 1; wIdx <= totalWaves; wIdx += 1) {
            const rec = wavesObj[String(wIdx)];
            if (!rec || (rec.status !== "completed" && rec.status !== "noop")) {
              nextWaveIndex = wIdx;
              break;
            }
          }

          adoptedWaveSha = await detectUnpersistedWaveCheckpoint(
            executionRepoPath,
            state.lastCheckpointSha,
            activeAttempt,
            nextWaveIndex,
            gitOpts
          );

          if (adoptedWaveSha) {
            const prevSha = state.lastCheckpointSha;
            const waveKey = String(nextWaveIndex);
            const existingRec = wavesObj[waveKey] ?? {};
            let waveName = existingRec.name ?? `wave-${nextWaveIndex}`;
            let waveKind = existingRec.kind ?? "parallel";
            if (!existingRec.name && state.artificer.planPath) {
              try {
                const planObj = JSON.parse(
                  fs.readFileSync(path.join(questDir, state.artificer.planPath), "utf8")
                );
                const planWave = planObj?.waves?.find((pw) => pw.index === nextWaveIndex);
                if (planWave) {
                  waveName = planWave.name ?? waveName;
                  waveKind = planWave.kind ?? waveKind;
                }
              } catch {
                // Best-effort plan lookup for adopted wave metadata
              }
            }

            const wavePatchRel = `artifacts/attempt-${activeAttempt}-wave-${nextWaveIndex}.patch`;
            const wavePatchAbs = path.join(questDir, wavePatchRel);
            await writeRangePatch(executionRepoPath, prevSha, adoptedWaveSha, wavePatchAbs, gitOpts);
            const wavePatchSha256 = computeSha256(wavePatchAbs);
            const filesChanged = await listChangedFiles(
              executionRepoPath,
              prevSha,
              adoptedWaveSha,
              gitOpts
            );

            state.lastCheckpointSha = adoptedWaveSha;
            if (!state.artificer.waves || typeof state.artificer.waves !== "object") {
              state.artificer.waves = {};
            }
            state.artificer.waves[waveKey] = {
              index: nextWaveIndex,
              name: waveName,
              kind: waveKind,
              status: "completed",
              baseSha: prevSha,
              checkpointSha: adoptedWaveSha,
              patchPath: wavePatchRel,
              patchSha256: wavePatchSha256,
              filesChanged,
              completedAt: new Date().toISOString(),
              tasks: existingRec.tasks ?? {},
            };
            await persistState(state);
            await recordEvent({
              questId,
              eventType: "wave_checkpointed",
              fromState: "IMPLEMENTING",
              toState: "IMPLEMENTING",
              actor: "guild",
              adapter: null,
              attempt: activeAttempt,
              waveIndex: nextWaveIndex,
              waveTotal: totalWaves,
              waveName,
              waveKind,
              status: "ok",
              filesChanged,
              durationMs: 0,
              gitShaBefore: prevSha,
              gitShaAfter: adoptedWaveSha,
              summary: `Adopted unpersisted wave ${nextWaveIndex} checkpoint ${adoptedWaveSha.slice(0, 7)}`,
              artifactRefs: [
                {
                  name: `attempt_${activeAttempt}_wave_${nextWaveIndex}_patch`,
                  path: wavePatchRel,
                  sha256: wavePatchSha256,
                },
              ],
            });
          }
        }

        if (!adoptedWaveSha) {
          throw createCodeError(
            `Cannot resume ${resumeTarget}: expected HEAD ${state.lastCheckpointSha}, found ${headSha}.`,
            "HEAD_MISMATCH"
          );
        }
      }
      try {
        await assertCleanWorkingTree(executionRepoPath, gitOpts);
      } catch (err) {
        if (err?.code === "DIRTY_WORKING_TREE") {
          const archiveDir = path.join(questDir, "artifacts", `aborted-${resumeTarget}-crash-${Date.now()}`);
          const preIgnored = await snapshotIgnoredFiles(executionRepoPath, gitOpts);
          await archiveAndRollback(executionRepoPath, state.lastCheckpointSha, archiveDir, preIgnored, gitOpts);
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
      cliModel: effective.cliModel,
      cliEffort: effective.cliEffort,
      workerModel: effective.artificerParallel?.workerModel,
      workerEffort: effective.artificerParallel?.workerEffort,
      sandboxConfig: effective.artificerSandbox,
      secretValues,
      verbose,
      sleepFn,
      onVerboseLine,
      onProgress,
      onUsageRecorded: createUsageRecorder(state, persistState),
      onRateLimitUsageEvent: createRateLimitEventRecorder(state, recordEvent),
      signalContext,
    });

    return await runExecutionLoop({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      effective,
      repoPath: executionRepoPath,
      mainRepoPath,
      composeContext,
      secretValues,
      persistState,
      recordEvent,
      invokeAdapter,
      gitOpts,
      ghOpts,
      gh,
      commentsEnabled,
      initialFeedback,
      initialHasCodeFeedback,
      verbose,
      onVerboseLine,
      onProgress,
      onWarning,
      signalContext,
    });
  } finally {
    procLock.release();
  }
}

/**
 * Aborts a quest, archiving and rolling back active checkout edits only if this quest
 * holds `active-checkout.json` (skipping repo Git mutations in pre-branch/post-PR states).
 * @param {Record<string, any>} params
 * @returns {Promise<import("../core/types.mjs").QuestActionResult>}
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
  dockerExec = null,
}) {
  const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
  const state = readState(questDir);

  const resolved = resolveConfig({
    guildRoot,
    repoArg: repoArg ?? repoSlug,
    configArg,
    cliOverrides: {
      adapter: state.adapter,
      ...(state.cliModel ? { model: state.cliModel } : {}),
      ...(state.cliEffort ? { effort: state.cliEffort } : {}),
      withPaladin: state.paladinEnabled,
      withIllusionist: Boolean(state.illusionistEnabled),
      lenses: state.lenses,
    },
  });
  const mainRepoPath = repoPathOverride ?? resolved.repoPath;
  const { effective } = resolved;
  const checkoutMode = state.checkoutMode === "worktree" ? "worktree" : "in_place";

  const procLock = await acquireQuestLock(
    guildRoot,
    repoSlug,
    canonicalizePath(mainRepoPath),
    questId,
    questDir,
    checkoutMode
  );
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

    const skipGitStates = new Set([
      "INIT",
      "ANALYZING",
      "DESIGNING",
      "AWAITING_SPEC_APPROVAL",
      "AWAITING_PR_APPROVAL",
    ]);

    let gitShaAfter = state.lastCheckpointSha || state.baseSha || null;

    if (checkoutMode === "worktree") {
      await cleanupDockerContainers(questId, {
        ...(dockerExec ? { exec: dockerExec } : {}),
        includeStopped: true,
      }).catch(() => {});

      if (mainRepoPath && fs.existsSync(mainRepoPath)) {
        await cleanupQuestWorktrees(guildRoot, mainRepoPath, questId, gitOpts, {
          excludePaths: [state.worktree?.path].filter(Boolean),
          repoSlug,
        });
      }

      const wtPath = state.worktree?.path;
      if (!skipGitStates.has(prevState) && wtPath && fs.existsSync(wtPath)) {
        const hasPushedPrCommit = Boolean(
          state.publishing?.squashBaseSha ||
            state.pr?.headSha ||
            (state.pr?.number && state.publishing?.pushedSha)
        );
        const safeToBaseSha = hasPushedPrCommit
          ? (state.publishing?.squashBaseSha ||
              state.pr?.headSha ||
              state.publishing?.pushedSha ||
              state.lastCheckpointSha ||
              state.baseSha)
          : (state.baseSha || state.lastCheckpointSha);
        const targetSha = toBase
          ? safeToBaseSha
          : (state.lastCheckpointSha || state.baseSha);
        if (targetSha) {
          const archiveDir = path.join(questDir, "artifacts", `aborted-${prevState}-${Date.now()}`);
          const preIgnored = await snapshotIgnoredFiles(wtPath, gitOpts);
          await archiveAndRollback(wtPath, targetSha, archiveDir, preIgnored, gitOpts);
          gitShaAfter = targetSha;
        }
      }

      if (state.worktree?.path && state.worktree.removedAt === null) {
        await teardownQuestWorktree({
          guildRoot,
          mainRepoPath,
          state,
          effective,
          gitOpts,
          manualKeepWorktree: effective?.worktree?.cleanupOn === "manual",
          onWarning: verboseCb,
          dockerExec,
          skipContainerCleanup: true,
        });
      } else {
        if (
          effective?.worktree?.cleanupOn !== "manual" ||
          effective?.worktree?.dockerCompose?.teardownOnCleanup !== false ||
          !state.worktree?.composeProject
        ) {
          await releaseWorktreeLease(guildRoot, repoSlug, questId);
        }
      }
    } else {
      const activeCheckout = readCheckoutLease(guildRoot, repoSlug);

      await cleanupDockerContainers(questId, {
        ...(dockerExec ? { exec: dockerExec } : {}),
        includeStopped: true,
      }).catch(() => {});

      if (mainRepoPath && fs.existsSync(mainRepoPath)) {
        await cleanupQuestWorktrees(guildRoot, mainRepoPath, questId, gitOpts);
      }

      if (!skipGitStates.has(prevState) && activeCheckout?.questId === questId) {
        const hasPushedPrCommit = Boolean(
          state.publishing?.squashBaseSha ||
            state.pr?.headSha ||
            (state.pr?.number && state.publishing?.pushedSha)
        );
        const safeToBaseSha = hasPushedPrCommit
          ? (state.publishing?.squashBaseSha ||
              state.pr?.headSha ||
              state.publishing?.pushedSha ||
              state.lastCheckpointSha ||
              state.baseSha)
          : (state.baseSha || state.lastCheckpointSha);
        const targetSha = toBase
          ? safeToBaseSha
          : (state.lastCheckpointSha || state.baseSha);
        if (targetSha) {
          const archiveDir = path.join(questDir, "artifacts", `aborted-${prevState}-${Date.now()}`);
          const preIgnored = await snapshotIgnoredFiles(mainRepoPath, gitOpts);
          await archiveAndRollback(mainRepoPath, targetSha, archiveDir, preIgnored, gitOpts);
          gitShaAfter = targetSha;
        }
        if (toBase && state.baseBranch) {
          const switched = await switchBranch(mainRepoPath, state.baseBranch, gitOpts);
          gitShaAfter = switched.headSha;
        }
      }

      if (activeCheckout?.questId === questId) {
        releaseCheckoutLease(guildRoot, repoSlug, questId);
      }
    }

    state.state = "ABORTED";
    state.interruptedState = null;
    await persistState(state);
    await recordEvent({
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
