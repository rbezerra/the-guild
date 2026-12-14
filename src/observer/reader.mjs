import fs from "node:fs";
import path from "node:path";
import { collectSecretValues, redact } from "../core/redactor.mjs";
import {
  DEFAULT_RETRY_LIMITS,
  findUnresolvedCheckpoints,
  validateLocalConfig,
  validateManifest,
} from "../core/validators.mjs";
import { buildQuestViewModel, sanitizeHttpUrl } from "./public/viewmodel.js";

export const QUEST_ID_RE = /^[A-Za-z0-9._-]+$/;
export const REPO_SLUG_RE = /^[A-Za-z0-9._-]+$/;

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY"]);
const DEFAULT_STATE_RETRY_ATTEMPTS = 3;
const DEFAULT_STATE_RETRY_DELAY_MS = 20;
const DEFAULT_MAX_PREVIEW_BYTES = 262144; // 256 KB

const ROOT_ALLOWED_FILES = new Set(["spec.md", "design.md", "events.jsonl"]);
const FORBIDDEN_ROOT_FILES = new Set(["state.json", "spec.baseline.md", "design.baseline.md"]);

const ARTIFACT_EXACT_FILES = new Set([
  "spec.draft.md",
  "goldfish-summary.md",
  "spec-diff.patch",
  "design-diff.patch",
  "handoff-hooks.patch",
  "pr-body.md",
  "context-pack.md",
]);

const ARTIFACT_FILE_PATTERNS = [
  /^goldfish-[A-Za-z0-9._-]+\.md$/,
  /^gauntlet-report-\d+\.json$/,
  /^review-report-\d+\.json$/,
  /^attempt-\d+\.patch$/,
  /^attempt-\d+-wave-\d+\.patch$/i,
  /^artificer-attempt-\d+\.md$/,
  /^artificer-attempt-\d+-w\d+-[A-Za-z0-9_-]+\.md$/i,
  /^wave-plan-\d+\.json$/i,
  /^review-diff-\d+\.patch$/,
  /^design-rev-\d+\.md$/,
];

const DRAFT_FILE_RE = /^article-([A-Za-z0-9_-]+)\.md$/;
const LOG_FILE_RE = /^[A-Za-z0-9._-]+\.(?:log|txt|md|json)$/i;
const GAUNTLET_REPORT_RE = /^gauntlet-report-(\d+)\.json$/i;
const REVIEW_REPORT_RE = /^review-report-(\d+)\.json$/i;
const ATTEMPT_PATCH_RE = /^attempt-(\d+)\.patch$/i;
const WAVE_PLAN_RE = /^wave-plan-(\d+)\.json$/i;
const WAVE_PATCH_RE = /^attempt-(\d+)-wave-(\d+)\.patch$/i;
const ARTIFICER_NOTES_RE = /^artificer-attempt-(\d+)\.md$/i;
const WORKER_NOTES_RE = /^artificer-attempt-(\d+)-w(\d+)-([A-Za-z0-9_-]+)\.md$/i;
const REVIEW_DIFF_RE = /^review-diff-(\d+)\.patch$/i;
const DESIGN_REV_RE = /^design-rev-(\d+)\.md$/i;

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isValidQuestId(questId) {
  if (typeof questId !== "string" || questId.length === 0) {
    return false;
  }
  if (questId === "." || questId === ".." || questId.includes("..")) {
    return false;
  }
  return QUEST_ID_RE.test(questId);
}

export function isValidRepoSlug(repoSlug) {
  if (typeof repoSlug !== "string" || repoSlug.length === 0) {
    return false;
  }
  if (repoSlug === "." || repoSlug === ".." || repoSlug.includes("..")) {
    return false;
  }
  return REPO_SLUG_RE.test(repoSlug);
}

/**
 * Recursively redacts every string value inside primitives, arrays, and plain objects.
 */
export function redactValueDeep(value, secretValues = []) {
  if (typeof value === "string") {
    return redact(value, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValueDeep(item, secretValues));
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = redactValueDeep(val, secretValues);
    }
    return out;
  }
  return value;
}

/**
 * Loads secret values from environment variables plus optional `guild.local.json` `secretEnvVars`.
 */
export function loadObserverSecrets(guildRoot, env = process.env) {
  let secretNames = [];
  if (guildRoot) {
    const localConfigPath = path.join(guildRoot, "guild.local.json");
    try {
      const raw = fs.readFileSync(localConfigPath, "utf8");
      const parsed = JSON.parse(raw);
      const validated = validateLocalConfig(parsed, { fromFile: true });
      if (validated.ok) {
        secretNames = validated.value.secretEnvVars ?? [];
      }
    } catch {
      // Optional file: fall back to default always-secret env vars
    }
  }
  return collectSecretValues(env, secretNames);
}

/**
 * Reads retryLimits from optional `repos/<repoSlug>.json`, falling back to `DEFAULT_RETRY_LIMITS`.
 */
export function loadRepoRetryLimits(guildRoot, repoSlug) {
  if (!guildRoot || !isValidRepoSlug(repoSlug)) {
    return { ...DEFAULT_RETRY_LIMITS };
  }
  const manifestPath = path.join(guildRoot, "repos", `${repoSlug}.json`);
  try {
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw);
    const validated = validateManifest(parsed);
    if (validated.ok && validated.value?.retryLimits) {
      return { ...DEFAULT_RETRY_LIMITS, ...validated.value.retryLimits };
    }
  } catch {
    // Missing or invalid manifest falls back to defaults
  }
  return { ...DEFAULT_RETRY_LIMITS };
}

/**
 * Non-blocking tolerant reader for `state.json` with bounded async retry on transient
 * Windows NTFS `EPERM`/`EBUSY` rename races.
 */
export async function readQuestStateSafe(questDir, options = {}) {
  const statePath = path.join(questDir, "state.json");
  const readFileFn = options.readFile ?? fs.promises.readFile;
  const statFn = options.stat ?? fs.promises.stat;
  const sleepFn = options.sleep ?? sleepAsync;
  const maxAttempts = options.maxAttempts ?? DEFAULT_STATE_RETRY_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_STATE_RETRY_DELAY_MS;

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const [raw, stat] = await Promise.all([
        readFileFn(statePath, "utf8"),
        statFn(statePath),
      ]);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          ok: false,
          code: "INVALID_STATE",
          error: "state.json must contain a JSON object",
        };
      }
      return {
        ok: true,
        state: parsed,
        mtimeMs: stat?.mtimeMs ?? 0,
        size: stat?.size ?? Buffer.byteLength(raw, "utf8"),
      };
    } catch (err) {
      lastErr = err;
      if (TRANSIENT_FS_CODES.has(err?.code) && attempt < maxAttempts) {
        await sleepFn(retryDelayMs * attempt);
        continue;
      }
      if (err?.code === "ENOENT") {
        return { ok: false, code: "ENOENT", error: err.message };
      }
      if (err instanceof SyntaxError) {
        if (attempt < maxAttempts) {
          await sleepFn(retryDelayMs * attempt);
          continue;
        }
        return { ok: false, code: "CORRUPT_STATE", error: err.message };
      }
      return {
        ok: false,
        code: err?.code ?? "READ_ERROR",
        error: err?.message ?? String(err),
      };
    }
  }

  return {
    ok: false,
    code: lastErr?.code ?? "READ_ERROR",
    error: lastErr?.message ?? "Failed to read state.json",
  };
}

/**
 * Non-mutating PID liveness check using signal 0. Never spawns external processes.
 */
export function isPidAlive(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const killFn = options.kill ?? process.kill;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "EPERM") {
      return true;
    }
    return false;
  }
}

/**
 * Inspects optional `.proc.lock` and `active-checkout.json` read-only for a repository/quest.
 */
export function readRepoLockInfo(guildRoot, repoSlug, questId, options = {}) {
  const result = {
    hasProcessLock: false,
    processLockStale: false,
    lockPid: null,
    hasCheckoutLease: false,
  };

  if (!guildRoot || !isValidRepoSlug(repoSlug)) {
    return result;
  }

  const repoStoreDir = path.join(guildRoot, "quests", repoSlug);

  // Read .proc.lock read-only
  const procLockPath = path.join(repoStoreDir, ".proc.lock");
  try {
    const raw = fs.readFileSync(procLockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.questId === questId) {
      result.hasProcessLock = true;
      result.lockPid = Number.isInteger(parsed.pid) ? parsed.pid : null;
      result.processLockStale = !isPidAlive(parsed.pid, options);
    }
  } catch {
    // Missing or unreadable lock file
  }

  // Read active-checkout.json read-only
  const checkoutPath = path.join(repoStoreDir, "active-checkout.json");
  try {
    const raw = fs.readFileSync(checkoutPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.questId === questId) {
      result.hasCheckoutLease = true;
    }
  } catch {
    // Missing or unreadable checkout lease
  }

  return result;
}

/**
 * Scans `quests/<repoSlug>/issue-<N>/<questId>` read-only with duplicate/ambiguity detection.
 */
export function resolveQuestDirectory(guildRoot, questId, repoSlugFilter = null) {
  if (!isValidQuestId(questId)) {
    return { status: "invalid", error: "Invalid questId" };
  }
  if (repoSlugFilter !== null && repoSlugFilter !== undefined && repoSlugFilter !== "") {
    if (!isValidRepoSlug(repoSlugFilter)) {
      return { status: "invalid", error: "Invalid repoSlug" };
    }
  }

  const questsRoot = path.join(guildRoot, "quests");
  let repoEntries;
  try {
    repoEntries = fs.readdirSync(questsRoot, { withFileTypes: true });
  } catch {
    return { status: "not_found" };
  }

  const matches = [];
  for (const repoEntry of repoEntries) {
    if (!repoEntry.isDirectory()) {
      continue;
    }
    if (!isValidRepoSlug(repoEntry.name)) {
      continue;
    }
    if (repoSlugFilter && repoEntry.name !== repoSlugFilter) {
      continue;
    }

    const repoDir = path.join(questsRoot, repoEntry.name);
    let issueEntries;
    try {
      issueEntries = fs.readdirSync(repoDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const issueEntry of issueEntries) {
      if (!issueEntry.isDirectory() || !issueEntry.name.startsWith("issue-")) {
        continue;
      }
      const issueDir = path.join(repoDir, issueEntry.name);
      const candidateDir = path.join(issueDir, questId);
      const statePath = path.join(candidateDir, "state.json");
      try {
        const st = fs.statSync(statePath);
        if (!st.isFile()) {
          continue;
        }
      } catch {
        continue;
      }

      matches.push({
        questDir: candidateDir,
        repoSlug: repoEntry.name,
        issueDirName: issueEntry.name,
        statePath,
        eventsPath: path.join(candidateDir, "events.jsonl"),
      });
    }
  }

  if (matches.length === 0) {
    return { status: "not_found" };
  }
  if (matches.length > 1) {
    return {
      status: "ambiguous",
      matches: matches.map((m) => ({
        repoSlug: m.repoSlug,
        questDir: m.questDir,
      })),
    };
  }
  return {
    status: "ok",
    ...matches[0],
  };
}

function detectBardDraftLanguages(questDir) {
  const draftsDir = path.join(questDir, "drafts");
  let entries;
  try {
    entries = fs.readdirSync(draftsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const langs = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const m = entry.name.match(DRAFT_FILE_RE);
    if (m) {
      langs.push(m[1]);
    }
  }
  langs.sort((a, b) => a.localeCompare(b));
  return langs;
}

/**
 * Lists all quests under `quests/` with redacted metadata, live lock badges, and Bard draft flags.
 * Supports an optional `(mtimeMs, size)` cache map so periodic polling avoids re-parsing unchanged `state.json`.
 */
export async function listQuestsEnriched(
  guildRoot,
  { secretValues = null, cache = null, lockOptions = {} } = {}
) {
  const secrets = secretValues ?? loadObserverSecrets(guildRoot);
  const questsRoot = path.join(guildRoot, "quests");

  let repoEntries;
  try {
    repoEntries = fs.readdirSync(questsRoot, { withFileTypes: true });
  } catch {
    if (cache instanceof Map) {
      cache.clear();
    }
    return [];
  }

  const seenDirs = new Set();
  const summaries = [];

  for (const repoEntry of repoEntries) {
    if (!repoEntry.isDirectory() || !isValidRepoSlug(repoEntry.name)) {
      continue;
    }
    const repoSlug = repoEntry.name;
    const repoDir = path.join(questsRoot, repoSlug);

    let issueEntries;
    try {
      issueEntries = fs.readdirSync(repoDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const issueEntry of issueEntries) {
      if (!issueEntry.isDirectory() || !issueEntry.name.startsWith("issue-")) {
        continue;
      }
      const issueDir = path.join(repoDir, issueEntry.name);

      let questEntries;
      try {
        questEntries = fs.readdirSync(issueDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const questEntry of questEntries) {
        if (!questEntry.isDirectory() || !isValidQuestId(questEntry.name)) {
          continue;
        }
        const questDir = path.join(issueDir, questEntry.name);
        const statePath = path.join(questDir, "state.json");

        let stat;
        try {
          stat = fs.statSync(statePath);
          if (!stat.isFile()) {
            continue;
          }
        } catch {
          continue;
        }

        seenDirs.add(questDir);

        let stateObj = null;
        const cached = cache instanceof Map ? cache.get(questDir) : null;
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          stateObj = cached.state;
        } else {
          const readRes = await readQuestStateSafe(questDir);
          if (!readRes.ok) {
            if (cached?.state) {
              stateObj = cached.state;
            } else {
              continue;
            }
          } else {
            stateObj = readRes.state;
            if (cache instanceof Map) {
              cache.set(questDir, {
                mtimeMs: readRes.mtimeMs,
                size: readRes.size,
                state: stateObj,
                repoSlug,
                questId: String(stateObj.questId ?? questEntry.name),
              });
            }
          }
        }

        const questId = String(stateObj.questId ?? questEntry.name);
        const bardLanguages = detectBardDraftLanguages(questDir);
        const lockInfo = readRepoLockInfo(guildRoot, repoSlug, questId, lockOptions);
        const labels = Array.isArray(stateObj.issueSnapshot?.labels)
          ? stateObj.issueSnapshot.labels.map(String)
          : [];
        const encounterKind = labels.some((l) => l.toLowerCase() === "boss") ? "boss" : "monster";
        const prUrl = sanitizeHttpUrl(stateObj.pr?.url || stateObj.publishing?.prUrl || "");
        const prNumber = stateObj.pr?.number ?? stateObj.publishing?.prNumber ?? null;
        const rawTotalGold = stateObj.tokenUsage?.totals?.totalTokens;
        const totalGold =
          typeof rawTotalGold === "number" && Number.isFinite(rawTotalGold) && rawTotalGold > 0
            ? Math.round(rawTotalGold)
            : 0;
        const rawCalls = stateObj.tokenUsage?.totals?.calls;
        const rawEstimatedCalls = stateObj.tokenUsage?.totals?.estimatedCalls;
        const goldEstimated =
          typeof rawCalls === "number" &&
          Number.isFinite(rawCalls) &&
          rawCalls > 0 &&
          typeof rawEstimatedCalls === "number" &&
          Number.isFinite(rawEstimatedCalls) &&
          rawEstimatedCalls > 0;

        summaries.push(
          redactValueDeep(
            {
              questId,
              repoSlug: String(stateObj.repoSlug ?? repoSlug),
              issueNumber: stateObj.issueSnapshot?.number ?? null,
              title: String(stateObj.issueSnapshot?.title ?? ""),
              encounterKind,
              state: String(stateObj.state ?? "INIT"),
              interruptedState: stateObj.interruptedState ?? null,
              branchName: String(stateObj.branchName ?? ""),
              createdAt: stateObj.createdAt ?? null,
              updatedAt: stateObj.updatedAt ?? stat.mtime.toISOString(),
              isLive: Boolean(lockInfo.hasProcessLock && !lockInfo.processLockStale),
              hasProcessLock: lockInfo.hasProcessLock,
              processLockStale: lockInfo.processLockStale,
              hasCheckoutLease: lockInfo.hasCheckoutLease,
              hasBardDraft: bardLanguages.length > 0,
              bardLanguages,
              prUrl,
              prNumber,
              totalGold,
              goldEstimated,
            },
            secrets
          )
        );
      }
    }
  }

  if (cache instanceof Map) {
    for (const cachedDir of cache.keys()) {
      if (!seenDirs.has(cachedDir)) {
        cache.delete(cachedDir);
      }
    }
  }

  summaries.sort((a, b) => {
    const tA = Date.parse(a.updatedAt) || 0;
    const tB = Date.parse(b.updatedAt) || 0;
    if (tB !== tA) {
      return tB - tA;
    }
    const idCmp = String(a.questId).localeCompare(String(b.questId));
    if (idCmp !== 0) {
      return idCmp;
    }
    return String(a.repoSlug).localeCompare(String(b.repoSlug));
  });

  return summaries;
}

/**
 * Byte-safe incremental JSONL tailer for `events.jsonl`.
 * Never holds open file descriptors across ticks and only decodes complete `\n`-terminated
 * UTF-8 byte ranges so split multi-byte characters never corrupt into U+FFFD.
 */
export function createEventTailer(eventsPath, { secretValues = [] } = {}) {
  let offsetBytes = 0;
  let lastSeq = 0;
  let skippedLines = 0;
  let events = [];

  function readByteRange(filePath, start, length) {
    const buf = Buffer.allocUnsafe(length);
    const fd = fs.openSync(filePath, "r");
    let totalRead = 0;
    try {
      while (totalRead < length) {
        const bytesRead = fs.readSync(fd, buf, totalRead, length - totalRead, start + totalRead);
        if (bytesRead === 0) {
          break;
        }
        totalRead += bytesRead;
      }
    } finally {
      fs.closeSync(fd);
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  }

  return {
    poll() {
      let stat;
      try {
        stat = fs.statSync(eventsPath);
      } catch (err) {
        if (err?.code === "ENOENT") {
          return {
            reset: false,
            added: [],
            allEvents: [...events],
            lastSeq,
            skippedLines,
          };
        }
        throw err;
      }

      let reset = false;
      if (stat.size < offsetBytes) {
        offsetBytes = 0;
        lastSeq = 0;
        skippedLines = 0;
        events = [];
        reset = true;
      }

      if (stat.size === offsetBytes) {
        return {
          reset,
          added: [],
          allEvents: [...events],
          lastSeq,
          skippedLines,
        };
      }

      const bytesToRead = stat.size - offsetBytes;
      const chunk = readByteRange(eventsPath, offsetBytes, bytesToRead);
      const lastNewlineIdx = chunk.lastIndexOf(0x0a);

      if (lastNewlineIdx === -1) {
        // Incomplete trailing line on disk — wait until newline arrives so we never split UTF-8 bytes
        return {
          reset,
          added: [],
          allEvents: [...events],
          lastSeq,
          skippedLines,
        };
      }

      const completeSlice = chunk.subarray(0, lastNewlineIdx + 1);
      offsetBytes += lastNewlineIdx + 1;

      const text = completeSlice.toString("utf8");
      const lines = text.split(/\r?\n/);
      const added = [];

      for (const line of lines) {
        if (line.trim().length === 0) {
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          skippedLines += 1;
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          skippedLines += 1;
          continue;
        }
        const redactedRecord = redactValueDeep(parsed, secretValues);
        if (Number.isInteger(redactedRecord.seq) && redactedRecord.seq > lastSeq) {
          lastSeq = redactedRecord.seq;
        }
        events.push(redactedRecord);
        added.push(redactedRecord);
      }

      return {
        reset,
        added,
        allEvents: [...events],
        lastSeq,
        skippedLines,
      };
    },

    getSnapshot() {
      return {
        offsetBytes,
        lastSeq,
        skippedLines,
        events: [...events],
      };
    },
  };
}

/**
 * Validates and normalizes a quest-relative artifact path lexically BEFORE any filesystem call.
 * Returns `{ ok: true, normalizedRel }` or `{ ok: false, status: 403, code: "FORBIDDEN_PATH", error }`.
 */
export function validateArtifactRelPath(relPath) {
  const forbidden = (error = "Artifact path is forbidden by the read-only allowlist.") => ({
    ok: false,
    status: 403,
    code: "FORBIDDEN_PATH",
    error,
  });

  if (typeof relPath !== "string" || relPath.length === 0) {
    return forbidden("Artifact path must be a non-empty relative path.");
  }
  if (relPath.includes("\0")) {
    return forbidden("Artifact path contains NUL bytes.");
  }
  if (relPath.startsWith("/") || relPath.startsWith("\\")) {
    return forbidden("Absolute paths are not permitted.");
  }
  if (/^[A-Za-z]:/.test(relPath)) {
    return forbidden("Windows drive prefixes are not permitted.");
  }

  const normalizedRel = relPath.replace(/\\/g, "/");
  const segments = normalizedRel.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return forbidden("Path traversal or non-canonical segments are not permitted.");
  }

  if (FORBIDDEN_ROOT_FILES.has(normalizedRel.toLowerCase())) {
    return forbidden("Access to internal quest store files is forbidden.");
  }
  if (/^artifacts\/aborted-/i.test(normalizedRel)) {
    return forbidden("Rollback archive directories are forbidden.");
  }

  if (segments.length === 1) {
    if (ROOT_ALLOWED_FILES.has(segments[0])) {
      return { ok: true, normalizedRel };
    }
    return forbidden();
  }

  if (segments.length === 2) {
    const [dir, file] = segments;
    if (dir === "artifacts") {
      if (ARTIFACT_EXACT_FILES.has(file) || ARTIFACT_FILE_PATTERNS.some((re) => re.test(file))) {
        return { ok: true, normalizedRel };
      }
      return forbidden();
    }
    if (dir === "drafts") {
      if (DRAFT_FILE_RE.test(file)) {
        return { ok: true, normalizedRel };
      }
      return forbidden();
    }
    if (dir === "logs") {
      if (LOG_FILE_RE.test(file)) {
        return { ok: true, normalizedRel };
      }
      return forbidden();
    }
    return forbidden();
  }

  // Reject any nested path deeper than 1 level under artifacts/, drafts/, logs/
  return forbidden("Nested artifact subdirectories are not permitted.");
}

export function isAllowedArtifactRelPath(relPath) {
  return validateArtifactRelPath(relPath).ok;
}

function trimIncompleteTrailingUtf8(buf) {
  const len = buf.length;
  if (len === 0) {
    return buf;
  }

  // Scan back past up to 3 continuation bytes (10xxxxxx) to locate the start of the final code point.
  let idx = len - 1;
  let continuations = 0;
  while (idx >= 0 && continuations < 3 && (buf[idx] & 0xc0) === 0x80) {
    idx -= 1;
    continuations += 1;
  }

  if (idx < 0) {
    return buf.subarray(0, 0);
  }

  const lead = buf[idx];
  let expectedLen = 0;
  if ((lead & 0x80) === 0x00) {
    expectedLen = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4;
  } else {
    // Orphan continuation byte at start of scan window; drop from idx onward
    return buf.subarray(0, idx);
  }

  const actualLen = len - idx;
  if (actualLen < expectedLen) {
    return buf.subarray(0, idx);
  }
  return buf;
}

function isContainedInRealRoot(realRoot, realTarget) {
  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normTarget.startsWith(rootPrefix);
}

/**
 * Strictly lexical-first, realpath-verified, bounded, UTF-8-safe redacted artifact reader.
 */
export function readQuestArtifactPreview(
  questDir,
  relPath,
  { secretValues = [], maxBytes = DEFAULT_MAX_PREVIEW_BYTES } = {}
) {
  // Step 1: Lexical & allowlist validation BEFORE touching the filesystem
  const lexical = validateArtifactRelPath(relPath);
  if (!lexical.ok) {
    return lexical;
  }

  const normalizedRel = lexical.normalizedRel;
  const rootAbs = path.resolve(questDir);
  const targetAbs = path.resolve(rootAbs, normalizedRel);
  const relFromRoot = path.relative(rootAbs, targetAbs);
  if (relFromRoot === "" || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      error: "Artifact path escapes quest directory.",
    };
  }

  // Step 2: Existence & realpath containment verification
  let lstat;
  try {
    lstat = fs.lstatSync(targetAbs);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Artifact not found: ${normalizedRel}`,
      };
    }
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      error: "Unable to inspect artifact path.",
    };
  }

  if (!lstat.isFile() && !lstat.isSymbolicLink()) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      error: "Only regular text artifacts may be previewed.",
    };
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(rootAbs);
  } catch {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      error: "Quest directory not found.",
    };
  }

  if (lstat.isSymbolicLink()) {
    // Check raw symlink target first in case it's a dangling symlink escaping questDir
    try {
      const linkTarget = fs.readlinkSync(targetAbs);
      const realTargetDir = path.dirname(path.resolve(realRoot, normalizedRel));
      const resolvedLink = path.resolve(realTargetDir, linkTarget);
      if (!isContainedInRealRoot(realRoot, resolvedLink)) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN_PATH",
          error: "Symlink artifact escapes quest directory.",
        };
      }
    } catch {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
        error: "Unable to verify symlink artifact.",
      };
    }
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(targetAbs);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Artifact not found: ${normalizedRel}`,
      };
    }
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      error: "Unable to resolve artifact realpath.",
    };
  }

  if (!isContainedInRealRoot(realRoot, realTarget)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      error: "Resolved artifact path escapes quest directory.",
    };
  }

  let realStat;
  try {
    realStat = fs.statSync(realTarget);
  } catch {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      error: `Artifact not found: ${normalizedRel}`,
    };
  }

  if (!realStat.isFile()) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      error: "Resolved artifact is not a regular file.",
    };
  }

  // Step 3: Bounded UTF-8-safe read & redaction
  const cap = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_PREVIEW_BYTES;
  const totalBytes = realStat.size;
  const bytesToRead = Math.min(totalBytes, cap);
  const truncated = totalBytes > cap;

  let rawBuf = Buffer.alloc(0);
  if (bytesToRead > 0) {
    const fd = fs.openSync(realTarget, "r");
    try {
      const buf = Buffer.allocUnsafe(bytesToRead);
      let totalRead = 0;
      while (totalRead < bytesToRead) {
        const n = fs.readSync(fd, buf, totalRead, bytesToRead - totalRead, totalRead);
        if (n === 0) {
          break;
        }
        totalRead += n;
      }
      rawBuf = totalRead === bytesToRead ? buf : buf.subarray(0, totalRead);
    } finally {
      fs.closeSync(fd);
    }
  }

  const safeBuf = truncated ? trimIncompleteTrailingUtf8(rawBuf) : rawBuf;
  const decodedText = safeBuf.toString("utf8");
  const redactedContent = redact(decodedText, secretValues);

  let contentType = "text/plain; charset=utf-8";
  if (normalizedRel.endsWith(".json")) {
    contentType = "application/json; charset=utf-8";
  } else if (normalizedRel.endsWith(".md")) {
    contentType = "text/markdown; charset=utf-8";
  }

  let parsedJson;
  if (!truncated && normalizedRel.endsWith(".json")) {
    try {
      parsedJson = redactValueDeep(JSON.parse(decodedText), secretValues);
    } catch {
      parsedJson = undefined;
    }
  }

  return {
    ok: true,
    relPath: normalizedRel,
    contentType,
    truncated,
    totalBytes,
    content: redactedContent,
    ...(parsedJson !== undefined ? { parsedJson } : {}),
  };
}

function numericSuffix(name, re) {
  const m = name.match(re);
  return m ? Number(m[1]) : 0;
}

/**
 * Discovers strictly allowlisted top-level artifacts and Bard drafts inside `questDir`.
 * Never lists or descends into `artifacts/aborted-*` or `state.json`.
 */
export function discoverQuestArtifacts(questDir, state = {}, secretValues = []) {
  const results = [];
  const rootAbs = path.resolve(questDir);

  let realRoot = null;
  try {
    realRoot = fs.realpathSync(rootAbs);
  } catch {
    return [];
  }

  const safeStatContainedFile = (relPath) => {
    const absPath = path.resolve(rootAbs, relPath);
    try {
      const lstat = fs.lstatSync(absPath);
      if (!lstat.isFile() && !lstat.isSymbolicLink()) {
        return null;
      }
      const realTarget = fs.realpathSync(absPath);
      if (!isContainedInRealRoot(realRoot, realTarget)) {
        return null;
      }
      const st = fs.statSync(realTarget);
      if (!st.isFile()) {
        return null;
      }
      return { absPath, realTarget, stat: st };
    } catch {
      return null;
    }
  };

  // Root allowlisted files: spec.md, design.md, events.jsonl
  for (const rootFile of ["spec.md", "design.md", "events.jsonl"]) {
    const info = safeStatContainedFile(rootFile);
    if (!info) {
      continue;
    }
    const meta = {};
    if (rootFile === "spec.md" || rootFile === "design.md") {
      try {
        const text = fs.readFileSync(info.realTarget, "utf8");
        meta.unresolvedCheckpoints = findUnresolvedCheckpoints(redact(text, secretValues));
      } catch {
        meta.unresolvedCheckpoints = [];
      }
    }
    results.push({
      id: rootFile,
      category: rootFile === "events.jsonl" ? "chronicle" : "spec",
      label:
        rootFile === "spec.md"
          ? "Battle Plan (spec.md)"
          : rootFile === "design.md"
            ? "Visual & UX Design (design.md)"
            : "Quest Chronicle (events.jsonl)",
      relPath: rootFile,
      absPath: info.absPath,
      sizeBytes: info.stat.size,
      updatedAt: info.stat.mtime.toISOString(),
      meta,
    });
  }

  // Top-level artifacts/ (strictly non-recursive; never descends into aborted-*)
  const artifactsDir = path.join(rootAbs, "artifacts");
  let artifactEntries = [];
  try {
    artifactEntries = fs.readdirSync(artifactsDir, { withFileTypes: true });
  } catch {
    artifactEntries = [];
  }

  const artifactFiles = artifactEntries
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => isAllowedArtifactRelPath(`artifacts/${name}`));

  artifactFiles.sort((a, b) => {
    const gA = GAUNTLET_REPORT_RE.test(a);
    const gB = GAUNTLET_REPORT_RE.test(b);
    if (gA && gB) return numericSuffix(a, GAUNTLET_REPORT_RE) - numericSuffix(b, GAUNTLET_REPORT_RE);

    const rA = REVIEW_REPORT_RE.test(a);
    const rB = REVIEW_REPORT_RE.test(b);
    if (rA && rB) return numericSuffix(a, REVIEW_REPORT_RE) - numericSuffix(b, REVIEW_REPORT_RE);

    const wpA = WAVE_PLAN_RE.test(a);
    const wpB = WAVE_PLAN_RE.test(b);
    if (wpA && wpB) return numericSuffix(a, WAVE_PLAN_RE) - numericSuffix(b, WAVE_PLAN_RE);

    const wPatchA = WAVE_PATCH_RE.exec(a);
    const wPatchB = WAVE_PATCH_RE.exec(b);
    if (wPatchA && wPatchB) {
      const attDiff = Number.parseInt(wPatchA[1], 10) - Number.parseInt(wPatchB[1], 10);
      if (attDiff !== 0) return attDiff;
      return Number.parseInt(wPatchA[2], 10) - Number.parseInt(wPatchB[2], 10);
    }

    const pA = ATTEMPT_PATCH_RE.test(a);
    const pB = ATTEMPT_PATCH_RE.test(b);
    if (pA && pB) return numericSuffix(a, ATTEMPT_PATCH_RE) - numericSuffix(b, ATTEMPT_PATCH_RE);

    const wnA = WORKER_NOTES_RE.exec(a);
    const wnB = WORKER_NOTES_RE.exec(b);
    if (wnA && wnB) {
      const attDiff = Number.parseInt(wnA[1], 10) - Number.parseInt(wnB[1], 10);
      if (attDiff !== 0) return attDiff;
      const waveDiff = Number.parseInt(wnA[2], 10) - Number.parseInt(wnB[2], 10);
      if (waveDiff !== 0) return waveDiff;
      return wnA[3].localeCompare(wnB[3]);
    }

    const nA = ARTIFICER_NOTES_RE.test(a);
    const nB = ARTIFICER_NOTES_RE.test(b);
    if (nA && nB) return numericSuffix(a, ARTIFICER_NOTES_RE) - numericSuffix(b, ARTIFICER_NOTES_RE);

    return a.localeCompare(b);
  });

  for (const name of artifactFiles) {
    const relPath = `artifacts/${name}`;
    const info = safeStatContainedFile(relPath);
    if (!info) {
      continue;
    }

    let category = "artifacts";
    let label = name;
    let meta = {};

    if (GAUNTLET_REPORT_RE.test(name)) {
      category = "gauntlet";
      const num = numericSuffix(name, GAUNTLET_REPORT_RE);
      label = `Gauntlet Report #${num}`;
      try {
        const parsed = JSON.parse(fs.readFileSync(info.realTarget, "utf8"));
        const commands = Array.isArray(parsed?.commands)
          ? parsed.commands.map((c) => ({
              name: String(c?.name ?? ""),
              required: Boolean(c?.required),
              exitCode: c?.exitCode ?? null,
              durationMs: c?.durationMs ?? null,
              passed: Boolean(c?.passed),
            }))
          : [];
        meta = {
          attempt: Number.isInteger(parsed?.attempt) ? parsed.attempt : num,
          verdict: parsed?.verdict ?? null,
          preflightOk: parsed?.preflightOk ?? null,
          commands,
        };
      } catch {
        meta = { attempt: num, verdict: null, preflightOk: null, commands: [] };
      }
    } else if (REVIEW_REPORT_RE.test(name)) {
      category = "paladin";
      // Attempt number lives solely in the filename (review-report-<N>.json has no top-level attempt field)
      const attemptNum = numericSuffix(name, REVIEW_REPORT_RE);
      label = `Paladin Review #${attemptNum}`;
      try {
        const parsed = JSON.parse(fs.readFileSync(info.realTarget, "utf8"));
        const findingCounts = { blocker: 0, major: 0, nit: 0 };
        if (Array.isArray(parsed?.findings)) {
          for (const f of parsed.findings) {
            if (f?.severity === "blocker") findingCounts.blocker += 1;
            else if (f?.severity === "major") findingCounts.major += 1;
            else if (f?.severity === "nit") findingCounts.nit += 1;
          }
        }
        meta = {
          attempt: attemptNum,
          verdict: parsed?.verdict ?? null,
          summary: String(parsed?.summary ?? ""),
          findingCounts,
        };
      } catch {
        meta = {
          attempt: attemptNum,
          verdict: null,
          summary: "",
          findingCounts: { blocker: 0, major: 0, nit: 0 },
        };
      }
    } else if (WAVE_PLAN_RE.test(name)) {
      category = "artifacts";
      const num = numericSuffix(name, WAVE_PLAN_RE);
      label = `Wave Plan #${num}`;
      meta = { attempt: num };
    } else if (WAVE_PATCH_RE.test(name)) {
      category = "patches";
      const match = WAVE_PATCH_RE.exec(name);
      const attemptNum = Number.parseInt(match[1], 10);
      const waveNum = Number.parseInt(match[2], 10);
      label = `Attempt #${attemptNum} Wave #${waveNum} Patch`;
      meta = { attempt: attemptNum, wave: waveNum };
    } else if (ATTEMPT_PATCH_RE.test(name)) {
      category = "patches";
      const num = numericSuffix(name, ATTEMPT_PATCH_RE);
      label = `Attempt #${num} Patch`;
      meta = { attempt: num };
    } else if (WORKER_NOTES_RE.test(name)) {
      category = "patches";
      const match = WORKER_NOTES_RE.exec(name);
      const attemptNum = Number.parseInt(match[1], 10);
      const waveNum = Number.parseInt(match[2], 10);
      const taskId = match[3];
      label = `Artificer Notes #${attemptNum} W${waveNum} (${taskId})`;
      meta = { attempt: attemptNum, wave: waveNum, taskId };
    } else if (ARTIFICER_NOTES_RE.test(name)) {
      category = "patches";
      const num = numericSuffix(name, ARTIFICER_NOTES_RE);
      label = `Artificer Notes #${num}`;
      meta = { attempt: num };
    } else if (REVIEW_DIFF_RE.test(name)) {
      category = "patches";
      const num = numericSuffix(name, REVIEW_DIFF_RE);
      label = `Review Diff #${num}`;
      meta = { attempt: num };
    } else if (DESIGN_REV_RE.test(name)) {
      category = "spec";
      const num = numericSuffix(name, DESIGN_REV_RE);
      label = `Design Revision #${num}`;
      meta = { revision: num };
    } else if (
      name === "spec.draft.md" ||
      name === "goldfish-summary.md" ||
      name.startsWith("goldfish-") ||
      name === "spec-diff.patch" ||
      name === "design-diff.patch" ||
      name === "context-pack.md"
    ) {
      category = "spec";
    } else if (name === "pr-body.md") {
      category = "patches";
      label = "Pull Request Body";
    } else if (name === "handoff-hooks.patch") {
      category = "patches";
      label = "Handoff Hooks Patch";
    }

    results.push({
      id: relPath,
      category,
      label,
      relPath,
      absPath: info.absPath,
      sizeBytes: info.stat.size,
      updatedAt: info.stat.mtime.toISOString(),
      meta,
    });
  }

  // Top-level drafts/: Bard articles (article-<lang>.md)
  const draftsDir = path.join(rootAbs, "drafts");
  let draftEntries = [];
  try {
    draftEntries = fs.readdirSync(draftsDir, { withFileTypes: true });
  } catch {
    draftEntries = [];
  }

  const draftFiles = draftEntries
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => DRAFT_FILE_RE.test(name))
    .sort((a, b) => a.localeCompare(b));

  for (const name of draftFiles) {
    const relPath = `drafts/${name}`;
    const info = safeStatContainedFile(relPath);
    if (!info) {
      continue;
    }
    const langMatch = name.match(DRAFT_FILE_RE);
    const lang = langMatch ? langMatch[1] : "";
    results.push({
      id: relPath,
      category: "bard",
      label: `Bard Ballad (${lang})`,
      relPath,
      absPath: info.absPath,
      sizeBytes: info.stat.size,
      updatedAt: info.stat.mtime.toISOString(),
      meta: { lang },
    });
  }

  // Top-level logs/: flat .log, .txt, .md, .json files only
  const logsDir = path.join(rootAbs, "logs");
  let logEntries = [];
  try {
    logEntries = fs.readdirSync(logsDir, { withFileTypes: true });
  } catch {
    logEntries = [];
  }

  const logFiles = logEntries
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => LOG_FILE_RE.test(name))
    .sort((a, b) => a.localeCompare(b));

  for (const name of logFiles) {
    const relPath = `logs/${name}`;
    const info = safeStatContainedFile(relPath);
    if (!info) {
      continue;
    }
    results.push({
      id: relPath,
      category: "logs",
      label: name,
      relPath,
      absPath: info.absPath,
      sizeBytes: info.stat.size,
      updatedAt: info.stat.mtime.toISOString(),
      meta: {},
    });
  }

  return redactValueDeep(results, secretValues);
}

/**
 * Loads full redacted detail for a single quest: ViewModel, chronicle events, and allowlisted artifacts.
 */
export async function loadQuestDetail(
  guildRoot,
  questId,
  { repoSlugFilter = null, secretValues = null, lockOptions = {} } = {}
) {
  if (!isValidQuestId(questId)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_QUEST_ID",
      error: "Invalid questId parameter.",
    };
  }
  if (repoSlugFilter !== null && repoSlugFilter !== undefined && repoSlugFilter !== "") {
    if (!isValidRepoSlug(repoSlugFilter)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_REPO_SLUG",
        error: "Invalid repo parameter.",
      };
    }
  }

  const resolved = resolveQuestDirectory(guildRoot, questId, repoSlugFilter || null);
  if (resolved.status === "not_found") {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      error: `Quest not found: ${questId}`,
    };
  }
  if (resolved.status === "ambiguous") {
    return {
      ok: false,
      status: 409,
      code: "AMBIGUOUS_QUEST_ID",
      error: `Quest "${questId}" exists in multiple repositories. Pass ?repo=<repoSlug> to disambiguate.`,
      matches: resolved.matches.map((m) => m.repoSlug),
    };
  }
  if (resolved.status !== "ok") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_QUEST_ID",
      error: resolved.error || "Invalid quest lookup.",
    };
  }

  const secrets = secretValues ?? loadObserverSecrets(guildRoot);
  const stateRes = await readQuestStateSafe(resolved.questDir);
  if (!stateRes.ok) {
    return {
      ok: false,
      status: stateRes.code === "ENOENT" ? 404 : 503,
      code: stateRes.code,
      error: stateRes.error,
    };
  }

  const tailer = createEventTailer(resolved.eventsPath, { secretValues: secrets });
  const polled = tailer.poll();
  const artifacts = discoverQuestArtifacts(resolved.questDir, stateRes.state, secrets);
  const retryLimits = loadRepoRetryLimits(guildRoot, resolved.repoSlug);
  const lockInfo = readRepoLockInfo(guildRoot, resolved.repoSlug, questId, lockOptions);

  const viewModel = redactValueDeep(
    buildQuestViewModel({
      state: stateRes.state,
      events: polled.allEvents,
      artifacts,
      lockInfo,
      retryLimits,
    }),
    secrets
  );

  return {
    ok: true,
    questDir: resolved.questDir,
    repoSlug: resolved.repoSlug,
    viewModel,
    events: polled.allEvents,
    artifacts,
    lastSeq: polled.lastSeq,
    skippedLines: polled.skippedLines,
  };
}
