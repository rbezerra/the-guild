// @ts-check
import { normalizePersona } from "./progress.mjs";

export const CANONICAL_PERSONA_ORDER = Object.freeze([
  "sage",
  "goldfish",
  "illusionist",
  "artificer",
  "paladin",
  "bard",
]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwnProperty(obj, key) {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function setOwnProperty(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return value;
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

function personaOrderRank(persona) {
  const idx = CANONICAL_PERSONA_ORDER.indexOf(persona);
  return idx === -1 ? CANONICAL_PERSONA_ORDER.length : idx;
}

function comparePersonas(a, b) {
  if (b.totalTokens !== a.totalTokens) {
    return b.totalTokens - a.totalTokens;
  }
  const rankDiff = personaOrderRank(a.persona) - personaOrderRank(b.persona);
  if (rankDiff !== 0) {
    return rankDiff;
  }
  return String(a.persona).localeCompare(String(b.persona));
}

function compareTasks(a, b) {
  if (b.totalTokens !== a.totalTokens) {
    return b.totalTokens - a.totalTokens;
  }
  if (b.calls !== a.calls) {
    return b.calls - a.calls;
  }
  return String(a.task).localeCompare(String(b.task));
}

/**
 * Normalizes a raw adapter usage payload (snake_case or camelCase) into the
 * canonical Guild token-usage shape. Returns `null` when the payload is not a
 * plain object or contains no finite non-negative token metric.
 */
export function normalizeUsage(rawUsage, { defaultEstimated = false } = {}) {
  if (!isPlainObject(rawUsage)) {
    return null;
  }

  const rawInput = pickFiniteNumber(rawUsage, "inputTokens", "input_tokens");
  const rawOutput = pickFiniteNumber(rawUsage, "outputTokens", "output_tokens");
  const rawThinking = pickFiniteNumber(rawUsage, "thinkingTokens", "thinking_tokens");
  const rawCacheRead = pickFiniteNumber(rawUsage, "cacheReadTokens", "cache_read_tokens");
  const rawTotal = pickFiniteNumber(rawUsage, "totalTokens", "total_tokens");

  const hasValidTokenMetric = [
    rawInput,
    rawOutput,
    rawThinking,
    rawCacheRead,
    rawTotal,
  ].some((val) => val !== null && val >= 0);

  if (!hasValidTokenMetric) {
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
 * Null-safe summation of two usage payloads with OR-semantics for `estimated`
 * and optional `costUsd` accumulation.
 */
export function addUsage(acc, usage) {
  const a = acc ? normalizeUsage(acc) : null;
  const b = usage ? normalizeUsage(usage) : null;

  if (!a && !b) {
    return null;
  }
  if (!a) {
    return { ...b };
  }
  if (!b) {
    return { ...a };
  }

  const hasCost =
    (typeof a.costUsd === "number" && Number.isFinite(a.costUsd) && a.costUsd >= 0) ||
    (typeof b.costUsd === "number" && Number.isFinite(b.costUsd) && b.costUsd >= 0);

  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(hasCost ? { costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0) } : {}),
    estimated: Boolean(a.estimated || b.estimated),
  };
}

/**
 * Creates an empty token-usage ledger for a quest state.
 * @returns {import("./types.mjs").TokenUsageLedger}
 */
export function createEmptyTokenUsage() {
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
    byPersona: {},
    invocations: [],
  };
}

/**
 * @param {{ includeTasks?: boolean }} [options]
 * @returns {import("./types.mjs").TokenUsageBucket}
 */
function createEmptyBucket({ includeTasks = false } = {}) {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    calls: 0,
    estimatedCalls: 0,
    unmeasuredCalls: 0,
    durationMs: 0,
    ...(includeTasks ? { tasks: {} } : {}),
  };
}

function ensureTokenUsageContainer(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new TypeError("recordTokenUsageInState requires a state object.");
  }

  const empty = createEmptyTokenUsage();
  if (!isPlainObject(state.tokenUsage)) {
    state.tokenUsage = empty;
    return state.tokenUsage;
  }

  if (!isPlainObject(state.tokenUsage.totals)) {
    state.tokenUsage.totals = empty.totals;
  } else {
    for (const [key, defaultValue] of Object.entries(empty.totals)) {
      const current = getOwnProperty(state.tokenUsage.totals, key);
      if (typeof current !== "number" || !Number.isFinite(current)) {
        state.tokenUsage.totals[key] = defaultValue;
      }
    }
  }

  if (!isPlainObject(state.tokenUsage.byPersona)) {
    state.tokenUsage.byPersona = {};
  }

  if (!Array.isArray(state.tokenUsage.invocations)) {
    state.tokenUsage.invocations = [];
  }

  return state.tokenUsage;
}

/**
 * @param {import("./types.mjs").TokenUsageBucket} bucket
 * @param {import("./types.mjs").NormalizedUsage | null} usage
 * @param {number} durationMs
 * @param {{ trackDuration?: boolean }} [options]
 */
function applyEntryToBucket(bucket, usage, durationMs, { trackDuration = true } = {}) {
  bucket.calls = (typeof bucket.calls === "number" && Number.isFinite(bucket.calls) ? bucket.calls : 0) + 1;

  if (usage) {
    bucket.inputTokens =
      (typeof bucket.inputTokens === "number" && Number.isFinite(bucket.inputTokens) ? bucket.inputTokens : 0) +
      usage.inputTokens;
    bucket.outputTokens =
      (typeof bucket.outputTokens === "number" && Number.isFinite(bucket.outputTokens) ? bucket.outputTokens : 0) +
      usage.outputTokens;
    bucket.thinkingTokens =
      (typeof bucket.thinkingTokens === "number" && Number.isFinite(bucket.thinkingTokens) ? bucket.thinkingTokens : 0) +
      usage.thinkingTokens;
    bucket.cacheReadTokens =
      (typeof bucket.cacheReadTokens === "number" && Number.isFinite(bucket.cacheReadTokens)
        ? bucket.cacheReadTokens
        : 0) + usage.cacheReadTokens;
    bucket.totalTokens =
      (typeof bucket.totalTokens === "number" && Number.isFinite(bucket.totalTokens) ? bucket.totalTokens : 0) +
      usage.totalTokens;

    if (usage.estimated) {
      bucket.estimatedCalls =
        (typeof bucket.estimatedCalls === "number" && Number.isFinite(bucket.estimatedCalls)
          ? bucket.estimatedCalls
          : 0) + 1;
    }

    if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
      const prevCost =
        typeof bucket.costUsd === "number" && Number.isFinite(bucket.costUsd) && bucket.costUsd >= 0
          ? bucket.costUsd
          : 0;
      bucket.costUsd = prevCost + usage.costUsd;
    }
  } else {
    bucket.unmeasuredCalls =
      (typeof bucket.unmeasuredCalls === "number" && Number.isFinite(bucket.unmeasuredCalls)
        ? bucket.unmeasuredCalls
        : 0) + 1;
  }

  if (trackDuration) {
    bucket.durationMs =
      (typeof bucket.durationMs === "number" && Number.isFinite(bucket.durationMs) ? bucket.durationMs : 0) +
      durationMs;
  }
}

/**
 * Records a single LLM invocation's token usage into `state.tokenUsage`
 * (idempotently initializing legacy states and protecting against prototype-key
 * collisions on arbitrary task/step identifiers).
 */
export function recordTokenUsageInState(state, entry = {}) {
  const tokenUsage = ensureTokenUsageContainer(state);
  const persona = normalizePersona(entry?.persona);
  const task =
    typeof entry?.task === "string" && entry.task.trim().length > 0
      ? entry.task.trim()
      : persona;
  const usage = normalizeUsage(entry?.usage);
  const durationMs =
    typeof entry?.durationMs === "number" &&
    Number.isFinite(entry.durationMs) &&
    entry.durationMs >= 0
      ? Math.round(entry.durationMs)
      : 0;

  const record = {
    ts:
      typeof entry?.ts === "string" && entry.ts.length > 0
        ? entry.ts
        : new Date().toISOString(),
    persona,
    task,
    stage: entry?.stage ?? null,
    revision: entry?.revision ?? null,
    attempt: entry?.attempt ?? null,
    adapter: entry?.adapter ?? null,
    model: entry?.model ?? null,
    effort: entry?.effort ?? null,
    status: entry?.status ?? "ok",
    durationMs,
    usage: usage ? { ...usage } : null,
  };

  tokenUsage.invocations.push(record);
  applyEntryToBucket(tokenUsage.totals, usage, durationMs, { trackDuration: false });

  let personaBucket = getOwnProperty(tokenUsage.byPersona, persona);
  if (!isPlainObject(personaBucket)) {
    personaBucket = setOwnProperty(
      tokenUsage.byPersona,
      persona,
      createEmptyBucket({ includeTasks: true })
    );
  }
  if (!isPlainObject(personaBucket.tasks)) {
    personaBucket.tasks = {};
  }
  applyEntryToBucket(personaBucket, usage, durationMs, { trackDuration: true });

  let taskBucket = getOwnProperty(personaBucket.tasks, task);
  if (!isPlainObject(taskBucket)) {
    taskBucket = setOwnProperty(
      personaBucket.tasks,
      task,
      createEmptyBucket({ includeTasks: false })
    );
  }
  applyEntryToBucket(taskBucket, usage, durationMs, { trackDuration: true });

  return state;
}

function readBucketNumber(bucket, key) {
  const val = getOwnProperty(bucket, key);
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : 0;
}

/**
 * Produces a sorted bottleneck summary from a quest's `tokenUsage` ledger.
 */
export function summarizeTokenUsage(tokenUsage) {
  const rawTotals = isPlainObject(tokenUsage?.totals) ? tokenUsage.totals : {};

  const totals = {
    inputTokens: readBucketNumber(rawTotals, "inputTokens"),
    outputTokens: readBucketNumber(rawTotals, "outputTokens"),
    thinkingTokens: readBucketNumber(rawTotals, "thinkingTokens"),
    cacheReadTokens: readBucketNumber(rawTotals, "cacheReadTokens"),
    totalTokens: readBucketNumber(rawTotals, "totalTokens"),
    calls: readBucketNumber(rawTotals, "calls"),
    estimatedCalls: readBucketNumber(rawTotals, "estimatedCalls"),
    unmeasuredCalls: readBucketNumber(rawTotals, "unmeasuredCalls"),
    ...(typeof getOwnProperty(rawTotals, "costUsd") === "number" &&
    Number.isFinite(rawTotals.costUsd) &&
    rawTotals.costUsd >= 0
      ? { costUsd: rawTotals.costUsd }
      : {}),
  };

  const estimated = totals.calls > 0 && totals.estimatedCalls > 0;
  const grandTotal = totals.totalTokens;
  const rawByPersona = isPlainObject(tokenUsage?.byPersona) ? tokenUsage.byPersona : {};

  const personas = [];
  for (const [personaId, bucket] of Object.entries(rawByPersona)) {
    if (!isPlainObject(bucket)) {
      continue;
    }

    const rawTasks = isPlainObject(bucket.tasks) ? bucket.tasks : {};
    const tasks = [];
    for (const [taskName, taskBucket] of Object.entries(rawTasks)) {
      if (!isPlainObject(taskBucket)) {
        continue;
      }
      const tCalls = readBucketNumber(taskBucket, "calls");
      const tEstimatedCalls = readBucketNumber(taskBucket, "estimatedCalls");
      const tTotal = readBucketNumber(taskBucket, "totalTokens");
      const tCost = getOwnProperty(taskBucket, "costUsd");
      tasks.push({
        task: taskName,
        inputTokens: readBucketNumber(taskBucket, "inputTokens"),
        outputTokens: readBucketNumber(taskBucket, "outputTokens"),
        thinkingTokens: readBucketNumber(taskBucket, "thinkingTokens"),
        cacheReadTokens: readBucketNumber(taskBucket, "cacheReadTokens"),
        totalTokens: tTotal,
        calls: tCalls,
        estimatedCalls: tEstimatedCalls,
        unmeasuredCalls: readBucketNumber(taskBucket, "unmeasuredCalls"),
        estimated: tCalls > 0 && tEstimatedCalls > 0,
        durationMs: readBucketNumber(taskBucket, "durationMs"),
        sharePct: computeSharePct(tTotal, grandTotal),
        ...(typeof tCost === "number" && Number.isFinite(tCost) && tCost >= 0
          ? { costUsd: tCost }
          : {}),
      });
    }
    tasks.sort(compareTasks);

    const pCalls = readBucketNumber(bucket, "calls");
    const pEstimatedCalls = readBucketNumber(bucket, "estimatedCalls");
    const pTotal = readBucketNumber(bucket, "totalTokens");
    const pCost = getOwnProperty(bucket, "costUsd");
    personas.push({
      persona: personaId,
      inputTokens: readBucketNumber(bucket, "inputTokens"),
      outputTokens: readBucketNumber(bucket, "outputTokens"),
      thinkingTokens: readBucketNumber(bucket, "thinkingTokens"),
      cacheReadTokens: readBucketNumber(bucket, "cacheReadTokens"),
      totalTokens: pTotal,
      calls: pCalls,
      estimatedCalls: pEstimatedCalls,
      unmeasuredCalls: readBucketNumber(bucket, "unmeasuredCalls"),
      estimated: pCalls > 0 && pEstimatedCalls > 0,
      durationMs: readBucketNumber(bucket, "durationMs"),
      sharePct: computeSharePct(pTotal, grandTotal),
      ...(typeof pCost === "number" && Number.isFinite(pCost) && pCost >= 0
        ? { costUsd: pCost }
        : {}),
      tasks,
    });
  }

  personas.sort(comparePersonas);

  const bottleneckPersona =
    grandTotal > 0 && personas.length > 0 && personas[0].totalTokens > 0
      ? personas[0]
      : null;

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
            (personaOrderRank(p.persona) < personaOrderRank(bottleneckTask.persona) ||
              (personaOrderRank(p.persona) === personaOrderRank(bottleneckTask.persona) &&
                String(t.task).localeCompare(String(bottleneckTask.task)) < 0)))
        ) {
          bottleneckTask = {
            persona: p.persona,
            task: t.task,
            totalTokens: t.totalTokens,
            sharePct: t.sharePct,
          };
        }
      }
    }
  }

  return {
    totals,
    estimated,
    personas,
    bottleneckPersona,
    bottleneckTask,
  };
}

/**
 * Aggregates usage across `tokenUsage.invocations` filtered by any combination
 * of `{ persona, revision, attempt, task }`.
 * Callers needing a `NormalizedUsage` must unwrap `.usage` (and `.byTask`).
 * @param {any} tokenUsage
 * @param {{ persona?: string, revision?: number, attempt?: number, task?: string }} [filter]
 */
export function summarizeUsageForScope(
  tokenUsage,
  { persona, revision, attempt, task } = {}
) {
  const invocations = Array.isArray(tokenUsage?.invocations)
    ? tokenUsage.invocations
    : [];
  const normalizedPersonaFilter =
    persona !== undefined ? normalizePersona(persona) : undefined;

  let usage = null;
  let calls = 0;
  const byTask = {};

  for (const inv of invocations) {
    if (!inv || typeof inv !== "object") {
      continue;
    }
    const invPersona = normalizePersona(inv.persona);
    if (normalizedPersonaFilter !== undefined && invPersona !== normalizedPersonaFilter) {
      continue;
    }
    if (revision !== undefined && inv.revision !== revision) {
      continue;
    }
    if (attempt !== undefined && inv.attempt !== attempt) {
      continue;
    }
    if (task !== undefined && inv.task !== task) {
      continue;
    }

    calls += 1;
    const invUsage = normalizeUsage(inv.usage);
    usage = addUsage(usage, invUsage);

    const taskName =
      typeof inv.task === "string" && inv.task.length > 0 ? inv.task : invPersona;
    const invDuration =
      typeof inv.durationMs === "number" &&
      Number.isFinite(inv.durationMs) &&
      inv.durationMs >= 0
        ? Math.round(inv.durationMs)
        : 0;

    const existing = getOwnProperty(byTask, taskName);
    if (!existing) {
      const base = invUsage
        ? { ...invUsage }
        : {
            inputTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 0,
            estimated: false,
          };
      setOwnProperty(byTask, taskName, {
        ...base,
        calls: 1,
        durationMs: invDuration,
      });
    } else {
      const summed = addUsage(existing, invUsage);
      const next = {
        ...(summed ?? {
          inputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          estimated: false,
        }),
        calls: existing.calls + 1,
        durationMs: existing.durationMs + invDuration,
      };
      setOwnProperty(byTask, taskName, next);
    }
  }

  return {
    usage,
    calls,
    byTask,
  };
}

/**
 * Formats a token count as RPG Gold using deterministic locale-independent
 * comma grouping or compact `k` / `M` notation.
 */
export function formatGold(
  tokens,
  { compact = false, estimated = false, suffix = "gold" } = {}
) {
  const safe =
    typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
      ? Math.round(tokens)
      : 0;
  const prefix = estimated ? "~" : "";

  if (!compact) {
    const formatted = formatIntWithCommas(safe);
    return suffix ? `${prefix}${formatted} ${suffix}` : `${prefix}${formatted}`;
  }

  const compactUnit = suffix === "gold" ? "g" : suffix;
  if (safe < 1000) {
    if (!compactUnit) {
      return `${prefix}${safe}`;
    }
    return compactUnit === "g"
      ? `${prefix}${safe}g`
      : `${prefix}${safe} ${compactUnit}`;
  }

  if (safe < 999_950) {
    const scaled = `${(safe / 1000).toFixed(1)}k`;
    return compactUnit ? `${prefix}${scaled} ${compactUnit}` : `${prefix}${scaled}`;
  }

  const scaled = `${(safe / 1_000_000).toFixed(2)}M`;
  return compactUnit ? `${prefix}${scaled} ${compactUnit}` : `${prefix}${scaled}`;
}

/**
 * Formats a token usage breakdown string (`in 1,200 · out 350 · think 100 · cache 800`),
 * always showing `in` and `out`, and including `think` / `cache` when non-zero
 * (or when `includeZero: true`).
 */
export function formatUsageBreakdown(usage, { includeZero = false } = {}) {
  const normalized = normalizeUsage(usage);
  if (!normalized) {
    return "";
  }

  const parts = [
    `in ${formatIntWithCommas(normalized.inputTokens)}`,
    `out ${formatIntWithCommas(normalized.outputTokens)}`,
  ];

  if (includeZero || normalized.thinkingTokens > 0) {
    parts.push(`think ${formatIntWithCommas(normalized.thinkingTokens)}`);
  }
  if (includeZero || normalized.cacheReadTokens > 0) {
    parts.push(`cache ${formatIntWithCommas(normalized.cacheReadTokens)}`);
  }

  return parts.join(" · ");
}
