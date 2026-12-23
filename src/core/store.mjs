// @ts-check
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { redact } from "./redactor.mjs";
import { createEmptyTokenUsage } from "./usage.mjs";
import { DEFAULT_GOLDFISH_CONCURRENCY, isValidGoldfishConcurrency } from "./validators.mjs";

const execFileAsync = promisify(execFile);

export const EVENT_TYPES = Object.freeze([
  "quest_started",
  "substep_completed",
  "goldfish_completed",
  "spec_ready",
  "spec_revised",
  "illusionist_completed",
  "spec_approved",
  "attempt_started",
  "wave_plan_ready",
  "wave_started",
  "worker_completed",
  "wave_checkpointed",
  "attempt_checkpointed",
  "gauntlet_passed",
  "gauntlet_failed",
  "paladin_reviewed",
  "handoff_hooks_applied",
  "pr_squashed",
  "pr_pushed",
  "pr_opened",
  "pr_feedback_received",
  "pr_updated",
  "quest_paused",
  "quest_blocked",
  "quest_terminal",
  "invocation_failed",
  "bard_completed",
]);

const EVENT_TYPE_SET = new Set(EVENT_TYPES);
const NTFS_RETRY_CODES = new Set(["EPERM", "EBUSY"]);
const NTFS_RETRY_DELAYS_MS = [25, 50, 100, 200, 400];
const LOCK_START_TIME_TOLERANCE_MS = 2000;
const questStoreLocks = new Map();

function canonicalizeQuestDirKey(questDir) {
  const resolved = path.resolve(questDir).replace(/\\/g, "/");
  const trimmed = resolved.length > 3 ? resolved.replace(/\/+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Serializes asynchronous quest-store operations strictly FIFO per `questDir`.
 * Non-reentrant: callers must NOT invoke `withQuestStoreLock`, `writeStateSerialized`,
 * or `appendEventSerialized` from inside another `withQuestStoreLock` callback.
 */
export function withQuestStoreLock(questDir, fn) {
  if (typeof questDir !== "string" || questDir.trim().length === 0) {
    return Promise.reject(new Error("withQuestStoreLock requires a non-empty questDir"));
  }
  if (typeof fn !== "function") {
    return Promise.reject(new TypeError("withQuestStoreLock requires a callback function"));
  }
  const key = canonicalizeQuestDirKey(questDir);
  const previous = questStoreLocks.get(key) ?? Promise.resolve();
  const resultPromise = previous.then(() => fn());
  const tail = resultPromise.then(
    () => undefined,
    () => undefined
  );
  questStoreLocks.set(key, tail);
  tail.finally(() => {
    if (questStoreLocks.get(key) === tail) {
      questStoreLocks.delete(key);
    }
  });
  return resultPromise;
}

let cachedSelfStartedAtUtc = null;
let cachedSelfStartedAtPromise = null;

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * @param {string} message
 * @param {string} code
 * @param {Record<string, any>} [extra]
 * @returns {import("./types.mjs").GuildError}
 */
function createStoreError(message, code, extra = {}) {
  const err = /** @type {import("./types.mjs").GuildError} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sleepAsync(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** @param {Date | string | number} [now] */
function toIsoString(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date value: ${String(now)}`);
  }
  return date.toISOString();
}

function atomicWriteFileSync(targetPath, content, options = {}) {
  const renameFn = options.renameSync ?? fs.renameSync;
  const sleepFn = options.sleepSync ?? sleepSync;
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
  );

  try {
    fs.writeFileSync(tmpPath, content, typeof content === "string" ? "utf8" : undefined);

    for (let attempt = 0; ; attempt += 1) {
      try {
        renameFn(tmpPath, targetPath);
        return;
      } catch (err) {
        if (!NTFS_RETRY_CODES.has(err?.code) || attempt >= NTFS_RETRY_DELAYS_MS.length) {
          throw err;
        }
        sleepFn(NTFS_RETRY_DELAYS_MS[attempt]);
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup of temp file
    }
  }
}

function redactValue(value, secretValues) {
  if (typeof value === "string") {
    return redact(value, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secretValues));
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, secretValues);
    }
    return out;
  }
  return value;
}

/**
 * Compute SHA-256 hex digest of a string or Buffer.
 * @param {string | Buffer} str
 * @returns {string}
 */
export function computeStringSha256(str) {
  const hash = crypto.createHash("sha256");
  if (Buffer.isBuffer(str)) {
    hash.update(str);
  } else {
    hash.update(String(str), "utf8");
  }
  return hash.digest("hex");
}

/**
 * Compute SHA-256 hex digest of a file on disk.
 * @param {string} filePath
 * @returns {string}
 */
export function computeSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Generate a unique quest ID: <repoSlug>-issue-<N>-<YYYYMMDD-HHMMSS>-<4hex>.
 * @param {string} repoSlug
 * @param {number | string} issueNumber
 * @param {Date | string | number} [now]
 * @returns {string}
 */
export function generateQuestId(repoSlug, issueNumber, now = new Date()) {
  if (typeof repoSlug !== "string" || repoSlug.trim().length === 0) {
    throw new Error("repoSlug must be a non-empty string");
  }
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`issueNumber must be a positive integer, got: ${String(issueNumber)}`);
  }
  const d = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date passed to generateQuestId: ${String(now)}`);
  }

  const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const hex = crypto.randomBytes(2).toString("hex");

  return `${repoSlug}-issue-${num}-${yyyy}${mm}${dd}-${hh}${min}${ss}-${hex}`;
}

/**
 * Resolve all canonical paths for a quest within the Guild store.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {number | string} issueNumber
 * @param {string} questId
 * @returns {import("./types.mjs").QuestPaths & { repoStoreDir: string }}
 */
export function getQuestPaths(guildRoot, repoSlug, issueNumber, questId) {
  if (!guildRoot || !repoSlug || !issueNumber || !questId) {
    throw new Error("guildRoot, repoSlug, issueNumber, and questId are required");
  }
  const repoStoreDir = path.join(guildRoot, "quests", repoSlug);
  const questDir = path.join(repoStoreDir, `issue-${issueNumber}`, questId);
  return {
    repoStoreDir,
    questDir,
    artifactsDir: path.join(questDir, "artifacts"),
    logsDir: path.join(questDir, "logs"),
    draftsDir: path.join(questDir, "drafts"),
    statePath: path.join(questDir, "state.json"),
    eventsPath: path.join(questDir, "events.jsonl"),
  };
}

/**
 * Create the initial v1 state.json object for a new quest.
 * @param {{
 *   questId: string,
 *   repoSlug: string,
 *   adapter?: string | null,
 *   model?: string | null,
 *   effort?: string | null,
 *   cliModel?: string | null,
 *   cliEffort?: string | null,
 *   artificerParallel?: Record<string, any> | null,
 *   artificerSandbox?: import("./types.mjs").ArtificerSandboxState | null,
 *   checkoutMode?: string,
 *   paladinEnabled?: boolean,
 *   illusionistEnabled?: boolean,
 *   lenses?: string[],
 *   goldfishConcurrency?: number,
 *   baseBranch: string,
 *   branchName: string,
 *   issueSnapshot: Partial<import("./types.mjs").IssueSnapshot> & { number: number },
 *   issueBodySha256?: string,
 *   now?: Date | string | number,
 * }} params
 * @returns {import("./types.mjs").QuestState}
 */
export function createInitialState({
  questId,
  repoSlug,
  adapter = null,
  model = null,
  effort = null,
  cliModel = null,
  cliEffort = null,
  artificerParallel = null,
  artificerSandbox = null,
  checkoutMode = "in_place",
  paladinEnabled = false,
  illusionistEnabled = false,
  lenses = [],
  goldfishConcurrency = DEFAULT_GOLDFISH_CONCURRENCY,
  baseBranch,
  branchName,
  issueSnapshot,
  issueBodySha256,
  now = new Date(),
}) {
  if (!questId || !repoSlug || !baseBranch || !branchName || !issueSnapshot) {
    throw new Error(
      "createInitialState requires questId, repoSlug, baseBranch, branchName, and issueSnapshot"
    );
  }
  const isoNow = toIsoString(now);
  const normalizedBody = issueSnapshot.body ?? "";

  return {
    schemaVersion: 1,
    questId,
    repoSlug,
    state: "INIT",
    interruptedState: null,
    checkoutMode: checkoutMode === "worktree" ? "worktree" : "in_place",
    worktree: null,
    adapter: adapter ?? null,
    model: model ?? null,
    effort: effort ?? null,
    cliModel: cliModel ?? null,
    cliEffort: cliEffort ?? null,
    artificerParallel: artificerParallel ? { ...artificerParallel } : null,
    artificerSandbox: artificerSandbox
      ? {
          enabled: Boolean(artificerSandbox.enabled),
          image:
            typeof artificerSandbox.image === "string" && artificerSandbox.image.trim().length > 0
              ? artificerSandbox.image.trim()
              : null,
        }
      : null,
    artificer: null,
    paladinEnabled: Boolean(paladinEnabled),
    illusionistEnabled: Boolean(illusionistEnabled),
    lenses: Array.isArray(lenses) ? [...lenses] : [],
    goldfishConcurrency: isValidGoldfishConcurrency(goldfishConcurrency)
      ? goldfishConcurrency
      : DEFAULT_GOLDFISH_CONCURRENCY,
    baseBranch,
    branchName,
    issueSnapshot: {
      number: issueSnapshot.number,
      title: issueSnapshot.title ?? "",
      body: normalizedBody,
      labels: Array.isArray(issueSnapshot.labels) ? [...issueSnapshot.labels] : [],
      state: issueSnapshot.state ?? "OPEN",
      url: issueSnapshot.url ?? "",
    },
    issueBodySha256: issueBodySha256 ?? computeStringSha256(normalizedBody),
    baseSha: null,
    lastCheckpointSha: null,
    specRevision: 1,
    substeps: {},
    postedComments: {},
    checkpoint1: {
      specSha256: null,
      manualDiffPath: null,
      designSha256: null,
      designManualDiffPath: null,
      approvedAt: null,
    },
    retryCounts: {
      spec: 0,
      illusionist: 0,
      gauntlet: 0,
      paladin: 0,
      prRework: 0,
      artificerAttempts: 0,
    },
    grantedRetries: {
      spec: 0,
      illusionist: 0,
      gauntlet: 0,
      paladin: 0,
      prRework: 0,
      artificerAttempts: 0,
    },
    publishing: {
      handoffHooksApplied: false,
      handoffHooksSha: null,
      squashBaseSha: null,
      expectedRemoteSha: null,
      squashedSha: null,
      pushedSha: null,
      prNumber: null,
      prUrl: null,
    },
    escalation: {
      reason: null,
      failedState: null,
      summary: null,
      archiveDir: null,
      occurredAt: null,
    },
    pr: {
      number: null,
      url: null,
      state: null,
      headSha: null,
      reviewDecision: null,
      reworkRound: 0,
      reworkStartAttempt: null,
      processedReviewIds: [],
      pendingReviewIds: [],
      lastFeedbackSha256: null,
      lastSyncedAt: null,
    },
    tokenUsage: createEmptyTokenUsage(),
    createdAt: isoNow,
    updatedAt: isoNow,
  };
}

/**
 * Initialize quest directories, state.json, and empty events.jsonl.
 * @param {string} guildRoot
 * @param {import("./types.mjs").QuestState} initialState
 * @returns {{ questDir: string, statePath: string, eventsPath: string, state: import("./types.mjs").QuestState }}
 */
export function initQuestStore(guildRoot, initialState) {
  if (!initialState?.questId || !initialState?.repoSlug || !initialState?.issueSnapshot?.number) {
    throw new Error("initialState must include questId, repoSlug, and issueSnapshot.number");
  }
  const paths = getQuestPaths(
    guildRoot,
    initialState.repoSlug,
    initialState.issueSnapshot.number,
    initialState.questId
  );

  if (fs.existsSync(paths.statePath)) {
    throw new Error(`Quest store already exists at ${paths.questDir}`);
  }

  fs.mkdirSync(paths.questDir, { recursive: true });
  fs.mkdirSync(paths.artifactsDir, { recursive: true });
  fs.mkdirSync(paths.logsDir, { recursive: true });
  fs.mkdirSync(paths.draftsDir, { recursive: true });

  writeState(paths.questDir, initialState);
  repairChronicle(paths.questDir);

  return {
    questDir: paths.questDir,
    statePath: paths.statePath,
    eventsPath: paths.eventsPath,
    state: initialState,
  };
}

/**
 * Scan the-guild/quests/ for a matching questId directory.
 * @param {string} guildRoot
 * @param {string} questId
 */
export function findQuestDir(guildRoot, questId) {
  if (typeof questId !== "string" || questId.trim().length === 0) {
    throw new Error("questId must be a non-empty string");
  }
  const questsRoot = path.join(guildRoot, "quests");
  if (!fs.existsSync(questsRoot)) {
    throw new Error(`Quest not found: ${questId}`);
  }

  const matches = [];
  for (const repoEntry of fs.readdirSync(questsRoot, { withFileTypes: true })) {
    if (!repoEntry.isDirectory()) continue;
    const repoDir = path.join(questsRoot, repoEntry.name);

    for (const issueEntry of fs.readdirSync(repoDir, { withFileTypes: true })) {
      if (!issueEntry.isDirectory()) continue;
      const issueDir = path.join(repoDir, issueEntry.name);

      for (const questEntry of fs.readdirSync(issueDir, { withFileTypes: true })) {
        if (!questEntry.isDirectory() || questEntry.name !== questId) continue;
        const questDir = path.join(issueDir, questEntry.name);
        matches.push({
          questDir,
          repoSlug: repoEntry.name,
          statePath: path.join(questDir, "state.json"),
          eventsPath: path.join(questDir, "events.jsonl"),
        });
      }
    }
  }

  if (matches.length === 0) {
    throw new Error(`Quest not found: ${questId}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous questId "${questId}": found ${matches.length} matching directories (${matches.map((m) => m.questDir).join(", ")})`
    );
  }
  return matches[0];
}

/**
 * List all quests stored under the-guild/quests/.
 * @param {string} guildRoot
 * @returns {Array<{ questId: string, repoSlug: string, state: string, updatedAt: string, questDir: string, totalGold: number, goldEstimated: boolean }>}
 */
export function listQuests(guildRoot) {
  const questsRoot = path.join(guildRoot, "quests");
  if (!fs.existsSync(questsRoot)) {
    return [];
  }

  const results = [];
  for (const repoEntry of fs.readdirSync(questsRoot, { withFileTypes: true })) {
    if (!repoEntry.isDirectory()) continue;
    const repoDir = path.join(questsRoot, repoEntry.name);

    for (const issueEntry of fs.readdirSync(repoDir, { withFileTypes: true })) {
      if (!issueEntry.isDirectory()) continue;
      const issueDir = path.join(repoDir, issueEntry.name);

      for (const questEntry of fs.readdirSync(issueDir, { withFileTypes: true })) {
        if (!questEntry.isDirectory()) continue;
        const questDir = path.join(issueDir, questEntry.name);
        const statePath = path.join(questDir, "state.json");
        if (!fs.existsSync(statePath)) continue;

        let parsed;
        try {
          parsed = readState(questDir);
        } catch {
          continue;
        }
        results.push({
          questId: parsed.questId ?? questEntry.name,
          repoSlug: parsed.repoSlug ?? repoEntry.name,
          state: parsed.state,
          updatedAt: parsed.updatedAt ?? fs.statSync(statePath).mtime.toISOString(),
          questDir,
          totalGold: parsed.tokenUsage?.totals?.totalTokens ?? 0,
          goldEstimated:
            (parsed.tokenUsage?.totals?.calls ?? 0) > 0 &&
            (parsed.tokenUsage?.totals?.estimatedCalls ?? 0) > 0,
        });
      }
    }
  }

  results.sort((a, b) => {
    const tA = Date.parse(a.updatedAt) || 0;
    const tB = Date.parse(b.updatedAt) || 0;
    if (tB !== tA) return tB - tA;
    return String(a.questId).localeCompare(String(b.questId));
  });

  return results;
}

/**
 * Read and parse state.json from a quest directory.
 * @param {string} questDir
 * @returns {import("./types.mjs").QuestState}
 */
export function readState(questDir) {
  const statePath = path.join(questDir, "state.json");
  const raw = fs.readFileSync(statePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid state.json in ${questDir}: expected JSON object`);
  }
  return parsed;
}

/**
 * Atomically write state.json with NTFS EPERM/EBUSY rename retries.
 * @param {string} questDir
 * @param {import("./types.mjs").QuestState} state
 * @param {object} [options]
 */
export function writeState(questDir, state, options = {}) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("state must be a non-null object");
  }
  const statePath = path.join(questDir, "state.json");
  const payload = JSON.stringify(state, null, 2) + "\n";
  atomicWriteFileSync(statePath, payload, options);
}

/**
 * Concurrency-safe serialized state persistence backed by `withQuestStoreLock`.
 * Accepts either a full state object or an updater function `(currentState) => nextState`.
 * @param {string} questDir
 * @param {import("./types.mjs").QuestState | ((current: import("./types.mjs").QuestState) => import("./types.mjs").QuestState | void | Promise<import("./types.mjs").QuestState | void>)} stateOrUpdater
 * @param {object} [options]
 * @returns {Promise<import("./types.mjs").QuestState>}
 */
export async function writeStateSerialized(questDir, stateOrUpdater, options = {}) {
  return await withQuestStoreLock(questDir, async () => {
    let targetState;
    if (typeof stateOrUpdater === "function") {
      const current = readState(questDir);
      const updated = await stateOrUpdater(current);
      targetState = updated !== undefined ? /** @type {import("./types.mjs").QuestState} */ (updated) : current;
    } else {
      targetState = stateOrUpdater;
    }
    writeState(questDir, targetState, options);
    return targetState;
  });
}

/**
 * Create events.jsonl if missing, truncate any incomplete trailing lines after a crash,
 * and return { nextSeq, truncatedLines }.
 * @param {string} questDir
 * @returns {{ nextSeq: number, truncatedLines: number }}
 */
export function repairChronicle(questDir) {
  const eventsPath = path.join(questDir, "events.jsonl");
  if (!fs.existsSync(eventsPath)) {
    fs.mkdirSync(questDir, { recursive: true });
    fs.writeFileSync(eventsPath, "", "utf8");
    return { nextSeq: 1, truncatedLines: 0 };
  }

  const raw = fs.readFileSync(eventsPath, "utf8");
  if (raw.length === 0) {
    return { nextSeq: 1, truncatedLines: 0 };
  }

  const endedWithNewline = raw.endsWith("\n");
  const lines = raw.split(/\r?\n/);
  if (endedWithNewline && lines[lines.length - 1] === "") {
    lines.pop();
  }

  // Drop any incomplete/unparseable trailing lines left by a mid-write crash.
  let validEnd = lines.length;
  let truncatedLines = 0;
  while (validEnd > 0) {
    const candidate = lines[validEnd - 1];
    if (candidate.trim() === "") {
      validEnd -= 1;
      continue;
    }
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        break;
      }
      validEnd -= 1;
      truncatedLines += 1;
    } catch {
      validEnd -= 1;
      truncatedLines += 1;
    }
  }

  const keptLines = [];
  let maxSeq = 0;
  for (let i = 0; i < validEnd; i += 1) {
    const line = lines[i];
    if (line.trim() === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(`Corrupt JSONL line ${i + 1} in ${eventsPath}: ${err.message}`);
    }
    if (typeof parsed.seq === "number" && Number.isInteger(parsed.seq) && parsed.seq > maxSeq) {
      maxSeq = parsed.seq;
    }
    keptLines.push(JSON.stringify(parsed));
  }

  if (truncatedLines > 0 || (keptLines.length > 0 && !endedWithNewline)) {
    const rewritten = keptLines.length > 0 ? keptLines.join("\n") + "\n" : "";
    atomicWriteFileSync(eventsPath, rewritten);
  }

  const nextSeq = Math.max(maxSeq, keptLines.length) + 1;
  return { nextSeq, truncatedLines };
}

/**
 * Redact strings and append a versioned chronicle event to events.jsonl.
 * @param {string} questDir
 * @param {import("./types.mjs").ChronicleEvent} event
 * @param {string[]} [secretValues]
 * @returns {import("./types.mjs").ChronicleEvent}
 */
export function appendEvent(questDir, event, secretValues = []) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new Error("event must be a non-null object");
  }
  if (!EVENT_TYPE_SET.has(event.eventType)) {
    throw new Error(`Invalid eventType "${String(event.eventType)}"`);
  }

  const { nextSeq } = repairChronicle(questDir);
  const redactedEvent = redactValue(event, secretValues);
  const record = {
    ...redactedEvent,
    schemaVersion: 1,
    seq: nextSeq,
    ts: event.ts ?? new Date().toISOString(),
  };

  const eventsPath = path.join(questDir, "events.jsonl");
  fs.appendFileSync(eventsPath, JSON.stringify(record) + "\n", "utf8");
  return record;
}

/**
 * Concurrency-safe serialized chronicle event append backed by `withQuestStoreLock`.
 * @param {string} questDir
 * @param {import("./types.mjs").ChronicleEvent} event
 * @param {string[]} [secretValues]
 * @returns {Promise<import("./types.mjs").ChronicleEvent>}
 */
export async function appendEventSerialized(questDir, event, secretValues = []) {
  return await withQuestStoreLock(questDir, () => appendEvent(questDir, event, secretValues));
}

/**
 * Read all chronicle events from events.jsonl.
 * @param {string} questDir
 * @returns {import("./types.mjs").ChronicleEvent[]}
 */
export function readEvents(questDir) {
  const eventsPath = path.join(questDir, "events.jsonl");
  if (!fs.existsSync(eventsPath)) {
    return [];
  }
  const raw = fs.readFileSync(eventsPath, "utf8");
  if (raw.trim().length === 0) {
    return [];
  }
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    events.push(JSON.parse(line));
  }
  return events;
}

/**
 * Write a quest-store artifact relative to questDir, LF-normalizing .md and .patch files.
 * @param {string} questDir
 * @param {string} relPath
 * @param {string | Buffer} content
 * @returns {{ path: string, absPath: string, sha256: string }}
 */
export function writeArtifact(questDir, relPath, content) {
  if (typeof relPath !== "string" || relPath.trim().length === 0) {
    throw new Error("relPath must be a non-empty relative path");
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`relPath must be relative to questDir, got: ${relPath}`);
  }

  const rootAbs = path.resolve(questDir);
  const absPath = path.resolve(rootAbs, relPath);
  const relFromRoot = path.relative(rootAbs, absPath);
  if (
    relFromRoot === "" ||
    relFromRoot.startsWith("..") ||
    path.isAbsolute(relFromRoot)
  ) {
    throw new Error(`Artifact path escapes questDir: ${relPath}`);
  }

  const normalizedRelPath = relFromRoot.replace(/\\/g, "/");
  let output = content;
  if (typeof content === "string" && /\.(md|patch)$/i.test(normalizedRelPath)) {
    output = content.replace(/\r\n/g, "\n");
  }

  atomicWriteFileSync(absPath, output);
  const sha256 = computeStringSha256(output);

  return {
    path: normalizedRelPath,
    absPath,
    sha256,
  };
}

async function getWindowsProcessStartTimeUtc(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`,
      ],
      { timeout: 10000, windowsHide: true }
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

async function getCurrentProcessStartedAtUtc() {
  if (cachedSelfStartedAtUtc) {
    return cachedSelfStartedAtUtc;
  }
  if (cachedSelfStartedAtPromise) {
    return cachedSelfStartedAtPromise;
  }
  cachedSelfStartedAtPromise = (async () => {
    if (process.platform === "win32") {
      const exact = await getWindowsProcessStartTimeUtc(process.pid);
      if (exact) {
        cachedSelfStartedAtUtc = exact;
        return exact;
      }
    }
    const approx = new Date(Date.now() - process.uptime() * 1000).toISOString();
    cachedSelfStartedAtUtc = approx;
    return approx;
  })().finally(() => {
    cachedSelfStartedAtPromise = null;
  });
  return cachedSelfStartedAtPromise;
}

function unlinkLockIfUnchanged(lockPath, expectedRaw) {
  try {
    const currentRaw = fs.readFileSync(lockPath, "utf8");
    if (currentRaw !== expectedRaw) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

async function isProcessLockAlive(lockData, options = {}) {
  const pid = lockData?.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    if (pid === process.pid && typeof options.getWindowsProcessStartTimeUtc !== "function") {
      const selfStartUtc = await getCurrentProcessStartedAtUtc();
      const liveMs = Date.parse(selfStartUtc);
      const lockMs = Date.parse(lockData?.startedAtUtc);
      if (!Number.isFinite(liveMs) || !Number.isFinite(lockMs)) {
        return false;
      }
      return Math.abs(liveMs - lockMs) <= LOCK_START_TIME_TOLERANCE_MS;
    }
    const getStartTime = options.getWindowsProcessStartTimeUtc ?? getWindowsProcessStartTimeUtc;
    const liveStartUtc = await getStartTime(pid);
    if (!liveStartUtc) {
      return false;
    }
    const liveMs = Date.parse(liveStartUtc);
    const lockMs = Date.parse(lockData?.startedAtUtc);
    if (!Number.isFinite(liveMs) || !Number.isFinite(lockMs)) {
      return false;
    }
    return Math.abs(liveMs - lockMs) <= LOCK_START_TIME_TOLERANCE_MS;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") {
      return false;
    }
    if (err?.code === "EPERM") {
      return true;
    }
    return false;
  }
}

/**
 * Strictly read-only helper returning whether a lock file on disk belongs to a live process.
 * Never mutates or unlinks the lock file.
 */
export async function isProcessLockFileAlive(lockPath, options = {}) {
  if (typeof lockPath !== "string" || lockPath.trim().length === 0) {
    return false;
  }
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") {
    return false;
  }
  return await isProcessLockAlive(parsed, options);
}

async function acquireLockFile(lockPath, payload, options = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const startedAtUtc = await getCurrentProcessStartedAtUtc();
  const token = crypto.randomBytes(12).toString("hex");
  const fullPayload = {
    pid: process.pid,
    startedAtUtc,
    token,
    ...payload,
    acquiredAt: payload?.acquiredAt ?? new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify(fullPayload, null, 2) + "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          const ownsLock =
            current?.pid === process.pid &&
            (current?.token ? current.token === token : current?.questId === fullPayload.questId);
          if (ownsLock) {
            fs.unlinkSync(lockPath);
          }
        } catch (err) {
          if (err?.code !== "ENOENT") {
            throw err;
          }
        }
      };

      return { release, lockPath, token };
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }

      let existingRaw;
      try {
        existingRaw = fs.readFileSync(lockPath, "utf8");
      } catch (readErr) {
        if (readErr?.code === "ENOENT") {
          continue;
        }
        throw readErr;
      }

      let existing = null;
      try {
        existing = JSON.parse(existingRaw);
      } catch {
        // Brief pause in case a concurrent creator just opened the lock file before writing.
        await sleepAsync(50);
        try {
          existingRaw = fs.readFileSync(lockPath, "utf8");
          existing = JSON.parse(existingRaw);
        } catch (retryErr) {
          if (retryErr?.code === "ENOENT") {
            continue;
          }
          existing = null;
        }
      }

      if (existing && (await isProcessLockAlive(existing, options))) {
        throw createStoreError(
          `Process lock already held at ${lockPath} by PID ${existing.pid} (quest ${existing.questId})`,
          "LOCK_HELD",
          { holder: existing }
        );
      }

      // Stale or corrupt lock: reclaim only if unchanged on disk, then retry exclusive open.
      unlinkLockIfUnchanged(lockPath, existingRaw);
    }
  }

  throw createStoreError(
    `Failed to acquire process lock after contention at ${lockPath}`,
    "LOCK_CONTENTION"
  );
}

/**
 * Acquire the short-lived per-repo process lock (.proc.lock), reclaiming stale dead-PID locks.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {string} canonicalRepoPath
 * @param {string} questId
 * @param {object} [options]
 * @returns {Promise<import("./types.mjs").ProcessLockHandle>}
 */
export async function acquireProcessLock(
  guildRoot,
  repoSlug,
  canonicalRepoPath,
  questId,
  options = {}
) {
  if (!guildRoot || !repoSlug || !questId) {
    throw new Error("guildRoot, repoSlug, and questId are required for acquireProcessLock");
  }

  const repoStoreDir = path.join(guildRoot, "quests", repoSlug);
  const lockPath = path.join(repoStoreDir, ".proc.lock");

  const acquired = await acquireLockFile(
    lockPath,
    {
      questId,
      repoSlug,
      canonicalRepoPath,
    },
    options
  );
  return { release: acquired.release, lockPath: acquired.lockPath };
}

/**
 * Acquire a per-quest process lock (`<questDir>/.proc.lock`) for worktree-isolated quests,
 * allowing sibling quests on the same repository to execute concurrently while preventing
 * duplicate runs of the same `questId`.
 * @param {string} questDir
 * @param {{ repoSlug: string, canonicalRepoPath: string, questId: string, worktreePath?: string | null }} info
 * @param {object} [options]
 * @returns {Promise<import("./types.mjs").ProcessLockHandle>}
 */
export async function acquireQuestProcessLock(
  questDir,
  { repoSlug, canonicalRepoPath, questId, worktreePath = null },
  options = {}
) {
  if (!questDir || !repoSlug || !questId) {
    throw new Error("questDir, repoSlug, and questId are required for acquireQuestProcessLock");
  }
  const lockPath = path.join(questDir, ".proc.lock");
  const acquired = await acquireLockFile(
    lockPath,
    {
      questId,
      repoSlug,
      canonicalRepoPath,
      worktreePath: worktreePath ?? null,
    },
    options
  );
  return { release: acquired.release, lockPath: acquired.lockPath };
}

const WITH_LOCK_BACKOFF_MS = [50, 100, 200, 250];

/**
 * Strictly asynchronous short-lived mutex backed by an exclusive lock file with unique tokens,
 * jittered backoff, Windows spawn-storm throttling, and stale dead-PID reclamation.
 * @template T
 * @param {string} lockPath
 * @param {Record<string, any> | (() => Record<string, any>)} payloadFactory
 * @param {() => T | Promise<T>} fn
 * @param {{ timeoutMs?: number, staleCheckIntervalMs?: number, lockOptions?: Record<string, any> }} [options]
 * @returns {Promise<T>}
 */
export async function withLockFile(
  lockPath,
  payloadFactory,
  fn,
  { timeoutMs = 15000, staleCheckIntervalMs = 1000, lockOptions = {} } = {}
) {
  if (typeof lockPath !== "string" || lockPath.trim().length === 0) {
    throw new Error("withLockFile requires a non-empty lockPath");
  }
  if (typeof fn !== "function") {
    throw new TypeError("withLockFile requires a callback function");
  }

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const startedAtUtc = await getCurrentProcessStartedAtUtc();
  const startMs = Date.now();
  const effectivePlatform = lockOptions.platform ?? process.platform;
  let retryIdx = 0;
  let lastStaleCheck = { key: null, at: 0, alive: false };
  let lastHolder = null;

  while (true) {
    const token = crypto.randomBytes(12).toString("hex");
    const extra = typeof payloadFactory === "function" ? payloadFactory() : (payloadFactory ?? {});
    const fullPayload = {
      pid: process.pid,
      startedAtUtc,
      token,
      ...extra,
      acquiredAt: new Date().toISOString(),
    };

    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify(fullPayload, null, 2) + "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }

      const release = () => {
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          const ownsLock =
            current?.pid === process.pid &&
            (current?.token ? current.token === token : current?.questId === fullPayload.questId);
          if (ownsLock) {
            fs.unlinkSync(lockPath);
          }
        } catch (err) {
          if (err?.code !== "ENOENT") {
            throw err;
          }
        }
      };

      try {
        return await fn();
      } finally {
        release();
      }
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }

      let existingRaw;
      try {
        existingRaw = fs.readFileSync(lockPath, "utf8");
      } catch (readErr) {
        if (readErr?.code === "ENOENT") {
          continue;
        }
        throw readErr;
      }

      let existing = null;
      try {
        existing = JSON.parse(existingRaw);
      } catch {
        await sleepAsync(50);
        try {
          existingRaw = fs.readFileSync(lockPath, "utf8");
          existing = JSON.parse(existingRaw);
        } catch (retryErr) {
          if (retryErr?.code === "ENOENT") {
            continue;
          }
          existing = null;
        }
      }

      if (!existing || typeof existing !== "object") {
        unlinkLockIfUnchanged(lockPath, existingRaw);
        continue;
      }

      lastHolder = existing;
      let alive = false;
      if (
        existing.pid === process.pid &&
        typeof lockOptions.getWindowsProcessStartTimeUtc !== "function"
      ) {
        alive = await isProcessLockAlive(existing, lockOptions);
      } else if (effectivePlatform === "win32") {
        const tupleKey = `${existing.pid}:${existing.token ?? existing.startedAtUtc ?? ""}`;
        const nowMs = Date.now();
        if (
          lastStaleCheck.key === tupleKey &&
          lastStaleCheck.alive &&
          nowMs - lastStaleCheck.at < staleCheckIntervalMs
        ) {
          alive = true;
        } else {
          alive = await isProcessLockAlive(existing, lockOptions);
          lastStaleCheck = { key: tupleKey, at: Date.now(), alive };
        }
      } else {
        alive = await isProcessLockAlive(existing, lockOptions);
      }

      if (!alive) {
        unlinkLockIfUnchanged(lockPath, existingRaw);
        continue;
      }

      const elapsed = Date.now() - startMs;
      if (elapsed >= timeoutMs) {
        throw createStoreError(
          `Timed out waiting for lock at ${lockPath} after ${timeoutMs}ms (held by PID ${lastHolder?.pid ?? "unknown"})`,
          "GIT_LOCK_TIMEOUT",
          { holder: lastHolder }
        );
      }

      const baseDelay = WITH_LOCK_BACKOFF_MS[Math.min(retryIdx, WITH_LOCK_BACKOFF_MS.length - 1)];
      retryIdx += 1;
      const jitter = Math.floor(Math.random() * 25);
      const waitMs = Math.min(baseDelay + jitter, Math.max(1, timeoutMs - elapsed));
      await sleepAsync(waitMs);
    }
  }
}

/**
 * Serializes brief shared-`.git` metadata operations (`worktree add/remove/prune`, `checkBaseSync`,
 * `assertBranchAvailable`, `resolveRefSha`, etc.) per repository via `quests/<repoSlug>/.git-ops.lock`.
 * @template T
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {() => T | Promise<T>} fn
 * @param {{ timeoutMs?: number, staleCheckIntervalMs?: number, lockOptions?: Record<string, any> }} [options]
 * @returns {Promise<T>}
 */
export async function withRepoGitLock(guildRoot, repoSlug, fn, options = {}) {
  if (!guildRoot || !repoSlug) {
    throw new Error("withRepoGitLock requires guildRoot and repoSlug");
  }
  const lockPath = path.join(guildRoot, "quests", repoSlug, ".git-ops.lock");
  return await withLockFile(
    lockPath,
    () => ({ repoSlug, kind: "git-ops" }),
    fn,
    options
  );
}

function getCheckoutLeasePath(guildRoot, repoSlug) {
  return path.join(guildRoot, "quests", repoSlug, "active-checkout.json");
}

/**
 * Read the persistent checkout lease for a repository, or null if none is held.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @returns {import("./types.mjs").CheckoutLease | null}
 */
export function readCheckoutLease(guildRoot, repoSlug) {
  const leasePath = getCheckoutLeasePath(guildRoot, repoSlug);
  if (!fs.existsSync(leasePath)) {
    return null;
  }
  const raw = fs.readFileSync(leasePath, "utf8");
  return JSON.parse(raw);
}

/**
 * Acquire the persistent checkout lease (active-checkout.json) for a repository.
 * Idempotent if the same questId already holds the lease; throws if another quest holds it.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {{ questId: string, repoSlug?: string, branchName: string, acquiredAt?: string }} lease
 * @returns {import("./types.mjs").CheckoutLease}
 */
export function acquireCheckoutLease(guildRoot, repoSlug, lease) {
  if (!guildRoot || !repoSlug || !lease?.questId || !lease?.branchName) {
    throw new Error("acquireCheckoutLease requires guildRoot, repoSlug, lease.questId, and lease.branchName");
  }

  const leasePath = getCheckoutLeasePath(guildRoot, repoSlug);
  fs.mkdirSync(path.dirname(leasePath), { recursive: true });

  const record = {
    questId: lease.questId,
    repoSlug: lease.repoSlug ?? repoSlug,
    branchName: lease.branchName,
    acquiredAt: lease.acquiredAt ?? new Date().toISOString(),
  };

  try {
    const fd = fs.openSync(leasePath, "wx");
    try {
      fs.writeFileSync(fd, JSON.stringify(record, null, 2) + "\n", "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return record;
  } catch (err) {
    if (err?.code !== "EEXIST") {
      throw err;
    }
    const existing = readCheckoutLease(guildRoot, repoSlug);
    if (existing && existing.questId === lease.questId) {
      return existing;
    }
    throw createStoreError(
      `Checkout lease for "${repoSlug}" is held by quest "${existing?.questId}" (branch "${existing?.branchName}")`,
      "CHECKOUT_LEASE_HELD",
      { holder: existing }
    );
  }
}

/**
 * Release the persistent checkout lease only if owned by questId.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {string} questId
 * @returns {{ released: boolean, reason?: string, ownerQuestId?: string }}
 */
export function releaseCheckoutLease(guildRoot, repoSlug, questId) {
  if (!guildRoot || !repoSlug || !questId) {
    throw new Error("releaseCheckoutLease requires guildRoot, repoSlug, and questId");
  }
  const leasePath = getCheckoutLeasePath(guildRoot, repoSlug);
  if (!fs.existsSync(leasePath)) {
    return { released: false, reason: "missing" };
  }

  const existing = readCheckoutLease(guildRoot, repoSlug);
  if (existing && existing.questId !== questId) {
    return {
      released: false,
      reason: "owned_by_other",
      ownerQuestId: existing.questId,
    };
  }

  try {
    fs.unlinkSync(leasePath);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
  return { released: true };
}

const WORKTREE_SLOT_FILE_RE = /^slot-(\d+)\.json$/;

function getWorktreeLeasesDir(guildRoot, repoSlug) {
  return path.join(guildRoot, "quests", repoSlug, "leases");
}

function getWorktreeLeaseLockPath(guildRoot, repoSlug) {
  return path.join(getWorktreeLeasesDir(guildRoot, repoSlug), ".lease.lock");
}

function parseSlotLeaseFileSafe(filePath, expectedSlot = null) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw || raw.trim().length === 0) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.questId !== "string" || !parsed.questId) {
      return null;
    }
    const slot = Number.isInteger(parsed.slot) ? parsed.slot : expectedSlot;
    if (!Number.isInteger(slot) || slot < 1) {
      return null;
    }
    return {
      ...parsed,
      slot,
    };
  } catch {
    return null;
  }
}

/**
 * Lists all valid worktree slot leases for a repository, sorted ascending by slot number.
 * Read-only and resilient to corrupt or in-flight files.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @returns {import("./types.mjs").WorktreeLease[]}
 */
export function listWorktreeLeases(guildRoot, repoSlug) {
  if (!guildRoot || !repoSlug) {
    return [];
  }
  const leasesDir = getWorktreeLeasesDir(guildRoot, repoSlug);
  if (!fs.existsSync(leasesDir)) {
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(leasesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const leases = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = WORKTREE_SLOT_FILE_RE.exec(entry.name);
    if (!match) continue;
    const expectedSlot = Number.parseInt(match[1], 10);
    const parsed = parseSlotLeaseFileSafe(path.join(leasesDir, entry.name), expectedSlot);
    if (parsed) {
      leases.push(parsed);
    }
  }
  leases.sort((a, b) => a.slot - b.slot);
  return leases;
}

/**
 * Reads the active worktree slot lease for a specific `questId`, or returns `null`.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {string} questId
 * @returns {import("./types.mjs").WorktreeLease | null}
 */
export function readWorktreeLease(guildRoot, repoSlug, questId) {
  if (!guildRoot || !repoSlug || !questId) {
    return null;
  }
  const leases = listWorktreeLeases(guildRoot, repoSlug);
  return leases.find((lease) => lease.questId === questId) ?? null;
}

/**
 * Atomically acquires (or idempotently re-acquires/updates) a per-slot worktree lease
 * (`quests/<repoSlug>/leases/slot-<N>.json`), guarded by `.lease.lock` and atomic rename.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {{
 *   questId?: string,
 *   branchName?: string,
 *   worktreePath?: string | null,
 *   composeProject?: string | null,
 *   portEnv?: Record<string, string>,
 *   maxSlots?: number,
 *   update?: boolean,
 *   lockOptions?: Record<string, any>,
 * }} [options]
 * @returns {Promise<import("./types.mjs").WorktreeLease>}
 */
export async function acquireWorktreeLease(
  guildRoot,
  repoSlug,
  {
    questId,
    branchName,
    worktreePath,
    composeProject = null,
    portEnv = {},
    maxSlots = 16,
    update = false,
    lockOptions = {},
  } = {}
) {
  if (!guildRoot || !repoSlug || !questId || !branchName) {
    throw new Error(
      "acquireWorktreeLease requires guildRoot, repoSlug, questId, and branchName"
    );
  }
  if (!Number.isInteger(maxSlots) || maxSlots < 1) {
    throw new Error(`acquireWorktreeLease requires maxSlots >= 1, got: ${String(maxSlots)}`);
  }

  const leasesDir = getWorktreeLeasesDir(guildRoot, repoSlug);
  fs.mkdirSync(leasesDir, { recursive: true });
  const lockPath = getWorktreeLeaseLockPath(guildRoot, repoSlug);

  return await withLockFile(
    lockPath,
    () => ({ repoSlug, questId, kind: "worktree-lease" }),
    () => {
      const occupiedBySlot = new Map();
      let existingForQuest = null;

      let entries = [];
      try {
        entries = fs.readdirSync(leasesDir, { withFileTypes: true });
      } catch {
        entries = [];
      }

      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = WORKTREE_SLOT_FILE_RE.exec(entry.name);
        if (!match) continue;
        const slotNum = Number.parseInt(match[1], 10);
        const filePath = path.join(leasesDir, entry.name);
        const parsed = parseSlotLeaseFileSafe(filePath, slotNum);
        if (!parsed) {
          // Reclaim corrupt or 0-byte slot file left by a hard crash.
          try {
            fs.unlinkSync(filePath);
          } catch {
            // Best-effort cleanup
          }
          continue;
        }
        occupiedBySlot.set(slotNum, { lease: parsed, filePath });
        if (parsed.questId === questId) {
          existingForQuest = { lease: parsed, filePath, slotNum };
        }
      }

      if (existingForQuest) {
        const prev = existingForQuest.lease;
        const hasMetadataUpdates =
          Boolean(update) ||
          (worktreePath !== undefined && worktreePath !== prev.worktreePath) ||
          (composeProject !== null && composeProject !== prev.composeProject) ||
          (portEnv && Object.keys(portEnv).length > 0 && JSON.stringify(portEnv) !== JSON.stringify(prev.portEnv ?? {}));
        if (!hasMetadataUpdates) {
          return prev;
        }
        const updatedRecord = {
          schemaVersion: 1,
          slot: prev.slot,
          questId: prev.questId,
          repoSlug,
          branchName: branchName ?? prev.branchName,
          worktreePath: worktreePath !== undefined ? worktreePath : prev.worktreePath,
          composeProject: composeProject !== undefined ? composeProject : (prev.composeProject ?? null),
          portEnv:
            portEnv && typeof portEnv === "object"
              ? { ...portEnv }
              : { ...(prev.portEnv ?? {}) },
          acquiredAt: prev.acquiredAt ?? new Date().toISOString(),
        };
        atomicWriteFileSync(
          existingForQuest.filePath,
          JSON.stringify(updatedRecord, null, 2) + "\n"
        );
        return updatedRecord;
      }

      for (const { lease } of occupiedBySlot.values()) {
        if (lease.branchName === branchName && lease.questId !== questId) {
          throw createStoreError(
            `Branch "${branchName}" in "${repoSlug}" already has an active worktree lease held by quest "${lease.questId}" (slot ${lease.slot}).`,
            "BRANCH_LEASE_CONFLICT",
            { holder: lease }
          );
        }
      }

      let freeSlot = null;
      for (let slot = 1; slot <= maxSlots; slot += 1) {
        if (!occupiedBySlot.has(slot)) {
          freeSlot = slot;
          break;
        }
      }

      if (freeSlot === null) {
        throw createStoreError(
          `All ${maxSlots} worktree slot(s) for "${repoSlug}" are currently occupied.`,
          "WORKTREE_SLOTS_EXHAUSTED",
          { maxSlots }
        );
      }

      const record = {
        schemaVersion: 1,
        slot: freeSlot,
        questId,
        repoSlug,
        branchName,
        worktreePath: worktreePath ?? null,
        composeProject: composeProject ?? null,
        portEnv: portEnv && typeof portEnv === "object" ? { ...portEnv } : {},
        acquiredAt: new Date().toISOString(),
      };
      const slotPath = path.join(leasesDir, `slot-${freeSlot}.json`);
      atomicWriteFileSync(slotPath, JSON.stringify(record, null, 2) + "\n");
      return record;
    },
    { lockOptions }
  );
}

/**
 * Ownership-guarded atomic release of a quest's worktree slot lease.
 * @param {string} guildRoot
 * @param {string} repoSlug
 * @param {string} questId
 * @param {{ lockOptions?: Record<string, any> }} [options]
 * @returns {Promise<{ released: boolean, slot?: number, reason?: string }>}
 */
export async function releaseWorktreeLease(guildRoot, repoSlug, questId, { lockOptions = {} } = {}) {
  if (!guildRoot || !repoSlug || !questId) {
    throw new Error("releaseWorktreeLease requires guildRoot, repoSlug, and questId");
  }
  const leasesDir = getWorktreeLeasesDir(guildRoot, repoSlug);
  if (!fs.existsSync(leasesDir)) {
    return { released: false, reason: "missing" };
  }

  const lockPath = getWorktreeLeaseLockPath(guildRoot, repoSlug);
  return await withLockFile(
    lockPath,
    () => ({ repoSlug, questId, kind: "worktree-lease-release" }),
    () => {
      let entries = [];
      try {
        entries = fs.readdirSync(leasesDir, { withFileTypes: true });
      } catch {
        return { released: false, reason: "missing" };
      }

      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = WORKTREE_SLOT_FILE_RE.exec(entry.name);
        if (!match) continue;
        const slotNum = Number.parseInt(match[1], 10);
        const filePath = path.join(leasesDir, entry.name);
        const parsed = parseSlotLeaseFileSafe(filePath, slotNum);
        if (parsed && parsed.questId === questId) {
          try {
            fs.unlinkSync(filePath);
          } catch (err) {
            if (err?.code !== "ENOENT") {
              throw err;
            }
          }
          return { released: true, slot: parsed.slot };
        }
      }
      return { released: false, reason: "missing" };
    },
    { lockOptions }
  );
}
