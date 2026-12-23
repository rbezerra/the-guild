/**
 * Shared isomorphic RPG ViewModel & Replay projector for The Guild Visual Observer.
 * Pure ES module with zero Node.js built-ins so both Node (`reader.mjs`) and the
 * browser (`app.js`) derive identical stage pipelines, party states, Boss HP,
 * retry budgets, and status banners.
 */

export const STAGE_ORDER = Object.freeze([
  "ANALYZING",
  "DESIGNING",
  "AWAITING_SPEC_APPROVAL",
  "IMPLEMENTING",
  "GAUNTLET",
  "PALADIN",
  "PR_PUBLISHING",
  "AWAITING_PR_APPROVAL",
  "COMPLETED",
]);

export const PARTY_ROLES = Object.freeze([
  "sage",
  "goldfish",
  "illusionist",
  "artificer",
  "gauntlet",
  "paladin",
  "bard",
]);

export const DEFAULT_RETRY_LIMITS_FALLBACK = Object.freeze({
  spec: 5,
  illusionist: 3,
  gauntlet: 3,
  paladin: 2,
  prRework: 2,
  maxArtificerAttempts: 5,
});

const STAGE_METADATA = Object.freeze({
  ANALYZING: { label: "Analyze", shortLabel: "ANL" },
  DESIGNING: { label: "Design", shortLabel: "DES" },
  AWAITING_SPEC_APPROVAL: { label: "Checkpoint 1", shortLabel: "CP1" },
  IMPLEMENTING: { label: "Forge", shortLabel: "IMP" },
  GAUNTLET: { label: "Gauntlet", shortLabel: "GNT" },
  PALADIN: { label: "Paladin", shortLabel: "PAL" },
  PR_PUBLISHING: { label: "Publish PR", shortLabel: "PUB" },
  AWAITING_PR_APPROVAL: { label: "Checkpoint 2", shortLabel: "CP2" },
  COMPLETED: { label: "Victory", shortLabel: "WIN" },
});

const ROLE_METADATA = Object.freeze({
  sage: { name: "Sage", title: "Spec Analyst" },
  goldfish: { name: "Goldfish", title: "Fresh-Context Council" },
  illusionist: { name: "Illusionist", title: "UI/UX Designer" },
  artificer: { name: "Artificer", title: "Implementation Smith" },
  gauntlet: { name: "Gauntlet", title: "Automated QA Gate" },
  paladin: { name: "Paladin", title: "Pre-PR Reviewer" },
  bard: { name: "Bard", title: "Chronicle Writer" },
});

const BARD_DRAFT_RE = /^drafts\/article-([A-Za-z0-9_-]+)\.md$/i;
const BARD_ELIGIBLE_STATES = new Set(["COMPLETED", "AWAITING_PR_APPROVAL", "ABORTED"]);

const ROOT_ALLOWED_FILES = new Set(["spec.md", "design.md", "events.jsonl"]);
const FORBIDDEN_ROOT_FILES = new Set(["state.json", "spec.baseline.md", "design.baseline.md"]);

const ARTIFACT_EXACT_FILES = new Set([
  "spec.draft.md",
  "goldfish-summary.md",
  "spec-diff.patch",
  "design-diff.patch",
  "handoff-hooks.patch",
  "pr-body.md",
  "pr-feedback.md",
  "context-pack.md",
]);

const ARTIFACT_FILE_PATTERNS = Object.freeze([
  /^goldfish-[A-Za-z0-9._-]+\.md$/,
  /^gauntlet-report-\d+\.json$/,
  /^review-report-\d+\.json$/,
  /^attempt-\d+\.patch$/,
  /^attempt-\d+-wave-\d+\.patch$/i,
  /^artificer-attempt-\d+\.md$/,
  /^artificer-attempt-\d+-w\d+-[A-Za-z0-9_-]+\.md$/i,
  /^wave-plan-\d+\.json$/i,
  /^review-diff-\d+\.patch$/,
  /^spec-rev-\d+\.md$/,
  /^design-rev-\d+\.md$/,
]);

const DRAFT_FILE_RE = /^article-([A-Za-z0-9_-]+)\.md$/;
const LOG_FILE_RE = /^[A-Za-z0-9._-]+\.(?:log|txt|md|json)$/i;
const GOLD_PERSONA_ORDER = Object.freeze([
  "sage",
  "goldfish",
  "illusionist",
  "artificer",
  "paladin",
  "bard",
]);
const IN_ATTEMPT_EVENT_TYPES = new Set([
  "attempt_started",
  "wave_plan_ready",
  "wave_started",
  "worker_completed",
  "wave_checkpointed",
]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwnProp(obj, key) {
  return obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function readBucketNum(bucket, key) {
  if (!isPlainObject(bucket)) {
    return 0;
  }
  const val = getOwnProp(bucket, key);
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : 0;
}

function pickFiniteNumber(obj, camelKey, snakeKey) {
  if (Object.hasOwn(obj, camelKey)) {
    const val = obj[camelKey];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  if (Object.hasOwn(obj, snakeKey)) {
    const val = obj[snakeKey];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

function clampTokenCount(value) {
  if (value === null || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.max(0, Math.round(value));
}

function formatIntWithCommas(value) {
  const safe =
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.round(value)
      : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function computeSharePct(tokens, totalTokens) {
  if (totalTokens <= 0 || tokens <= 0) {
    return 0;
  }
  return Math.round((tokens / totalTokens) * 1000) / 10;
}

function goldPersonaRank(personaId) {
  const idx = GOLD_PERSONA_ORDER.indexOf(personaId);
  return idx === -1 ? GOLD_PERSONA_ORDER.length : idx;
}

function normalizeGoldPersonaId(raw) {
  if (typeof raw !== "string") {
    return "guild";
  }
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : "guild";
}

function formatPersonaDisplayName(personaId) {
  if (Object.hasOwn(ROLE_METADATA, personaId)) {
    return ROLE_METADATA[personaId].name;
  }
  if (personaId === "guild") {
    return "Guild";
  }
  return personaId ? personaId.charAt(0).toUpperCase() + personaId.slice(1) : "Guild";
}

function resolveEventTaskName(ev, fallbackPersona) {
  for (const candidate of [ev?.step, ev?.taskId, ev?.lens, ev?.eventType]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return fallbackPersona || "unknown";
}

/**
 * Normalizes a raw event or adapter usage payload (camelCase or snake_case) into
 * canonical non-negative token counters. Returns `null` when invalid or empty.
 */
export function normalizeEventUsage(rawUsage, { defaultEstimated = false } = {}) {
  if (!isPlainObject(rawUsage)) {
    return null;
  }

  const rawInput = pickFiniteNumber(rawUsage, "inputTokens", "input_tokens");
  const rawOutput = pickFiniteNumber(rawUsage, "outputTokens", "output_tokens");
  const rawThinking = pickFiniteNumber(rawUsage, "thinkingTokens", "thinking_tokens");
  const rawCacheRead = pickFiniteNumber(rawUsage, "cacheReadTokens", "cache_read_tokens");
  const rawTotal = pickFiniteNumber(rawUsage, "totalTokens", "total_tokens");

  const hasValidMetric = [rawInput, rawOutput, rawThinking, rawCacheRead, rawTotal].some(
    (v) => v !== null && v >= 0
  );
  if (!hasValidMetric) {
    return null;
  }

  const inputTokens = clampTokenCount(rawInput);
  const outputTokens = clampTokenCount(rawOutput);
  const thinkingTokens = clampTokenCount(rawThinking);
  const cacheReadTokens = clampTokenCount(rawCacheRead);
  const componentSum = inputTokens + outputTokens + thinkingTokens + cacheReadTokens;

  let totalTokens = componentSum;
  if (rawTotal !== null && rawTotal >= 0) {
    const roundedTotal = Math.round(rawTotal);
    if (roundedTotal > 0 || componentSum === 0) {
      totalTokens = roundedTotal;
    }
  }

  const rawCost = pickFiniteNumber(rawUsage, "costUsd", "cost_usd");
  const estimated =
    typeof rawUsage.estimated === "boolean"
      ? rawUsage.estimated
      : Boolean(defaultEstimated);

  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    totalTokens,
    ...(rawCost !== null && rawCost >= 0 ? { costUsd: rawCost } : {}),
    estimated,
  };
}

/**
 * Formats a token count as compact Gold (`850g`, `12.4k g`, `1.25M g`, or `~150g`).
 */
export function formatGoldCompact(n, { estimated = false, suffix = "g" } = {}) {
  const safe =
    typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  const prefix = estimated ? "~" : "";
  const unit = suffix === "gold" ? "g" : suffix;

  if (safe < 1000) {
    if (!unit) {
      return `${prefix}${safe}`;
    }
    return unit === "g" ? `${prefix}${safe}g` : `${prefix}${safe} ${unit}`;
  }

  if (safe < 999_950) {
    const scaled = `${(safe / 1000).toFixed(1)}k`;
    return unit ? `${prefix}${scaled} ${unit}` : `${prefix}${scaled}`;
  }

  const scaled = `${(safe / 1_000_000).toFixed(2)}M`;
  return unit ? `${prefix}${scaled} ${unit}` : `${prefix}${scaled}`;
}

/**
 * Formats a token count as exact comma-grouped Gold (`42,850 gold`, `20,100g`, `~150 gold`).
 */
export function formatGoldExact(n, { estimated = false, suffix = "gold" } = {}) {
  const safe =
    typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  const prefix = estimated ? "~" : "";
  const formatted = formatIntWithCommas(safe);
  if (!suffix) {
    return `${prefix}${formatted}`;
  }
  return suffix === "g" ? `${prefix}${formatted}g` : `${prefix}${formatted} ${suffix}`;
}

/**
 * Formats token component breakdown (`in 1,200 · out 350 · think 100 · cache 800`).
 */
export function formatGoldBreakdown(usage, { includeZero = false } = {}) {
  if (!usage || typeof usage !== "object") {
    return "";
  }
  const inputTokens = clampTokenCount(
    pickFiniteNumber(usage, "inputTokens", "input_tokens")
  );
  const outputTokens = clampTokenCount(
    pickFiniteNumber(usage, "outputTokens", "output_tokens")
  );
  const thinkingTokens = clampTokenCount(
    pickFiniteNumber(usage, "thinkingTokens", "thinking_tokens")
  );
  const cacheReadTokens = clampTokenCount(
    pickFiniteNumber(usage, "cacheReadTokens", "cache_read_tokens")
  );

  const parts = [
    `in ${formatIntWithCommas(inputTokens)}`,
    `out ${formatIntWithCommas(outputTokens)}`,
  ];
  if (includeZero || thinkingTokens > 0) {
    parts.push(`think ${formatIntWithCommas(thinkingTokens)}`);
  }
  if (includeZero || cacheReadTokens > 0) {
    parts.push(`cache ${formatIntWithCommas(cacheReadTokens)}`);
  }
  return parts.join(" · ");
}

function createEmptyGoldBucket({ includeTasks = false } = {}) {
  /** @type {{ inputTokens: number, outputTokens: number, thinkingTokens: number, cacheReadTokens: number, totalTokens: number, calls: number, estimatedCalls: number, unmeasuredCalls: number, durationMs: number, tasks?: Record<string, any> }} */
  const bucket = {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    calls: 0,
    estimatedCalls: 0,
    unmeasuredCalls: 0,
    durationMs: 0,
  };
  if (includeTasks) {
    bucket.tasks = Object.create(null);
  }
  return bucket;
}

function createEmptyTokenUsageContainer() {
  return {
    totals: {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      calls: 0,
      estimatedCalls: 0,
      unmeasuredCalls: 0,
    },
    byPersona: Object.create(null),
  };
}

function addBucketMetrics(target, src, { includeDuration = true } = {}) {
  target.inputTokens += readBucketNum(src, "inputTokens");
  target.outputTokens += readBucketNum(src, "outputTokens");
  target.thinkingTokens += readBucketNum(src, "thinkingTokens");
  target.cacheReadTokens += readBucketNum(src, "cacheReadTokens");
  target.totalTokens += readBucketNum(src, "totalTokens");
  target.calls += readBucketNum(src, "calls");
  target.estimatedCalls += readBucketNum(src, "estimatedCalls");
  target.unmeasuredCalls += readBucketNum(src, "unmeasuredCalls");
  if (includeDuration) {
    target.durationMs += readBucketNum(src, "durationMs");
  }
}

function accumulateEventIntoTokenUsage(container, ev) {
  const usage = normalizeEventUsage(ev?.usage);
  if (!usage) {
    return;
  }

  const personaId = normalizeGoldPersonaId(ev?.actor);
  const taskName = resolveEventTaskName(ev, personaId);
  const durationMs =
    typeof ev?.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs >= 0
      ? Math.round(ev.durationMs)
      : 0;

  const delta = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    thinkingTokens: usage.thinkingTokens,
    cacheReadTokens: usage.cacheReadTokens,
    totalTokens: usage.totalTokens,
    calls: 1,
    estimatedCalls: usage.estimated ? 1 : 0,
    unmeasuredCalls: 0,
    durationMs,
  };

  addBucketMetrics(container.totals, delta, { includeDuration: false });

  let personaBucket = Object.hasOwn(container.byPersona, personaId)
    ? container.byPersona[personaId]
    : null;
  if (!personaBucket) {
    personaBucket = createEmptyGoldBucket({ includeTasks: true });
    container.byPersona[personaId] = personaBucket;
  }
  addBucketMetrics(personaBucket, delta, { includeDuration: true });

  let taskBucket = Object.hasOwn(personaBucket.tasks, taskName)
    ? personaBucket.tasks[taskName]
    : null;
  if (!taskBucket) {
    taskBucket = createEmptyGoldBucket({ includeTasks: false });
    personaBucket.tasks[taskName] = taskBucket;
  }
  addBucketMetrics(taskBucket, delta, { includeDuration: true });
}

function summarizeTokenUsageContainer(source) {
  const rawTotals = isPlainObject(source?.totals) ? source.totals : {};
  const totals = {
    inputTokens: readBucketNum(rawTotals, "inputTokens"),
    outputTokens: readBucketNum(rawTotals, "outputTokens"),
    thinkingTokens: readBucketNum(rawTotals, "thinkingTokens"),
    cacheReadTokens: readBucketNum(rawTotals, "cacheReadTokens"),
    totalTokens: readBucketNum(rawTotals, "totalTokens"),
    calls: readBucketNum(rawTotals, "calls"),
    estimatedCalls: readBucketNum(rawTotals, "estimatedCalls"),
    unmeasuredCalls: readBucketNum(rawTotals, "unmeasuredCalls"),
  };

  const grandTotal = totals.totalTokens;
  const estimated = totals.calls > 0 && totals.estimatedCalls > 0;
  const rawByPersona = isPlainObject(source?.byPersona) ? source.byPersona : {};

  // Merge persona & task buckets into prototype-safe maps
  const personaMap = Object.create(null);
  for (const rawPersonaKey of Object.keys(rawByPersona)) {
    const rawBucket = rawByPersona[rawPersonaKey];
    if (!isPlainObject(rawBucket)) {
      continue;
    }
    const personaId = normalizeGoldPersonaId(rawPersonaKey);
    let mergedPersona = Object.hasOwn(personaMap, personaId) ? personaMap[personaId] : null;
    if (!mergedPersona) {
      mergedPersona = createEmptyGoldBucket({ includeTasks: true });
      personaMap[personaId] = mergedPersona;
    }
    addBucketMetrics(mergedPersona, rawBucket, { includeDuration: true });

    const rawTasks = isPlainObject(rawBucket.tasks) ? rawBucket.tasks : null;
    if (rawTasks) {
      for (const taskKey of Object.keys(rawTasks)) {
        const rawTaskBucket = rawTasks[taskKey];
        if (!isPlainObject(rawTaskBucket)) {
          continue;
        }
        let mergedTask = Object.hasOwn(mergedPersona.tasks, taskKey)
          ? mergedPersona.tasks[taskKey]
          : null;
        if (!mergedTask) {
          mergedTask = createEmptyGoldBucket({ includeTasks: false });
          mergedPersona.tasks[taskKey] = mergedTask;
        }
        addBucketMetrics(mergedTask, rawTaskBucket, { includeDuration: true });
      }
    }
  }

  const personas = [];
  for (const personaId of Object.keys(personaMap)) {
    const pBucket = personaMap[personaId];
    const tasks = [];
    for (const taskName of Object.keys(pBucket.tasks)) {
      const tBucket = pBucket.tasks[taskName];
      tasks.push({
        task: taskName,
        totalTokens: tBucket.totalTokens,
        inputTokens: tBucket.inputTokens,
        outputTokens: tBucket.outputTokens,
        thinkingTokens: tBucket.thinkingTokens,
        cacheReadTokens: tBucket.cacheReadTokens,
        calls: tBucket.calls,
        estimated: tBucket.calls > 0 && tBucket.estimatedCalls > 0,
        unmeasuredCalls: tBucket.unmeasuredCalls,
        sharePct: computeSharePct(tBucket.totalTokens, grandTotal),
        durationMs: tBucket.durationMs,
      });
    }
    tasks.sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      if (b.calls !== a.calls) return b.calls - a.calls;
      return String(a.task).localeCompare(String(b.task));
    });

    personas.push({
      id: personaId,
      name: formatPersonaDisplayName(personaId),
      totalTokens: pBucket.totalTokens,
      inputTokens: pBucket.inputTokens,
      outputTokens: pBucket.outputTokens,
      thinkingTokens: pBucket.thinkingTokens,
      cacheReadTokens: pBucket.cacheReadTokens,
      calls: pBucket.calls,
      estimated: pBucket.calls > 0 && pBucket.estimatedCalls > 0,
      unmeasuredCalls: pBucket.unmeasuredCalls,
      durationMs: pBucket.durationMs,
      sharePct: computeSharePct(pBucket.totalTokens, grandTotal),
      isBottleneck: false,
      tasks,
    });
  }

  personas.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    const rankDiff = goldPersonaRank(a.id) - goldPersonaRank(b.id);
    if (rankDiff !== 0) return rankDiff;
    return String(a.id).localeCompare(String(b.id));
  });

  const bottleneckPersona =
    grandTotal > 0 && personas.length > 0 && personas[0].totalTokens > 0
      ? personas[0].id
      : null;

  for (const p of personas) {
    p.isBottleneck = bottleneckPersona !== null && p.id === bottleneckPersona;
  }

  let bottleneckTask = null;
  if (grandTotal > 0) {
    for (const p of personas) {
      for (const t of p.tasks) {
        if (t.totalTokens <= 0) {
          continue;
        }
        if (
          !bottleneckTask ||
          t.totalTokens > bottleneckTask.totalTokens ||
          (t.totalTokens === bottleneckTask.totalTokens &&
            (goldPersonaRank(p.id) < goldPersonaRank(bottleneckTask.persona) ||
              (goldPersonaRank(p.id) === goldPersonaRank(bottleneckTask.persona) &&
                String(t.task).localeCompare(String(bottleneckTask.task)) < 0)))
        ) {
          bottleneckTask = {
            persona: p.id,
            task: t.task,
            totalTokens: t.totalTokens,
            sharePct: t.sharePct,
          };
        }
      }
    }
  }

  return {
    total: totals.totalTokens,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    thinkingTokens: totals.thinkingTokens,
    cacheReadTokens: totals.cacheReadTokens,
    calls: totals.calls,
    estimated,
    unmeasuredCalls: totals.unmeasuredCalls,
    bottleneckPersona,
    bottleneckTask,
    personas,
  };
}

/**
 * Builds the Gold Ledger (per-persona & per-task token bottleneck breakdown).
 * Prefers `state.tokenUsage` when `calls > 0 || totalTokens > 0`, else falls back
 * to aggregating leaf chronicle `events` carrying `ev.usage`.
 */
export function buildGoldLedger(state, events = []) {
  const rawTokenUsage = isPlainObject(state?.tokenUsage) ? state.tokenUsage : null;
  const rawTotals = isPlainObject(rawTokenUsage?.totals) ? rawTokenUsage.totals : null;
  const hasStateUsage =
    rawTotals !== null &&
    (readBucketNum(rawTotals, "calls") > 0 || readBucketNum(rawTotals, "totalTokens") > 0);

  if (hasStateUsage) {
    return summarizeTokenUsageContainer(rawTokenUsage);
  }

  const container = createEmptyTokenUsageContainer();
  const safeEvents = Array.isArray(events) ? events : [];
  for (const ev of safeEvents) {
    if (ev && typeof ev === "object") {
      accumulateEventIntoTokenUsage(container, ev);
    }
  }
  return summarizeTokenUsageContainer(container);
}

function resolveActiveAttemptNumber(state, lastEvent) {
  if (Number.isInteger(state?.artificer?.activeAttempt)) {
    return state.artificer.activeAttempt;
  }
  if (IN_ATTEMPT_EVENT_TYPES.has(lastEvent?.eventType) && Number.isInteger(lastEvent.attempt)) {
    return lastEvent.attempt;
  }
  return (state?.retryCounts?.artificerAttempts ?? 0) + 1;
}

function extractActiveWaveProgress(state) {
  const art = state?.artificer;
  if (!art || typeof art !== "object" || !Number.isInteger(art.activeAttempt)) {
    return null;
  }
  const totalWaves = Number.isInteger(art.totalWaves) ? art.totalWaves : 0;
  if (totalWaves <= 0) {
    return null;
  }

  let completedWaves = Number.isInteger(art.completedWaves) ? art.completedWaves : null;
  let currentWaveIndex = Number.isInteger(art.currentWaveIndex) ? art.currentWaveIndex : null;
  let currentWaveName = typeof art.currentWaveName === "string" ? art.currentWaveName : null;
  let workersDone = Number.isInteger(art.workersDone) ? art.workersDone : 0;
  let workersTotal = Number.isInteger(art.workersTotal) ? art.workersTotal : 0;

  if (art.waves && typeof art.waves === "object") {
    const waveList = Object.values(art.waves).sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
    if (completedWaves === null) {
      completedWaves = waveList.filter(
        (w) => w?.status === "completed" || w?.status === "noop"
      ).length;
    }
    const runningWave = waveList.find((w) => w?.status === "running");
    if (runningWave) {
      if (currentWaveIndex === null && Number.isInteger(runningWave.index)) {
        currentWaveIndex = runningWave.index;
      }
      if (!currentWaveName && typeof runningWave.name === "string") {
        currentWaveName = runningWave.name;
      }
      if (workersTotal === 0 && runningWave.tasks && typeof runningWave.tasks === "object") {
        const taskList = Object.values(runningWave.tasks);
        workersDone = taskList.filter((t) => t?.status === "completed").length;
        workersTotal = taskList.length;
      }
    }
  }

  completedWaves = completedWaves ?? 0;
  if (currentWaveIndex === null) {
    currentWaveIndex = Math.min(totalWaves, Math.max(1, completedWaves));
  }

  return {
    activeAttempt: art.activeAttempt,
    mode: art.mode ?? "waves",
    maxWorkers: Number.isInteger(art.maxWorkers) ? art.maxWorkers : 1,
    totalWaves,
    completedWaves,
    currentWaveIndex,
    currentWaveName,
    workersDone,
    workersTotal,
  };
}

/**
 * Returns a trimmed URL string only when its protocol is strictly `http:` or `https:`.
 * Rejects `javascript:`, `file:`, `data:`, and malformed URLs.
 */
export function sanitizeHttpUrl(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
  } catch {
    return "";
  }
  return "";
}

/**
 * Safely truncates text to at most `maxChars` UTF-16 code units without splitting
 * a UTF-16 surrogate pair.
 */
export function truncateText(str, maxChars = 2048) {
  if (typeof str !== "string") {
    return "";
  }
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 2048;
  if (str.length <= limit) {
    return str;
  }
  let cut = Math.max(0, limit - 1);
  if (cut > 0) {
    const lastCode = str.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${str.slice(0, cut)}…`;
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

  return forbidden("Nested artifact subdirectories are not permitted.");
}

export function isAllowedArtifactRelPath(relPath) {
  return validateArtifactRelPath(relPath).ok;
}

export function isPreviewableArtifactRef(relPath) {
  return validateArtifactRelPath(relPath).ok;
}

/**
 * Safely formats any chronicle display field so plain objects or arrays never stringify
 * to `"[object Object]"`, while keeping plain strings untruncated when `maxChars <= 0`.
 */
export function formatChronicleText(value, maxChars = 0) {
  if (value === null || value === undefined) {
    return "";
  }
  const hasExplicitLimit = Number.isInteger(maxChars) && maxChars > 0;
  if (typeof value === "string") {
    return hasExplicitLimit ? truncateText(value, maxChars) : value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    const str = String(value);
    return hasExplicitLimit ? truncateText(str, maxChars) : str;
  }
  if (typeof value === "object") {
    try {
      const serialized = JSON.stringify(value);
      if (typeof serialized !== "string") {
        return "";
      }
      return truncateText(serialized, hasExplicitLimit ? maxChars : 1024);
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Normalizes a single `artifactRefs` entry (structured `{ name, path, sha256 }` object,
 * `{ relPath }` alias, plain string path, or partial/unexpected object) into a canonical
 * render descriptor with deterministic tooltip text and allowlist previewability.
 */
export function normalizeArtifactRef(rawRef) {
  if (typeof rawRef === "string") {
    if (rawRef.trim().length === 0) {
      return null;
    }
    const path = rawRef.replace(/\\/g, "/");
    const previewable = isPreviewableArtifactRef(path);
    const tooltip = previewable
      ? `Preview ${path}`
      : `${path} — Not previewable (read-only allowlist)`;
    return {
      path,
      name: null,
      sha256: null,
      label: path,
      tooltip,
      previewable,
    };
  }

  if (isPlainObject(rawRef)) {
    const rawPathProp = getOwnProp(rawRef, "path");
    const rawRelPathProp = getOwnProp(rawRef, "relPath");
    const rawPath =
      typeof rawPathProp === "string" && rawPathProp.trim().length > 0
        ? rawPathProp
        : typeof rawRelPathProp === "string" && rawRelPathProp.trim().length > 0
          ? rawRelPathProp
          : null;
    const path = rawPath !== null ? rawPath.replace(/\\/g, "/") : null;

    const rawName = getOwnProp(rawRef, "name");
    const name = typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : null;

    const rawSha = getOwnProp(rawRef, "sha256");
    const sha256 = typeof rawSha === "string" && rawSha.trim().length > 0 ? rawSha.trim() : null;
    const shaMeta = sha256 ? `sha256 ${sha256.slice(0, 12)}` : "";

    if (path !== null) {
      const previewable = isPreviewableArtifactRef(path);
      const label = path;
      const header = name ? `${name} (${path})` : path;
      const detail = [header, shaMeta].filter(Boolean).join(" · ");
      const tooltip = previewable
        ? `Preview ${detail}`
        : `${detail} — Not previewable (read-only allowlist)`;
      return {
        path,
        name,
        sha256,
        label,
        tooltip,
        previewable,
      };
    }

    if (name !== null) {
      const label = name;
      const detail = [name, shaMeta].filter(Boolean).join(" · ");
      const tooltip = `${detail} — Not previewable (no file path)`;
      return {
        path: null,
        name,
        sha256,
        label,
        tooltip,
        previewable: false,
      };
    }

    if (Object.keys(rawRef).length === 0) {
      return null;
    }

    const label = formatChronicleText(rawRef, 120);
    if (!label) {
      return null;
    }
    const tooltip = `${label} — Not previewable (unrecognized artifact reference)`;
    return {
      path: null,
      name: null,
      sha256,
      label,
      tooltip,
      previewable: false,
    };
  }

  return null;
}

/**
 * Normalizes an event's `artifactRefs` array, dropping empty/unusable entries.
 */
export function normalizeArtifactRefs(rawRefs) {
  if (!Array.isArray(rawRefs)) {
    return [];
  }
  const normalized = [];
  for (const rawRef of rawRefs) {
    const item = normalizeArtifactRef(rawRef);
    if (item !== null) {
      normalized.push(item);
    }
  }
  return normalized;
}

/**
 * Resolves the display commit SHA for a chronicle event: prefers `ev.gitSha`,
 * falling back to `ev.gitShaAfter` when non-empty and distinct from `ev.gitShaBefore`.
 */
export function resolveEventCommitSha(ev) {
  if (!isPlainObject(ev)) {
    return "";
  }
  const gitSha = getOwnProp(ev, "gitSha");
  if (typeof gitSha === "string" && gitSha.trim().length > 0) {
    return gitSha.trim();
  }
  const gitShaAfter = getOwnProp(ev, "gitShaAfter");
  if (typeof gitShaAfter === "string" && gitShaAfter.trim().length > 0) {
    const afterTrimmed = gitShaAfter.trim();
    const gitShaBefore = getOwnProp(ev, "gitShaBefore");
    const beforeTrimmed = typeof gitShaBefore === "string" ? gitShaBefore.trim() : "";
    if (afterTrimmed !== beforeTrimmed) {
      return afterTrimmed;
    }
  }
  return "";
}

function isRequestChangesEvent(ev) {
  if (!ev || ev.eventType !== "paladin_reviewed") {
    return false;
  }
  if (typeof ev.verdict === "string") {
    return ev.verdict.toUpperCase() === "REQUEST_CHANGES";
  }
  const text = `${ev.summary ?? ""} ${ev.outcome ?? ""}`;
  return /REQUEST_CHANGES/i.test(text);
}

function resolveAnalyzingSubphase(state) {
  const rev = String(state?.specRevision ?? 1);
  const revSubsteps = state?.substeps?.[rev] ?? {};
  const mode = revSubsteps.mode ?? (Number(rev) > 1 ? "revise" : "initial");
  const lenses = Array.isArray(state?.lenses) ? state.lenses : [];
  const lensMap = revSubsteps.lenses && typeof revSubsteps.lenses === "object" ? revSubsteps.lenses : {};
  const doneLenses = lenses.filter((lens) => Boolean(lensMap[lens])).length;
  const totalLenses = lenses.length;

  let activeActor = "sage";
  let subphase = "draft";

  if (mode === "revise") {
    activeActor = "sage";
    subphase = "revise";
  } else if (mode === "re_audit") {
    if (!revSubsteps.revise) {
      activeActor = "sage";
      subphase = "revise";
    } else if (totalLenses > 0 && doneLenses < totalLenses && !revSubsteps.summary) {
      activeActor = "goldfish";
      subphase = "lenses";
    } else {
      activeActor = "sage";
      subphase = "synthesize";
    }
  } else {
    // mode === "initial"
    if (!revSubsteps.draft) {
      activeActor = "sage";
      subphase = "draft";
    } else if (totalLenses > 0 && doneLenses < totalLenses && !revSubsteps.summary) {
      activeActor = "goldfish";
      subphase = "lenses";
    } else {
      activeActor = "sage";
      subphase = "synthesize";
    }
  }

  return {
    rev,
    mode,
    revSubsteps,
    doneLenses,
    totalLenses,
    activeActor,
    subphase,
  };
}

function inferLastReachedStage(state, events) {
  const failedState = state?.escalation?.failedState;
  if (failedState && STAGE_ORDER.includes(failedState)) {
    return failedState;
  }
  if (state?.interruptedState && STAGE_ORDER.includes(state.interruptedState)) {
    return state.interruptedState;
  }

  let reached = "ANALYZING";
  for (const ev of events) {
    switch (ev?.eventType) {
      case "quest_started":
      case "substep_completed":
      case "goldfish_completed":
        reached = "ANALYZING";
        break;
      case "spec_ready":
      case "spec_revised":
        reached = state?.illusionistEnabled ? "DESIGNING" : "AWAITING_SPEC_APPROVAL";
        break;
      case "illusionist_completed":
        reached = "AWAITING_SPEC_APPROVAL";
        break;
      case "spec_approved":
      case "attempt_started":
      case "wave_plan_ready":
      case "wave_started":
      case "worker_completed":
      case "wave_checkpointed":
        reached = "IMPLEMENTING";
        break;
      case "attempt_checkpointed":
      case "gauntlet_failed":
        reached = "GAUNTLET";
        break;
      case "gauntlet_passed":
        reached = state?.paladinEnabled ? "PALADIN" : "PR_PUBLISHING";
        break;
      case "paladin_reviewed":
        reached = isRequestChangesEvent(ev) ? "IMPLEMENTING" : "PR_PUBLISHING";
        break;
      case "handoff_hooks_applied":
      case "pr_squashed":
      case "pr_pushed":
        reached = "PR_PUBLISHING";
        break;
      case "pr_opened":
      case "pr_updated":
        reached = "AWAITING_PR_APPROVAL";
        break;
      case "pr_feedback_received":
        reached = "IMPLEMENTING";
        break;
      default:
        break;
    }
  }
  return reached;
}

function computeEncounterHp(effectiveStage, state, events, analyzingInfo) {
  const rawState = state?.state ?? "INIT";
  if (rawState === "COMPLETED") {
    return 0;
  }

  const stage =
    rawState === "ABORTED" || rawState === "FAILED"
      ? inferLastReachedStage(state, events)
      : effectiveStage;

  switch (stage) {
    case "INIT":
      return 100;
    case "ANALYZING": {
      if (analyzingInfo.subphase === "synthesize") {
        return 90;
      }
      if (analyzingInfo.subphase === "lenses" && analyzingInfo.totalLenses > 0) {
        const ratio = analyzingInfo.doneLenses / analyzingInfo.totalLenses;
        return Math.round(95 - ratio * 5);
      }
      return analyzingInfo.mode === "revise" ? 92 : 98;
    }
    case "DESIGNING":
      return 85;
    case "AWAITING_SPEC_APPROVAL":
      return 80;
    case "IMPLEMENTING": {
      const waveInfo = extractActiveWaveProgress(state);
      if (waveInfo && waveInfo.totalWaves > 0) {
        const clampedDone = Math.max(0, Math.min(waveInfo.totalWaves, waveInfo.completedWaves));
        return Math.round(75 - (clampedDone / waveInfo.totalWaves) * 25);
      }
      const checkpoints = events.filter((ev) => ev?.eventType === "attempt_checkpointed").length;
      const attempts = Math.max(state?.retryCounts?.artificerAttempts ?? 0, checkpoints);
      return Math.max(50, 75 - Math.min(25, attempts * 5));
    }
    case "GAUNTLET":
      return 35;
    case "PALADIN":
      return 20;
    case "PR_PUBLISHING":
      return 10;
    case "AWAITING_PR_APPROVAL":
      return 5;
    case "COMPLETED":
      return 0;
    default:
      return 100;
  }
}

function computeEncounterPosture(rawState, effectiveStage, lastEvent) {
  if (rawState === "COMPLETED") {
    return "defeated";
  }
  if (rawState === "ABORTED") {
    return "escaped";
  }
  if (rawState === "FAILED" || rawState === "BLOCKED_DM") {
    return "counter";
  }
  if (rawState === "PAUSED_QUOTA") {
    return "idle";
  }

  const recentCounter =
    lastEvent?.eventType === "gauntlet_failed" ||
    lastEvent?.eventType === "pr_feedback_received" ||
    isRequestChangesEvent(lastEvent);
  if (recentCounter && (effectiveStage === "IMPLEMENTING" || effectiveStage === "GAUNTLET")) {
    return "counter";
  }

  switch (effectiveStage) {
    case "IMPLEMENTING":
      return "hit";
    case "GAUNTLET":
      return "hit";
    case "PALADIN":
    case "PR_PUBLISHING":
    case "AWAITING_PR_APPROVAL":
      return "staggered";
    default:
      return "idle";
  }
}

function buildStagePipeline(state, events) {
  const currentState = state?.state ?? "INIT";
  const interruptedState = state?.interruptedState ?? null;
  const illusionistEnabled = Boolean(state?.illusionistEnabled);
  const paladinEnabled = Boolean(state?.paladinEnabled);

  const isPaused = currentState === "PAUSED_QUOTA";
  const isBlocked = currentState === "BLOCKED_DM";
  const isAborted = currentState === "ABORTED";
  const isFailed = currentState === "FAILED";
  const isCompleted = currentState === "COMPLETED";

  let effectiveStage = currentState;
  if (isPaused || isBlocked) {
    effectiveStage = interruptedState && STAGE_ORDER.includes(interruptedState)
      ? interruptedState
      : inferLastReachedStage(state, events);
  } else if (isAborted || isFailed) {
    effectiveStage = inferLastReachedStage(state, events);
  }

  const effectiveIdx = STAGE_ORDER.indexOf(effectiveStage);

  const stages = STAGE_ORDER.map((stageId, idx) => {
    const meta = STAGE_METADATA[stageId];
    const isDisabledOptional =
      (stageId === "DESIGNING" && !illusionistEnabled) ||
      (stageId === "PALADIN" && !paladinEnabled);

    let status = "pending";

    if (isDisabledOptional && stageId !== effectiveStage) {
      status = "skipped";
    } else if (isCompleted) {
      status = "done";
    } else if (currentState === "INIT") {
      status = isDisabledOptional ? "skipped" : "pending";
    } else if (idx < effectiveIdx) {
      status = isDisabledOptional ? "skipped" : "done";
    } else if (idx === effectiveIdx) {
      if (isPaused || isAborted) {
        status = "paused";
      } else if (isBlocked || isFailed) {
        status = "blocked";
      } else {
        status = "active";
      }
    } else {
      status = isDisabledOptional ? "skipped" : "pending";
    }

    return {
      id: stageId,
      label: meta.label,
      shortLabel: meta.shortLabel,
      status,
    };
  });

  return {
    currentState,
    interruptedState,
    effectiveStage,
    stages,
  };
}

function derivePartyRoster({ state, effectiveStage, analyzingInfo, lastEvent, bardLanguages }) {
  const rawState = state?.state ?? "INIT";
  const illusionistEnabled = Boolean(state?.illusionistEnabled);
  const paladinEnabled = Boolean(state?.paladinEnabled);
  const rev = analyzingInfo.rev;

  const roster = {};
  for (const role of PARTY_ROLES) {
    roster[role] = {
      id: role,
      name: ROLE_METADATA[role].name,
      title: ROLE_METADATA[role].title,
      status: "waiting",
      badge: "",
      detail: "",
    };
  }

  if (!illusionistEnabled) {
    roster.illusionist.status = "benched";
    roster.illusionist.badge = "disabled";
    roster.illusionist.detail = "Illusionist disabled";
  }
  if (!paladinEnabled) {
    roster.paladin.status = "benched";
    roster.paladin.badge = "disabled";
    roster.paladin.detail = "Paladin disabled";
  }

  const stageForRoles =
    rawState === "PAUSED_QUOTA" || rawState === "BLOCKED_DM" || rawState === "ABORTED" || rawState === "FAILED"
      ? effectiveStage
      : rawState;

  const recentRetryTrigger =
    lastEvent?.eventType === "gauntlet_failed" ||
    lastEvent?.eventType === "pr_feedback_received" ||
    isRequestChangesEvent(lastEvent);
  const nextAttempt = resolveActiveAttemptNumber(state, lastEvent);

  const setAnalyzingCompleted = () => {
    roster.sage.status = "done";
    roster.sage.badge = `rev #${rev}`;
    roster.sage.detail = "Spec synthesized";
    if (analyzingInfo.mode === "revise") {
      roster.goldfish.status = "benched";
      roster.goldfish.badge = "skipped";
      roster.goldfish.detail = "Skipped during revise";
    } else {
      roster.goldfish.status = "done";
      roster.goldfish.badge =
        analyzingInfo.totalLenses > 0
          ? `${analyzingInfo.doneLenses}/${analyzingInfo.totalLenses}`
          : "done";
      roster.goldfish.detail = "Audit complete";
    }
  };

  switch (stageForRoles) {
    case "INIT": {
      roster.sage.status = "waiting";
      roster.sage.badge = "ready";
      roster.sage.detail = "Preparing context pack";
      roster.goldfish.status = "waiting";
      roster.goldfish.badge =
        analyzingInfo.totalLenses > 0 ? `0/${analyzingInfo.totalLenses}` : "ready";
      break;
    }

    case "ANALYZING": {
      if (analyzingInfo.mode === "revise") {
        roster.sage.status = "active";
        roster.sage.badge = `rev #${rev}`;
        roster.sage.detail = "Revising spec.md";
        roster.goldfish.status = "benched";
        roster.goldfish.badge = "skipped";
        roster.goldfish.detail = "Skipped during revise";
      } else if (analyzingInfo.activeActor === "goldfish") {
        roster.sage.status = "waiting";
        roster.sage.badge = `rev #${rev}`;
        roster.sage.detail = "Awaiting Goldfish lenses";
        roster.goldfish.status = "active";
        roster.goldfish.badge = `${analyzingInfo.doneLenses}/${analyzingInfo.totalLenses}`;
        roster.goldfish.detail = "Auditing spec draft";
      } else if (analyzingInfo.subphase === "synthesize") {
        roster.sage.status = "active";
        roster.sage.badge = `synth #${rev}`;
        roster.sage.detail = "Synthesizing spec.md";
        roster.goldfish.status = "done";
        roster.goldfish.badge =
          analyzingInfo.totalLenses > 0
            ? `${analyzingInfo.doneLenses}/${analyzingInfo.totalLenses}`
            : "done";
        roster.goldfish.detail = "Lenses complete";
      } else {
        roster.sage.status = "active";
        roster.sage.badge = `${analyzingInfo.subphase} #${rev}`;
        roster.sage.detail =
          analyzingInfo.subphase === "revise" ? "Revising spec draft" : "Drafting spec.md";
        roster.goldfish.status = "waiting";
        roster.goldfish.badge =
          analyzingInfo.totalLenses > 0
            ? `${analyzingInfo.doneLenses}/${analyzingInfo.totalLenses}`
            : "ready";
        roster.goldfish.detail = "Awaiting draft";
      }
      break;
    }

    case "DESIGNING": {
      setAnalyzingCompleted();
      if (illusionistEnabled) {
        roster.illusionist.status = "active";
        roster.illusionist.badge = `rev #${rev}`;
        roster.illusionist.detail = "Conjuring design.md";
      }
      break;
    }

    case "AWAITING_SPEC_APPROVAL": {
      setAnalyzingCompleted();
      if (illusionistEnabled) {
        roster.illusionist.status = "done";
        roster.illusionist.badge = `rev #${rev}`;
        roster.illusionist.detail = "Design ready";
      }
      roster.artificer.status = "waiting";
      roster.artificer.badge = "CP 1";
      roster.artificer.detail = "Awaiting spec approval";
      break;
    }

    case "IMPLEMENTING": {
      setAnalyzingCompleted();
      if (illusionistEnabled) {
        roster.illusionist.status = "done";
        roster.illusionist.badge = `rev #${rev}`;
        roster.illusionist.detail = "Design approved";
      }
      const waveInfo = extractActiveWaveProgress(state);
      roster.artificer.status = recentRetryTrigger ? "retrying" : "active";
      if (waveInfo && waveInfo.totalWaves > 0) {
        roster.artificer.badge = `attempt #${nextAttempt} · W${waveInfo.currentWaveIndex}/${waveInfo.totalWaves}`;
        if (waveInfo.workersTotal > 0) {
          roster.artificer.detail = `${waveInfo.workersDone}/${waveInfo.workersTotal} workers done`;
        } else if (waveInfo.currentWaveName) {
          roster.artificer.detail = `Wave ${waveInfo.currentWaveIndex}/${waveInfo.totalWaves}: ${waveInfo.currentWaveName}`;
        } else {
          roster.artificer.detail = `Parallel waves (${waveInfo.completedWaves}/${waveInfo.totalWaves} done)`;
        }
      } else {
        roster.artificer.badge = `attempt #${nextAttempt}`;
        roster.artificer.detail = recentRetryTrigger
          ? "Fixing review/test feedback"
          : "Implementing spec";
      }
      break;
    }

    case "GAUNTLET": {
      setAnalyzingCompleted();
      if (illusionistEnabled) {
        roster.illusionist.status = "done";
        roster.illusionist.badge = `rev #${rev}`;
      }
      roster.artificer.status = "done";
      roster.artificer.badge = `attempt #${Math.max(1, state?.retryCounts?.artificerAttempts ?? 1)}`;
      roster.artificer.detail = "Attempt checkpointed";
      roster.gauntlet.status = lastEvent?.eventType === "gauntlet_failed" ? "retrying" : "active";
      roster.gauntlet.badge =
        (state?.retryCounts?.gauntlet ?? 0) > 0
          ? `run #${(state?.retryCounts?.gauntlet ?? 0) + 1}`
          : "verifying";
      roster.gauntlet.detail = "Running deterministic checks";
      break;
    }

    case "PALADIN": {
      setAnalyzingCompleted();
      if (illusionistEnabled) {
        roster.illusionist.status = "done";
        roster.illusionist.badge = `rev #${rev}`;
      }
      roster.artificer.status = "done";
      roster.artificer.badge = `attempt #${Math.max(1, state?.retryCounts?.artificerAttempts ?? 1)}`;
      roster.gauntlet.status = "done";
      roster.gauntlet.badge = "PASS";
      roster.gauntlet.detail = "All required gates passed";
      if (paladinEnabled) {
        roster.paladin.status = "active";
        roster.paladin.badge = `review #${(state?.retryCounts?.paladin ?? 0) + 1}`;
        roster.paladin.detail = "Inspecting diff";
      }
      break;
    }

    case "PR_PUBLISHING":
    case "AWAITING_PR_APPROVAL":
    case "COMPLETED": {
      setAnalyzingCompleted();
      if (illusionistEnabled) {
        roster.illusionist.status = "done";
        roster.illusionist.badge = `rev #${rev}`;
      }
      roster.artificer.status = "done";
      roster.artificer.badge = `attempt #${Math.max(1, state?.retryCounts?.artificerAttempts ?? 1)}`;
      roster.gauntlet.status = "done";
      roster.gauntlet.badge = "PASS";
      if (paladinEnabled) {
        roster.paladin.status = "done";
        roster.paladin.badge = "APPROVE";
      }
      break;
    }

    default:
      break;
  }

  // Transition active role(s) on PAUSED_QUOTA, BLOCKED_DM, or FAILED
  if (rawState === "PAUSED_QUOTA") {
    for (const role of PARTY_ROLES) {
      if (roster[role].status === "active" || roster[role].status === "retrying") {
        roster[role].status = "paused";
        roster[role].badge = "quota pause";
        roster[role].detail = `Paused during ${stageForRoles}`;
      }
    }
  } else if (rawState === "BLOCKED_DM" || rawState === "FAILED") {
    for (const role of PARTY_ROLES) {
      if (roster[role].status === "active" || roster[role].status === "retrying") {
        roster[role].status = "blocked";
        roster[role].badge = rawState === "FAILED" ? "failed" : "blocked";
        roster[role].detail = state?.escalation?.reason || `Halted in ${stageForRoles}`;
      }
    }
  } else if (rawState === "ABORTED") {
    for (const role of PARTY_ROLES) {
      if (roster[role].status === "active" || roster[role].status === "retrying") {
        roster[role].status = "paused";
        roster[role].badge = "aborted";
      }
    }
  }

  // Bard status derived strictly from drafts/article-*.md artifacts
  if (bardLanguages.length > 0) {
    roster.bard.status = "done";
    roster.bard.badge = bardLanguages.join(", ");
    roster.bard.detail = `Ballad drafted (${bardLanguages.join(", ")})`;
  } else if (
    rawState === "AWAITING_PR_APPROVAL" ||
    rawState === "COMPLETED" ||
    rawState === "ABORTED"
  ) {
    roster.bard.status = "waiting";
    roster.bard.badge = "ready";
    roster.bard.detail = "Ready for guild bard";
  } else {
    roster.bard.status = "benched";
    roster.bard.badge = "standby";
    roster.bard.detail = "Awaiting quest completion";
  }

  return roster;
}

function buildRetryMeters(state, retryLimits) {
  const limits = {
    ...DEFAULT_RETRY_LIMITS_FALLBACK,
    ...(retryLimits && typeof retryLimits === "object" ? retryLimits : {}),
  };
  const usedCounts = state?.retryCounts ?? {};
  const grantedCounts = state?.grantedRetries ?? {};

  const makeMeter = (stateKey, limitKey, label) => {
    const used = Number.isFinite(usedCounts[stateKey]) ? usedCounts[stateKey] : 0;
    const baseLimit = Number.isFinite(limits[limitKey]) ? limits[limitKey] : 0;
    const granted = Number.isFinite(grantedCounts[stateKey]) ? grantedCounts[stateKey] : 0;
    return {
      key: stateKey,
      label,
      used,
      baseLimit,
      granted,
      totalLimit: baseLimit + granted,
    };
  };

  return {
    spec: makeMeter("spec", "spec", "Spec"),
    illusionist: makeMeter("illusionist", "illusionist", "Illusionist"),
    artificerAttempts: makeMeter("artificerAttempts", "maxArtificerAttempts", "Artificer"),
    gauntlet: makeMeter("gauntlet", "gauntlet", "Gauntlet"),
    paladin: makeMeter("paladin", "paladin", "Paladin"),
    prRework: makeMeter("prRework", "prRework", "PR Rework"),
  };
}

function buildStatusBanner({ state, analyzingInfo, pr, checkpoints, encounter, lastEvent = null }) {
  const questId = state?.questId ?? "<quest-id>";
  const rawState = state?.state ?? "INIT";
  const rev = analyzingInfo.rev;
  const prTag = pr.number ? `PR #${pr.number}` : "PR";

  switch (rawState) {
    case "INIT":
      return {
        level: "info",
        title: "Quest Initialized",
        detail: "Preparing context pack and summoning the party.",
        cliHint: `guild quest status ${questId}`,
      };

    case "ANALYZING":
      return {
        level: "info",
        title: `Analyzing — Rev #${rev}`,
        detail:
          analyzingInfo.activeActor === "goldfish"
            ? `Goldfish Council auditing spec draft (${analyzingInfo.doneLenses}/${analyzingInfo.totalLenses} lenses).`
            : `Sage ${analyzingInfo.subphase === "synthesize" ? "synthesizing" : analyzingInfo.mode === "revise" ? "revising" : "drafting"} spec.md.`,
        cliHint: `guild quest status ${questId}`,
      };

    case "DESIGNING":
      return {
        level: "info",
        title: `Designing — Rev #${rev}`,
        detail: "Illusionist conjuring visual & UX specification (design.md).",
        cliHint: `guild quest status ${questId}`,
      };

    case "AWAITING_SPEC_APPROVAL": {
      const openText =
        checkpoints.unresolvedCount > 0
          ? ` ${checkpoints.unresolvedCount} unresolved checkpoint(s) remaining.`
          : " No unresolved checkpoints detected.";
      return {
        level: "checkpoint",
        title: "Checkpoint 1 — Awaiting Spec Approval",
        detail: `Review spec.md${state?.illusionistEnabled ? " & design.md" : ""} locally before advancing.${openText}`,
        cliHint: `guild quest approve ${questId}`,
      };
    }

    case "IMPLEMENTING": {
      const nextAttempt = resolveActiveAttemptNumber(state, lastEvent);
      const waveInfo = extractActiveWaveProgress(state);
      if (waveInfo && waveInfo.totalWaves > 0) {
        const waveDesc = waveInfo.currentWaveName ? ` (${waveInfo.currentWaveName})` : "";
        const workerPart =
          waveInfo.workersTotal > 0
            ? ` — ${waveInfo.workersDone}/${waveInfo.workersTotal} workers done`
            : "";
        return {
          level: "info",
          title: `Implementing — Attempt #${nextAttempt} · W${waveInfo.currentWaveIndex}/${waveInfo.totalWaves}`,
          detail: `Artificer forging wave ${waveInfo.currentWaveIndex}/${waveInfo.totalWaves}${waveDesc}${workerPart} on branch ${state?.branchName ?? "feature"}.`,
          cliHint: `guild quest status ${questId}`,
        };
      }
      return {
        level: "info",
        title: `Implementing — Attempt #${nextAttempt}`,
        detail: `Artificer forging changes on branch ${state?.branchName ?? "feature"}.`,
        cliHint: `guild quest status ${questId}`,
      };
    }

    case "GAUNTLET":
      return {
        level: "info",
        title: "Gauntlet Verification",
        detail: "Executing deterministic verification commands from repo manifest.",
        cliHint: `guild quest status ${questId}`,
      };

    case "PALADIN":
      return {
        level: "info",
        title: "Paladin Review",
        detail: "Paladin auditing diff for blockers and regressions before PR gates.",
        cliHint: `guild quest status ${questId}`,
      };

    case "PR_PUBLISHING":
      return {
        level: "info",
        title: "Publishing Pull Request",
        detail: "Squashing commits, pushing branch, and opening GitHub Pull Request.",
        cliHint: `guild quest status ${questId}`,
      };

    case "AWAITING_PR_APPROVAL":
      return {
        level: "checkpoint",
        title: `Checkpoint 2 — ${prTag} Ready for Review`,
        detail: `${prTag} (${pr.state ?? "OPEN"}) is awaiting human review and merge on GitHub.`,
        cliHint: `guild quest resume ${questId}`,
      };

    case "PAUSED_QUOTA":
      return {
        level: "warning",
        title: `Quota Paused (${state?.interruptedState ?? "ACTIVE"})`,
        detail: `Adapter quota exhausted during ${state?.interruptedState ?? "execution"}. Resume with another adapter or after quota reset.`,
        cliHint: `guild quest resume ${questId} --adapter <alt>`,
      };

    case "BLOCKED_DM": {
      const reason = state?.escalation?.reason || "DM_INTERVENTION_REQUIRED";
      const summary = state?.escalation?.summary ? ` — ${state.escalation.summary}` : "";
      const escCode = state?.escalation?.code ?? null;
      const isNonCapPrBlock =
        escCode === "REMOTE_HEAD_DRIFT" ||
        escCode === "LOCAL_HEAD_DRIFT" ||
        escCode === "EMPTY_PR_FEEDBACK";
      return {
        level: "error",
        title: `Blocked for Dungeon Master (${reason})`,
        detail: `Escalated from ${state?.escalation?.failedState ?? state?.interruptedState ?? "quest"}.${summary}`,
        cliHint: isNonCapPrBlock
          ? `guild quest resume ${questId}`
          : `guild quest resume ${questId} --grant-retries 1`,
      };
    }

    case "COMPLETED":
      return {
        level: "victory",
        title: `Quest Completed — ${encounter.kind === "boss" ? "Boss" : "Monster"} Defeated!`,
        detail: pr.number
          ? `${prTag} merged (${pr.state ?? "MERGED"}). Invoke the Bard to pen the chronicle.`
          : "Quest completed victoriously. Invoke the Bard to pen the chronicle.",
        cliHint: `guild bard ${questId}`,
      };

    case "ABORTED":
      return {
        level: "warning",
        title: "Quest Aborted",
        detail: "Quest was aborted by the Dungeon Master.",
        cliHint: `guild quest status ${questId}`,
      };

    case "FAILED": {
      const summary = state?.escalation?.summary || state?.escalation?.reason || "Unrecoverable failure.";
      return {
        level: "error",
        title: "Quest Failed",
        detail: summary,
        cliHint: `guild quest status ${questId}`,
      };
    }

    default:
      return {
        level: "info",
        title: String(rawState),
        detail: "",
        cliHint: `guild quest status ${questId}`,
      };
  }
}

/**
 * Builds the canonical RPG ViewModel consumed by both Node API responses and the browser UI.
 */
export function buildQuestViewModel({
  state,
  events = [],
  artifacts = [],
  lockInfo = {},
  retryLimits = DEFAULT_RETRY_LIMITS_FALLBACK,
} = {}) {
  const safeState = state && typeof state === "object" ? state : {};
  const safeEvents = Array.isArray(events) ? events : [];
  const safeArtifacts = Array.isArray(artifacts) ? artifacts : [];
  const lastEvent = safeEvents.length > 0 ? safeEvents[safeEvents.length - 1] : null;

  const labels = Array.isArray(safeState.issueSnapshot?.labels)
    ? safeState.issueSnapshot.labels.map((l) => String(l))
    : [];
  const isBoss = labels.some((l) => l.toLowerCase() === "boss");

  const analyzingInfo = resolveAnalyzingSubphase(safeState);
  const stagePipeline = buildStagePipeline(safeState, safeEvents);

  const hpPercent = computeEncounterHp(
    stagePipeline.effectiveStage,
    safeState,
    safeEvents,
    analyzingInfo
  );
  const posture = computeEncounterPosture(
    stagePipeline.currentState,
    stagePipeline.effectiveStage,
    lastEvent
  );

  const encounter = {
    kind: isBoss ? "boss" : "monster",
    issueNumber: safeState.issueSnapshot?.number ?? null,
    title: String(safeState.issueSnapshot?.title ?? ""),
    bodyExcerpt: truncateText(String(safeState.issueSnapshot?.body ?? ""), 2048),
    labels,
    url: sanitizeHttpUrl(safeState.issueSnapshot?.url ?? ""),
    hpPercent,
    posture,
  };

  const prUrl = sanitizeHttpUrl(safeState.pr?.url || safeState.publishing?.prUrl || "");
  const prNumber = safeState.pr?.number ?? safeState.publishing?.prNumber ?? null;
  const pr = {
    number: prNumber,
    url: prUrl,
    state: safeState.pr?.state ?? (prUrl ? "OPEN" : null),
  };

  const bardLanguages = [];
  let specUnresolvedCount = 0;
  let designUnresolvedCount = 0;
  for (const artifact of safeArtifacts) {
    const rel = String(artifact?.relPath ?? "");
    const bardMatch = rel.match(BARD_DRAFT_RE);
    if (bardMatch) {
      bardLanguages.push(bardMatch[1]);
    }
    if (rel === "spec.md" && Array.isArray(artifact?.meta?.unresolvedCheckpoints)) {
      specUnresolvedCount = artifact.meta.unresolvedCheckpoints.length;
    }
    if (rel === "design.md" && Array.isArray(artifact?.meta?.unresolvedCheckpoints)) {
      designUnresolvedCount = artifact.meta.unresolvedCheckpoints.length;
    }
  }
  bardLanguages.sort((a, b) => a.localeCompare(b));

  const checkpoints = {
    specUnresolvedCount,
    designUnresolvedCount,
    unresolvedCount: specUnresolvedCount + designUnresolvedCount,
  };

  const gold = buildGoldLedger(safeState, safeEvents);
  const goldByPersona = new Map(gold.personas.map((p) => [p.id, p]));

  const party = derivePartyRoster({
    state: safeState,
    effectiveStage: stagePipeline.effectiveStage,
    analyzingInfo,
    lastEvent,
    bardLanguages,
  });

  for (const role of PARTY_ROLES) {
    const pGold = goldByPersona.get(role) ?? null;
    party[role].gold = {
      totalTokens: pGold ? pGold.totalTokens : 0,
      sharePct: pGold ? pGold.sharePct : 0,
      calls: pGold ? pGold.calls : 0,
      isBottleneck: pGold ? pGold.isBottleneck : false,
      estimated: pGold ? pGold.estimated : false,
    };
  }

  const retries = buildRetryMeters(safeState, retryLimits);
  const statusBanner = buildStatusBanner({
    state: safeState,
    analyzingInfo,
    pr,
    checkpoints,
    encounter,
    lastEvent,
  });

  const hasProcessLock = Boolean(lockInfo?.hasProcessLock);
  const processLockStale = Boolean(lockInfo?.processLockStale);
  const live = {
    isLive: hasProcessLock && !processLockStale,
    hasProcessLock,
    processLockStale,
    hasCheckoutLease: Boolean(lockInfo?.hasCheckoutLease),
    lockPid: Number.isInteger(lockInfo?.lockPid) ? lockInfo.lockPid : null,
    worktreeSlot: Number.isInteger(lockInfo?.worktreeSlot) ? lockInfo.worktreeSlot : null,
  };
  const checkoutMode = safeState.checkoutMode === "worktree" ? "worktree" : "in_place";
  const worktree =
    safeState.worktree && typeof safeState.worktree === "object"
      ? {
          slot: Number.isInteger(safeState.worktree.slot) ? safeState.worktree.slot : null,
          composeProject: safeState.worktree.composeProject ?? null,
          active: !safeState.worktree.removedAt,
        }
      : null;

  return {
    questId: String(safeState.questId ?? ""),
    repoSlug: String(safeState.repoSlug ?? ""),
    state: stagePipeline.currentState,
    interruptedState: stagePipeline.interruptedState,
    effectiveStage: stagePipeline.effectiveStage,
    checkoutMode,
    worktree,
    branchName: String(safeState.branchName ?? ""),
    baseBranch: String(safeState.baseBranch ?? ""),
    adapter: safeState.adapter ?? null,
    model: safeState.model ?? null,
    effort: safeState.effort ?? null,
    specRevision: Number.isInteger(safeState.specRevision) ? safeState.specRevision : 1,
    illusionistEnabled: Boolean(safeState.illusionistEnabled),
    paladinEnabled: Boolean(safeState.paladinEnabled),
    lenses: Array.isArray(safeState.lenses) ? [...safeState.lenses] : [],
    createdAt: safeState.createdAt ?? null,
    updatedAt: safeState.updatedAt ?? null,
    encounter,
    pr,
    stagePipeline,
    party,
    gold,
    retries,
    checkpoints,
    statusBanner,
    live,
    hasBardDraft: bardLanguages.length > 0,
    bardLanguages,
    lastEventSummary: formatChronicleText(lastEvent?.summary),
    eventCount: safeEvents.length,
  };
}

function extractRetryLimitsFromViewModel(baseViewModel) {
  const r = baseViewModel?.retries;
  if (!r) {
    return { ...DEFAULT_RETRY_LIMITS_FALLBACK };
  }
  return {
    spec: r.spec?.baseLimit ?? DEFAULT_RETRY_LIMITS_FALLBACK.spec,
    illusionist: r.illusionist?.baseLimit ?? DEFAULT_RETRY_LIMITS_FALLBACK.illusionist,
    gauntlet: r.gauntlet?.baseLimit ?? DEFAULT_RETRY_LIMITS_FALLBACK.gauntlet,
    paladin: r.paladin?.baseLimit ?? DEFAULT_RETRY_LIMITS_FALLBACK.paladin,
    prRework: r.prRework?.baseLimit ?? DEFAULT_RETRY_LIMITS_FALLBACK.prRework,
    maxArtificerAttempts:
      r.artificerAttempts?.baseLimit ?? DEFAULT_RETRY_LIMITS_FALLBACK.maxArtificerAttempts,
  };
}

function extractGrantedRetriesFromViewModel(baseViewModel) {
  const r = baseViewModel?.retries;
  return {
    spec: r?.spec?.granted ?? 0,
    illusionist: r?.illusionist?.granted ?? 0,
    gauntlet: r?.gauntlet?.granted ?? 0,
    paladin: r?.paladin?.granted ?? 0,
    prRework: r?.prRework?.granted ?? 0,
    artificerAttempts: r?.artificerAttempts?.granted ?? 0,
  };
}

/**
 * Deterministically projects a historical ViewModel at `events[0..upToIndex]` by reconstructing
 * a synthetic quest state and delegating directly to `buildQuestViewModel()`.
 */
export function projectReplayViewModel({ baseViewModel, events = [], upToIndex = 0 } = {}) {
  const safeEvents = Array.isArray(events) ? events : [];
  const maxIndex = Math.max(0, safeEvents.length - 1);
  const clampedIndex =
    safeEvents.length === 0
      ? -1
      : Math.max(0, Math.min(Number.isInteger(upToIndex) ? upToIndex : 0, maxIndex));
  const slice = clampedIndex >= 0 ? safeEvents.slice(0, clampedIndex + 1) : [];

  const illusionistEnabled = Boolean(baseViewModel?.illusionistEnabled);
  const paladinEnabled = Boolean(baseViewModel?.paladinEnabled);
  const lenses = Array.isArray(baseViewModel?.lenses) ? [...baseViewModel.lenses] : [];

  const syntheticState = {
    questId: baseViewModel?.questId ?? "",
    repoSlug: baseViewModel?.repoSlug ?? "",
    state: "INIT",
    interruptedState: null,
    adapter: baseViewModel?.adapter ?? null,
    model: baseViewModel?.model ?? null,
    effort: baseViewModel?.effort ?? null,
    paladinEnabled,
    illusionistEnabled,
    lenses,
    baseBranch: baseViewModel?.baseBranch ?? "",
    branchName: baseViewModel?.branchName ?? "",
    issueSnapshot: {
      number: baseViewModel?.encounter?.issueNumber ?? null,
      title: baseViewModel?.encounter?.title ?? "",
      body: baseViewModel?.encounter?.bodyExcerpt ?? "",
      labels: Array.isArray(baseViewModel?.encounter?.labels)
        ? [...baseViewModel.encounter.labels]
        : [],
      url: baseViewModel?.encounter?.url ?? "",
    },
    specRevision: 1,
    substeps: {},
    artificer: null,
    retryCounts: {
      spec: 0,
      illusionist: 0,
      gauntlet: 0,
      paladin: 0,
      prRework: 0,
      artificerAttempts: 0,
    },
    grantedRetries: extractGrantedRetriesFromViewModel(baseViewModel),
    publishing: {
      handoffHooksApplied: false,
      handoffHooksSha: null,
      squashedSha: null,
      pushedSha: null,
      prNumber: null,
      prUrl: null,
    },
    escalation: {
      reason: null,
      failedState: null,
      summary: null,
      code: null,
    },
    pr: {
      number: null,
      url: null,
      state: null,
    },
    tokenUsage: createEmptyTokenUsageContainer(),
    createdAt: baseViewModel?.createdAt ?? null,
    updatedAt: baseViewModel?.createdAt ?? null,
  };

  const ensureRevBucket = (rev, defaultMode = "initial") => {
    const key = String(rev);
    if (!syntheticState.substeps[key]) {
      syntheticState.substeps[key] = { mode: defaultMode, lenses: {} };
    }
    return syntheticState.substeps[key];
  };

  const replayBardLanguages = new Set();

  for (const ev of slice) {
    if (!ev || typeof ev !== "object") {
      continue;
    }
    if (ev.ts) {
      syntheticState.updatedAt = ev.ts;
    }

    accumulateEventIntoTokenUsage(syntheticState.tokenUsage, ev);

    switch (ev.eventType) {
      case "quest_started": {
        syntheticState.state = "ANALYZING";
        syntheticState.interruptedState = null;
        ensureRevBucket(syntheticState.specRevision, "initial");
        break;
      }

      case "substep_completed": {
        syntheticState.state = "ANALYZING";
        const rev = Number.isInteger(ev.specRevision) ? ev.specRevision : syntheticState.specRevision;
        syntheticState.specRevision = rev;
        const bucket = ensureRevBucket(rev, rev > 1 ? "revise" : "initial");
        const stepHint = String(ev.substep ?? ev.step ?? ev.summary ?? "").toLowerCase();
        if (stepHint.includes("draft")) {
          bucket.draft = true;
        } else if (stepHint.includes("revise")) {
          bucket.revise = true;
        } else if (stepHint.includes("summary")) {
          bucket.summary = true;
        } else if (stepHint.includes("synth")) {
          bucket.synthesize = true;
        } else {
          bucket.draft = true;
        }
        break;
      }

      case "goldfish_completed": {
        syntheticState.state = "ANALYZING";
        const bucket = ensureRevBucket(syntheticState.specRevision, "initial");
        bucket.draft = true;
        const summaryText = String(ev.lens ?? ev.substep ?? ev.summary ?? "").toLowerCase();
        let matched = false;
        for (const lens of lenses) {
          if (summaryText.includes(String(lens).toLowerCase())) {
            bucket.lenses[lens] = { completed: true };
            matched = true;
          }
        }
        if (!matched) {
          const nextLens = lenses.find((lens) => !bucket.lenses[lens]);
          if (nextLens) {
            bucket.lenses[nextLens] = { completed: true };
          } else {
            bucket.summary = true;
          }
        }
        break;
      }

      case "spec_ready": {
        const bucket = ensureRevBucket(syntheticState.specRevision, "initial");
        bucket.synthesize = true;
        syntheticState.state = illusionistEnabled ? "DESIGNING" : "AWAITING_SPEC_APPROVAL";
        syntheticState.interruptedState = null;
        break;
      }

      case "spec_revised": {
        syntheticState.specRevision = Number.isInteger(ev.specRevision)
          ? ev.specRevision
          : syntheticState.specRevision + 1;
        syntheticState.retryCounts.spec += 1;
        const reAudit = /re[_-]?audit/i.test(String(ev.summary ?? ""));
        const bucket = ensureRevBucket(syntheticState.specRevision, reAudit ? "re_audit" : "revise");
        bucket.revise = true;
        bucket.synthesize = true;
        syntheticState.state = illusionistEnabled ? "DESIGNING" : "AWAITING_SPEC_APPROVAL";
        syntheticState.interruptedState = null;
        break;
      }

      case "illusionist_completed": {
        const bucket = ensureRevBucket(syntheticState.specRevision, "initial");
        bucket.illusionist = true;
        syntheticState.state = "AWAITING_SPEC_APPROVAL";
        syntheticState.interruptedState = null;
        break;
      }

      case "spec_approved": {
        syntheticState.state = "IMPLEMENTING";
        syntheticState.interruptedState = null;
        break;
      }

      case "attempt_started": {
        syntheticState.state = "IMPLEMENTING";
        syntheticState.interruptedState = null;
        const attemptNum = Number.isInteger(ev.attempt)
          ? ev.attempt
          : syntheticState.retryCounts.artificerAttempts + 1;
        syntheticState.artificer = {
          activeAttempt: attemptNum,
          mode: "single",
          maxWorkers: 1,
          totalWaves: 0,
          currentWaveIndex: null,
          currentWaveName: null,
          workersDone: 0,
          workersTotal: 0,
          completedWaves: 0,
        };
        break;
      }

      case "wave_plan_ready": {
        syntheticState.state = "IMPLEMENTING";
        syntheticState.interruptedState = null;
        const attemptNum = Number.isInteger(ev.attempt)
          ? ev.attempt
          : (syntheticState.artificer?.activeAttempt ?? syntheticState.retryCounts.artificerAttempts + 1);
        syntheticState.artificer = {
          activeAttempt: attemptNum,
          mode: ev.mode ?? "waves",
          maxWorkers: Number.isInteger(ev.maxWorkers) ? ev.maxWorkers : 1,
          totalWaves: Number.isInteger(ev.totalWaves) ? ev.totalWaves : 0,
          currentWaveIndex: Number.isInteger(ev.totalWaves) && ev.totalWaves > 0 ? 1 : null,
          currentWaveName: null,
          workersDone: 0,
          workersTotal: 0,
          completedWaves: 0,
        };
        break;
      }

      case "wave_started": {
        syntheticState.state = "IMPLEMENTING";
        syntheticState.interruptedState = null;
        const prev = syntheticState.artificer ?? {};
        const attemptNum = Number.isInteger(ev.attempt)
          ? ev.attempt
          : (prev.activeAttempt ?? syntheticState.retryCounts.artificerAttempts + 1);
        syntheticState.artificer = {
          activeAttempt: attemptNum,
          mode: prev.mode ?? "waves",
          maxWorkers: Number.isInteger(ev.maxWorkers) ? ev.maxWorkers : (prev.maxWorkers ?? 1),
          totalWaves: Number.isInteger(ev.waveTotal) ? ev.waveTotal : (prev.totalWaves ?? 0),
          currentWaveIndex: Number.isInteger(ev.waveIndex) ? ev.waveIndex : (prev.currentWaveIndex ?? 1),
          currentWaveName: typeof ev.waveName === "string" ? ev.waveName : (prev.currentWaveName ?? null),
          workersDone: 0,
          workersTotal: Number.isInteger(ev.workersTotal) ? ev.workersTotal : 0,
          completedWaves: prev.completedWaves ?? 0,
        };
        break;
      }

      case "worker_completed": {
        syntheticState.state = "IMPLEMENTING";
        syntheticState.interruptedState = null;
        const prev = syntheticState.artificer ?? {};
        const attemptNum = Number.isInteger(ev.attempt)
          ? ev.attempt
          : (prev.activeAttempt ?? syntheticState.retryCounts.artificerAttempts + 1);
        syntheticState.artificer = {
          activeAttempt: attemptNum,
          mode: prev.mode ?? "waves",
          maxWorkers: prev.maxWorkers ?? 1,
          totalWaves: Number.isInteger(ev.waveTotal) ? ev.waveTotal : (prev.totalWaves ?? 0),
          currentWaveIndex: Number.isInteger(ev.waveIndex) ? ev.waveIndex : (prev.currentWaveIndex ?? 1),
          currentWaveName: prev.currentWaveName ?? null,
          workersDone: Number.isInteger(ev.workersDone) ? ev.workersDone : (prev.workersDone ?? 0),
          workersTotal: Number.isInteger(ev.workersTotal) ? ev.workersTotal : (prev.workersTotal ?? 0),
          completedWaves: prev.completedWaves ?? 0,
        };
        break;
      }

      case "wave_checkpointed": {
        syntheticState.state = "IMPLEMENTING";
        syntheticState.interruptedState = null;
        const prev = syntheticState.artificer ?? {};
        const attemptNum = Number.isInteger(ev.attempt)
          ? ev.attempt
          : (prev.activeAttempt ?? syntheticState.retryCounts.artificerAttempts + 1);
        const totalWaves = Number.isInteger(ev.waveTotal) ? ev.waveTotal : (prev.totalWaves ?? 0);
        const waveIdx = Number.isInteger(ev.waveIndex) ? ev.waveIndex : (prev.currentWaveIndex ?? 1);
        syntheticState.artificer = {
          activeAttempt: attemptNum,
          mode: prev.mode ?? "waves",
          maxWorkers: prev.maxWorkers ?? 1,
          totalWaves,
          currentWaveIndex: waveIdx,
          currentWaveName: typeof ev.waveName === "string" ? ev.waveName : (prev.currentWaveName ?? null),
          workersDone: prev.workersTotal ?? prev.workersDone ?? 0,
          workersTotal: prev.workersTotal ?? 0,
          completedWaves: Math.max(prev.completedWaves ?? 0, waveIdx),
        };
        break;
      }

      case "attempt_checkpointed": {
        const attemptNum = Number.isInteger(ev.attempt)
          ? ev.attempt
          : (syntheticState.artificer?.activeAttempt ?? syntheticState.retryCounts.artificerAttempts + 1);
        syntheticState.retryCounts.artificerAttempts = Math.max(
          syntheticState.retryCounts.artificerAttempts,
          attemptNum
        );
        if (syntheticState.artificer) {
          syntheticState.artificer.activeAttempt = null;
        }
        syntheticState.state = "GAUNTLET";
        syntheticState.interruptedState = null;
        break;
      }

      case "gauntlet_passed": {
        syntheticState.state = paladinEnabled ? "PALADIN" : "PR_PUBLISHING";
        syntheticState.interruptedState = null;
        break;
      }

      case "gauntlet_failed": {
        const isNonCodeFailure = ev.failureKind === "timeout" || ev.failureKind === "preflight";
        if (!isNonCodeFailure) {
          syntheticState.retryCounts.gauntlet += 1;
        }
        syntheticState.state =
          isNonCodeFailure || ev.toState === "BLOCKED_DM" ? "GAUNTLET" : "IMPLEMENTING";
        syntheticState.interruptedState = null;
        break;
      }

      case "paladin_reviewed": {
        if (isRequestChangesEvent(ev)) {
          syntheticState.retryCounts.paladin += 1;
          syntheticState.state = "IMPLEMENTING";
        } else {
          syntheticState.state = "PR_PUBLISHING";
        }
        syntheticState.interruptedState = null;
        break;
      }

      case "handoff_hooks_applied": {
        syntheticState.state = "PR_PUBLISHING";
        syntheticState.publishing.handoffHooksApplied = true;
        syntheticState.publishing.handoffHooksSha = ev.gitShaAfter ?? ev.gitSha ?? null;
        break;
      }

      case "pr_squashed": {
        syntheticState.state = "PR_PUBLISHING";
        syntheticState.publishing.squashedSha = ev.gitSha ?? null;
        break;
      }

      case "pr_pushed": {
        syntheticState.state = "PR_PUBLISHING";
        syntheticState.publishing.pushedSha = ev.gitSha ?? null;
        break;
      }

      case "pr_opened": {
        syntheticState.state = "AWAITING_PR_APPROVAL";
        syntheticState.interruptedState = null;
        const urlMatch = String(ev.prUrl ?? ev.url ?? ev.summary ?? "").match(
          /https?:\/\/[^\s)]+/i
        );
        const numMatch = String(ev.prNumber ?? ev.summary ?? "").match(/#(\d+)/);
        const prUrl = sanitizeHttpUrl(ev.prUrl ?? ev.url ?? (urlMatch ? urlMatch[0] : "") ?? baseViewModel?.pr?.url ?? "");
        const prNumber =
          Number.isInteger(ev.prNumber)
            ? ev.prNumber
            : numMatch
              ? Number(numMatch[1])
              : baseViewModel?.pr?.number ?? null;
        syntheticState.publishing.prUrl = prUrl || null;
        syntheticState.publishing.prNumber = prNumber;
        syntheticState.pr.url = prUrl || null;
        syntheticState.pr.number = prNumber;
        syntheticState.pr.state = "OPEN";
        break;
      }

      case "pr_feedback_received": {
        syntheticState.retryCounts.prRework += 1;
        syntheticState.state = "IMPLEMENTING";
        syntheticState.interruptedState = null;
        if (!syntheticState.pr.number) {
          syntheticState.pr.number =
            Number.isInteger(ev.prNumber) ? ev.prNumber : (baseViewModel?.pr?.number ?? null);
        }
        if (!syntheticState.pr.url) {
          syntheticState.pr.url =
            sanitizeHttpUrl(ev.prUrl ?? ev.url ?? baseViewModel?.pr?.url ?? "") || null;
        }
        break;
      }

      case "pr_updated": {
        syntheticState.state = "AWAITING_PR_APPROVAL";
        syntheticState.interruptedState = null;
        const prUrl = sanitizeHttpUrl(
          ev.prUrl ?? ev.url ?? syntheticState.pr.url ?? baseViewModel?.pr?.url ?? ""
        );
        const prNumber = Number.isInteger(ev.prNumber)
          ? ev.prNumber
          : (syntheticState.pr.number ?? baseViewModel?.pr?.number ?? null);
        syntheticState.publishing.prUrl = prUrl || syntheticState.publishing.prUrl;
        syntheticState.publishing.prNumber = prNumber ?? syntheticState.publishing.prNumber;
        syntheticState.pr.url = prUrl || syntheticState.pr.url;
        syntheticState.pr.number = prNumber ?? syntheticState.pr.number;
        syntheticState.pr.state = "OPEN";
        break;
      }

      case "quest_paused": {
        syntheticState.interruptedState =
          syntheticState.state !== "PAUSED_QUOTA" ? syntheticState.state : syntheticState.interruptedState;
        syntheticState.state = "PAUSED_QUOTA";
        break;
      }

      case "quest_blocked": {
        syntheticState.interruptedState =
          syntheticState.state !== "BLOCKED_DM" ? syntheticState.state : syntheticState.interruptedState;
        syntheticState.state = "BLOCKED_DM";
        syntheticState.escalation = {
          reason: ev.reason ?? "BLOCKED_DM",
          failedState: syntheticState.interruptedState,
          code: ev.code ?? null,
          summary: ev.summary ?? null,
        };
        break;
      }

      case "quest_terminal": {
        const hint = String(ev.terminalState ?? ev.state ?? ev.outcome ?? ev.summary ?? "").toUpperCase();
        if (hint.includes("ABORT")) {
          syntheticState.state = "ABORTED";
        } else if (hint.includes("FAIL")) {
          syntheticState.state = "FAILED";
          syntheticState.escalation.summary = ev.summary ?? null;
        } else if (hint.includes("COMPLET") || hint.includes("MERG")) {
          syntheticState.state = "COMPLETED";
          if (syntheticState.pr.url || baseViewModel?.pr?.url) {
            syntheticState.pr.url = syntheticState.pr.url || baseViewModel?.pr?.url || null;
            syntheticState.pr.number = syntheticState.pr.number ?? baseViewModel?.pr?.number ?? null;
            syntheticState.pr.state = "MERGED";
          }
        } else if (
          baseViewModel?.state === "COMPLETED" ||
          baseViewModel?.state === "ABORTED" ||
          baseViewModel?.state === "FAILED"
        ) {
          syntheticState.state = baseViewModel.state;
        } else {
          syntheticState.state = "COMPLETED";
        }
        break;
      }

      case "invocation_failed": {
        // Failed/retried LLM invocation leaves FSM state unchanged; Gold is accumulated above.
        break;
      }

      case "bard_completed": {
        if (typeof ev.lang === "string" && ev.lang.trim().length > 0) {
          replayBardLanguages.add(ev.lang.trim());
        }
        for (const ref of normalizeArtifactRefs(ev.artifactRefs)) {
          const m = (ref.path ?? "").match(BARD_DRAFT_RE);
          if (m) {
            replayBardLanguages.add(m[1]);
          }
        }
        break;
      }

      default:
        break;
    }
  }

  const hasAnyBardCompletedEvent = safeEvents.some((ev) => ev?.eventType === "bard_completed");
  let replayArtifacts = [];
  if (replayBardLanguages.size > 0) {
    replayArtifacts = [...replayBardLanguages]
      .sort((a, b) => a.localeCompare(b))
      .map((lang) => ({ relPath: `drafts/article-${lang}.md` }));
  } else if (
    !hasAnyBardCompletedEvent &&
    BARD_ELIGIBLE_STATES.has(syntheticState.state) &&
    Array.isArray(baseViewModel?.bardLanguages) &&
    baseViewModel.bardLanguages.length > 0
  ) {
    replayArtifacts = baseViewModel.bardLanguages.map((lang) => ({
      relPath: `drafts/article-${lang}.md`,
    }));
  }

  const vm = buildQuestViewModel({
    state: syntheticState,
    events: slice,
    artifacts: replayArtifacts,
    lockInfo: { hasProcessLock: false, processLockStale: false, hasCheckoutLease: false },
    retryLimits: extractRetryLimitsFromViewModel(baseViewModel),
  });

  return {
    ...vm,
    replayMeta: {
      active: true,
      index: clampedIndex,
      totalEvents: safeEvents.length,
      currentEvent: slice.length > 0 ? slice[slice.length - 1] : null,
    },
  };
}
