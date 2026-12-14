import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addUsage,
  createEmptyTokenUsage,
  formatGold,
  formatUsageBreakdown,
  normalizeUsage,
  recordTokenUsageInState,
  summarizeTokenUsage,
  summarizeUsageForScope,
} from "../src/core/usage.mjs";

describe("normalizeUsage", () => {
  it("parses agy snake_case and camelCase payloads with optional costUsd", () => {
    const fromSnake = normalizeUsage({
      input_tokens: 1200,
      output_tokens: 350,
      thinking_tokens: 100,
      cache_read_tokens: 800,
      total_tokens: 2450,
      cost_usd: 0.25,
    });
    assert.deepEqual(fromSnake, {
      inputTokens: 1200,
      outputTokens: 350,
      thinkingTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 2450,
      costUsd: 0.25,
      estimated: false,
    });

    const fromCamel = normalizeUsage(
      {
        inputTokens: 900,
        outputTokens: 120,
        thinkingTokens: 30,
        cacheReadTokens: 50,
        totalTokens: 1100,
        costUsd: 0,
      },
      { defaultEstimated: true }
    );
    assert.deepEqual(fromCamel, {
      inputTokens: 900,
      outputTokens: 120,
      thinkingTokens: 30,
      cacheReadTokens: 50,
      totalTokens: 1100,
      costUsd: 0,
      estimated: true,
    });

    // Explicit estimated boolean overrides defaultEstimated
    const explicitMeasured = normalizeUsage(
      { inputTokens: 100, outputTokens: 50, estimated: false },
      { defaultEstimated: true }
    );
    assert.equal(explicitMeasured.estimated, false);
    assert.equal(explicitMeasured.totalTokens, 150);
  });

  it("falls back to component sum when total_tokens is omitted or placeholder 0 with positive components", () => {
    const omittedTotal = normalizeUsage({
      input_tokens: 400,
      output_tokens: 100,
      thinking_tokens: 50,
      cache_read_tokens: 250,
    });
    assert.equal(omittedTotal.totalTokens, 800);

    const placeholderZeroTotal = normalizeUsage({
      input_tokens: 400,
      output_tokens: 100,
      total_tokens: 0,
    });
    assert.equal(placeholderZeroTotal.totalTokens, 500);

    // Explicit all-zero envelope remains valid with totalTokens: 0
    const allZero = normalizeUsage({
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    });
    assert.deepEqual(allZero, {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      estimated: false,
    });

    // Total-only payload preserves positive totalTokens
    const totalOnly = normalizeUsage({ total_tokens: 512 });
    assert.deepEqual(totalOnly, {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 512,
      estimated: false,
    });
  });

  it("clamps negative and non-finite components, omits invalid costUsd, and returns null for invalid inputs", () => {
    const clamped = normalizeUsage({
      input_tokens: -50,
      output_tokens: 120.6,
      thinking_tokens: Number.NaN,
      cache_read_tokens: Number.POSITIVE_INFINITY,
      cost_usd: -1.5,
    });
    assert.deepEqual(clamped, {
      inputTokens: 0,
      outputTokens: 121,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 121,
      estimated: false,
    });
    assert.equal(Object.hasOwn(clamped, "costUsd"), false);

    assert.equal(normalizeUsage(null), null);
    assert.equal(normalizeUsage(undefined), null);
    assert.equal(normalizeUsage("100"), null);
    assert.equal(normalizeUsage(42), null);
    assert.equal(normalizeUsage([100, 50]), null);
    assert.equal(normalizeUsage(new Date()), null);
    assert.equal(normalizeUsage({}), null);
    assert.equal(normalizeUsage({ cost_usd: 0.5 }), null);
    assert.equal(
      normalizeUsage({ input_tokens: -10, output_tokens: Number.NaN }),
      null
    );
  });
});

describe("addUsage", () => {
  it("handles null operands, sums all counters, applies OR-semantics to estimated, and sums costUsd", () => {
    assert.equal(addUsage(null, null), null);
    assert.equal(addUsage(undefined, {}), null);

    const a = {
      inputTokens: 1200,
      outputTokens: 350,
      thinkingTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 2450,
      costUsd: 0.25,
      estimated: false,
    };
    const b = {
      input_tokens: 900,
      output_tokens: 120,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 1020,
      cost_usd: 0.5,
      estimated: true,
    };

    const onlyA = addUsage(a, null);
    assert.deepEqual(onlyA, a);
    assert.notEqual(onlyA, a);

    const onlyB = addUsage(null, b);
    assert.deepEqual(onlyB, {
      inputTokens: 900,
      outputTokens: 120,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 1020,
      costUsd: 0.5,
      estimated: true,
    });

    const summed = addUsage(a, b);
    assert.deepEqual(summed, {
      inputTokens: 2100,
      outputTokens: 470,
      thinkingTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 3470,
      costUsd: 0.75,
      estimated: true,
    });

    // costUsd omitted when neither operand carries it
    const noCost = addUsage(
      { inputTokens: 100, outputTokens: 50, estimated: false },
      { inputTokens: 200, outputTokens: 25, estimated: false }
    );
    assert.deepEqual(noCost, {
      inputTokens: 300,
      outputTokens: 75,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 375,
      estimated: false,
    });
    assert.equal(Object.hasOwn(noCost, "costUsd"), false);

    // costUsd preserved when only one operand carries it
    const oneSideCost = addUsage(
      { inputTokens: 100, outputTokens: 50, costUsd: 0.125 },
      { inputTokens: 50, outputTokens: 50 }
    );
    assert.equal(oneSideCost.costUsd, 0.125);
  });
});

describe("createEmptyTokenUsage and recordTokenUsageInState", () => {
  it("initializes legacy states, accumulates per-persona and per-task buckets, and tracks estimated/unmeasured calls", () => {
    const empty = createEmptyTokenUsage();
    assert.deepEqual(empty, {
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
    });

    // Legacy state missing tokenUsage entirely
    const legacyState = { questId: "q-legacy", state: "ANALYZING" };
    const returned = recordTokenUsageInState(legacyState, {
      ts: "2026-12-14T00:00:00.000Z",
      persona: "SAGE",
      task: "sage-draft",
      stage: "ANALYZING",
      revision: 1,
      attempt: null,
      adapter: "agy",
      model: "gemini-2.5-pro",
      effort: "high",
      status: "ok",
      durationMs: 4200,
      usage: {
        input_tokens: 1200,
        output_tokens: 350,
        thinking_tokens: 100,
        cache_read_tokens: 800,
        total_tokens: 2450,
        cost_usd: 0.25,
      },
    });
    assert.equal(returned, legacyState);

    recordTokenUsageInState(legacyState, {
      ts: "2026-12-14T00:01:00.000Z",
      persona: "sage",
      task: "sage-draft",
      stage: "ANALYZING",
      revision: 1,
      attempt: null,
      adapter: "mock",
      model: null,
      effort: null,
      status: "ok",
      durationMs: 300,
      usage: { inputTokens: 100, outputTokens: 50, estimated: true },
    });

    recordTokenUsageInState(legacyState, {
      ts: "2026-12-14T00:02:00.000Z",
      persona: "unknown-role",
      task: "mystery-step",
      stage: "ANALYZING",
      status: "timeout",
      durationMs: 1000,
      usage: null,
    });

    assert.deepEqual(legacyState.tokenUsage.totals, {
      inputTokens: 1300,
      outputTokens: 400,
      thinkingTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 2600,
      calls: 3,
      estimatedCalls: 1,
      unmeasuredCalls: 1,
      costUsd: 0.25,
    });

    assert.equal(legacyState.tokenUsage.invocations.length, 3);
    assert.equal(legacyState.tokenUsage.invocations[0].persona, "sage");
    assert.equal(legacyState.tokenUsage.invocations[2].persona, "guild");
    assert.equal(legacyState.tokenUsage.invocations[2].usage, null);

    assert.deepEqual(legacyState.tokenUsage.byPersona.sage.tasks["sage-draft"], {
      inputTokens: 1300,
      outputTokens: 400,
      thinkingTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 2600,
      calls: 2,
      estimatedCalls: 1,
      unmeasuredCalls: 0,
      durationMs: 4500,
      costUsd: 0.25,
    });

    assert.equal(legacyState.tokenUsage.byPersona.guild.unmeasuredCalls, 1);
    assert.equal(legacyState.tokenUsage.byPersona.guild.calls, 1);
  });

  it("handles prototype-colliding task keys (__proto__, constructor, toString) safely", () => {
    const state = { questId: "q-proto" };

    recordTokenUsageInState(state, {
      persona: "artificer",
      task: "__proto__",
      durationMs: 100,
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    recordTokenUsageInState(state, {
      persona: "artificer",
      task: "constructor",
      durationMs: 200,
      usage: { inputTokens: 150, outputTokens: 50 },
    });
    recordTokenUsageInState(state, {
      persona: "artificer",
      task: "toString",
      durationMs: 300,
      usage: { inputTokens: 250, outputTokens: 50 },
    });

    const tasks = state.tokenUsage.byPersona.artificer.tasks;
    assert.equal(Object.getPrototypeOf(tasks), Object.prototype);
    assert.equal(Object.hasOwn(tasks, "__proto__"), true);
    assert.equal(Object.hasOwn(tasks, "constructor"), true);
    assert.equal(Object.hasOwn(tasks, "toString"), true);
    assert.equal(tasks["__proto__"].totalTokens, 100);
    assert.equal(tasks.constructor.totalTokens, 200);
    assert.equal(tasks.toString.totalTokens, 300);
    assert.equal(Object.prototype.totalTokens, undefined);

    // Survives JSON round-trip and subsequent updates
    const roundTripped = JSON.parse(JSON.stringify(state));
    recordTokenUsageInState(roundTripped, {
      persona: "artificer",
      task: "__proto__",
      durationMs: 50,
      usage: { inputTokens: 40, outputTokens: 10 },
    });
    assert.equal(roundTripped.tokenUsage.byPersona.artificer.tasks["__proto__"].totalTokens, 150);

    const summary = summarizeTokenUsage(roundTripped.tokenUsage);
    assert.deepEqual(
      summary.personas[0].tasks.map((t) => t.task),
      ["toString", "constructor", "__proto__"]
    );

    const scoped = summarizeUsageForScope(roundTripped.tokenUsage, { persona: "artificer" });
    assert.equal(Object.hasOwn(scoped.byTask, "__proto__"), true);
    assert.equal(scoped.byTask["__proto__"].totalTokens, 150);
    assert.equal(scoped.byTask["__proto__"].calls, 2);
    assert.equal(scoped.byTask.constructor.totalTokens, 200);
    assert.equal(scoped.byTask.toString.totalTokens, 300);
  });
});

describe("summarizeTokenUsage and summarizeUsageForScope", () => {
  it("sorts bottlenecks descending with canonical tie-breaking and computes rounded sharePct", () => {
    const emptySummary = summarizeTokenUsage(null);
    assert.equal(emptySummary.estimated, false);
    assert.deepEqual(emptySummary.personas, []);
    assert.equal(emptySummary.bottleneckPersona, null);
    assert.equal(emptySummary.bottleneckTask, null);

    // Unmeasured-only calls keep bottlenecks null when totalTokens === 0
    const unmeasuredState = {};
    recordTokenUsageInState(unmeasuredState, {
      persona: "sage",
      task: "sage-draft",
      usage: null,
    });
    const unmeasuredSummary = summarizeTokenUsage(unmeasuredState.tokenUsage);
    assert.equal(unmeasuredSummary.totals.calls, 1);
    assert.equal(unmeasuredSummary.totals.unmeasuredCalls, 1);
    assert.equal(unmeasuredSummary.bottleneckPersona, null);
    assert.equal(unmeasuredSummary.bottleneckTask, null);

    const state = {};
    recordTokenUsageInState(state, {
      persona: "goldfish",
      task: "goldfish-design",
      revision: 1,
      durationMs: 1200,
      usage: { inputTokens: 800, outputTokens: 200 },
    });
    recordTokenUsageInState(state, {
      persona: "sage",
      task: "sage-draft",
      revision: 1,
      durationMs: 1500,
      usage: { inputTokens: 700, outputTokens: 300 },
    });
    recordTokenUsageInState(state, {
      persona: "artificer",
      task: "artificer-plan-1",
      attempt: 1,
      durationMs: 900,
      usage: { inputTokens: 400, outputTokens: 100 },
    });
    recordTokenUsageInState(state, {
      persona: "artificer",
      task: "artificer-a1-w1-core",
      attempt: 1,
      durationMs: 3100,
      usage: { inputTokens: 1200, outputTokens: 300, estimated: true },
    });

    const summary = summarizeTokenUsage(state.tokenUsage);
    assert.equal(summary.totals.totalTokens, 4000);
    assert.equal(summary.estimated, true);

    // Artificer (2000) first, then tie between sage (1000) and goldfish (1000) broken by canonical order
    assert.deepEqual(
      summary.personas.map((p) => p.persona),
      ["artificer", "sage", "goldfish"]
    );
    assert.equal(summary.personas[0].sharePct, 50);
    assert.equal(summary.personas[1].sharePct, 25);
    assert.equal(summary.personas[2].sharePct, 25);
    assert.deepEqual(
      summary.personas[0].tasks.map((t) => [t.task, t.totalTokens, t.sharePct]),
      [
        ["artificer-a1-w1-core", 1500, 37.5],
        ["artificer-plan-1", 500, 12.5],
      ]
    );
    assert.equal(summary.bottleneckPersona.persona, "artificer");
    assert.deepEqual(summary.bottleneckTask, {
      persona: "artificer",
      task: "artificer-a1-w1-core",
      totalTokens: 1500,
      sharePct: 37.5,
    });
  });

  it("filters invocations by persona, revision, attempt, and task in summarizeUsageForScope", () => {
    const state = {};
    recordTokenUsageInState(state, {
      persona: "sage",
      task: "sage-draft",
      revision: 1,
      durationMs: 1000,
      usage: { inputTokens: 600, outputTokens: 200 },
    });
    recordTokenUsageInState(state, {
      persona: "sage",
      task: "sage-revise-rev2",
      revision: 2,
      durationMs: 800,
      usage: { inputTokens: 400, outputTokens: 100 },
    });
    recordTokenUsageInState(state, {
      persona: "artificer",
      task: "artificer-a1-w1-core",
      attempt: 1,
      durationMs: 2500,
      usage: { inputTokens: 1000, outputTokens: 500 },
    });
    recordTokenUsageInState(state, {
      persona: "artificer",
      task: "artificer-a2-w1-core",
      attempt: 2,
      durationMs: 1200,
      usage: null,
    });

    const rev1Sage = summarizeUsageForScope(state.tokenUsage, {
      persona: "sage",
      revision: 1,
    });
    assert.equal(rev1Sage.calls, 1);
    assert.equal(rev1Sage.usage.totalTokens, 800);
    assert.equal(rev1Sage.byTask["sage-draft"].durationMs, 1000);
    assert.equal(Object.keys(rev1Sage.byTask).length, 1);

    const artAttempt2 = summarizeUsageForScope(state.tokenUsage, {
      persona: "artificer",
      attempt: 2,
    });
    assert.equal(artAttempt2.calls, 1);
    assert.equal(artAttempt2.usage, null);
    assert.equal(artAttempt2.byTask["artificer-a2-w1-core"].calls, 1);
    assert.equal(artAttempt2.byTask["artificer-a2-w1-core"].totalTokens, 0);

    const exactTask = summarizeUsageForScope(state.tokenUsage, {
      task: "artificer-a1-w1-core",
    });
    assert.equal(exactTask.calls, 1);
    assert.equal(exactTask.usage.totalTokens, 1500);

    const noMatch = summarizeUsageForScope(state.tokenUsage, {
      persona: "paladin",
    });
    assert.deepEqual(noMatch, { usage: null, calls: 0, byTask: {} });
  });
});

describe("formatGold and formatUsageBreakdown", () => {
  it("formats exact and compact Gold strings with deterministic comma grouping and ~ estimated prefix", () => {
    assert.equal(formatGold(0), "0 gold");
    assert.equal(formatGold(-100), "0 gold");
    assert.equal(formatGold(Number.NaN), "0 gold");
    assert.equal(formatGold(850), "850 gold");
    assert.equal(formatGold(2450), "2,450 gold");
    assert.equal(formatGold(2450, { estimated: true }), "~2,450 gold");
    assert.equal(formatGold(1234567), "1,234,567 gold");
    assert.equal(formatGold(2450, { suffix: "" }), "2,450");

    assert.equal(formatGold(850, { compact: true }), "850g");
    assert.equal(formatGold(850, { compact: true, estimated: true }), "~850g");
    assert.equal(formatGold(850, { compact: true, suffix: "" }), "850");
    assert.equal(formatGold(12400, { compact: true }), "12.4k g");
    assert.equal(formatGold(12400, { compact: true, suffix: "" }), "12.4k");
    assert.equal(
      formatGold(12400, { compact: true, estimated: true, suffix: "" }),
      "~12.4k"
    );
    assert.equal(formatGold(42850, { compact: true }), "42.9k g");
    assert.equal(formatGold(1250000, { compact: true }), "1.25M g");
    assert.equal(
      formatGold(1250000, { compact: true, estimated: true }),
      "~1.25M g"
    );
    assert.equal(formatGold(1250000, { compact: true, suffix: "" }), "1.25M");
    assert.equal(formatGold(999950, { compact: true }), "1.00M g");
  });

  it("formats token usage breakdowns showing in/out always and think/cache when non-zero", () => {
    assert.equal(
      formatUsageBreakdown({
        inputTokens: 1200,
        outputTokens: 350,
        thinkingTokens: 100,
        cacheReadTokens: 800,
        totalTokens: 2450,
      }),
      "in 1,200 · out 350 · think 100 · cache 800"
    );

    assert.equal(
      formatUsageBreakdown({
        inputTokens: 900,
        outputTokens: 120,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 1020,
      }),
      "in 900 · out 120"
    );

    assert.equal(
      formatUsageBreakdown(
        {
          inputTokens: 900,
          outputTokens: 120,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 1020,
        },
        { includeZero: true }
      ),
      "in 900 · out 120 · think 0 · cache 0"
    );

    assert.equal(formatUsageBreakdown(null), "");
    assert.equal(formatUsageBreakdown({}), "");
  });
});
