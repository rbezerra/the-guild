#!/usr/bin/env node
// @ts-check
/**
 * Repeatable CLI benchmark harness comparing:
 *   1. `print-json` (`agy --print --output-format json`)
 *   2. `print-stream-json` (`agy --print --output-format stream-json`)
 *   3. `acp` (`agy acp`, JSON-RPC 2.0 over stdio via `tools/acp-client.mjs`)
 * under identical Guild isolation (`buildAgentEnv`, `ensureRuntimeDirs`,
 * redacted logs, `killProcessTree`, and Guild schema validators).
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyAgyFailure,
  createAgyAdapter,
  parseAgyJsonEnvelope,
} from "../src/adapters/agy.mjs";
import {
  buildAgentEnv,
  createAdapterExec,
  ensureRuntimeDirs,
  killProcessTree,
} from "../src/core/process.mjs";
import { createRedactingLineTransform, redact } from "../src/core/redactor.mjs";
import { normalizeUsage } from "../src/core/usage.mjs";
import {
  validateLocalConfig,
  validateReviewReport,
  validateWavePlan,
} from "../src/core/validators.mjs";
import { MAX_ACP_LINE_BYTES, runAcpInvocation } from "./acp-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_GUILD_ROOT = path.resolve(__dirname, "..");

export const ALLOWED_BENCH_MODES = Object.freeze([
  "print-json",
  "print-stream-json",
  "acp",
]);

const ALLOWED_MODE_SET = new Set(ALLOWED_BENCH_MODES);

const DEFAULT_READ_ONLY_PROMPT = [
  "Read-only benchmark probe for The Guild transport evaluation.",
  "Do not modify any files or run shell commands.",
  "Inspect the current workspace and reply concisely with the repository name and a one-sentence summary of its purpose.",
].join("\n");

const DEFAULT_STRUCTURED_PROMPT = [
  "Read-only structured output benchmark probe for The Guild transport evaluation.",
  "Do not modify any files or run shell commands.",
  "Return a valid JSON response strictly matching the requested schema.",
].join("\n");

const UNSUPPORTED_TRANSPORT_RE =
  /unknown[^\n]*output-format|invalid[^\n]*output-format|unsupported[^\n]*stream-json|unrecognized[^\n]*stream-json|invalid value[^\n]*stream-json|unknown (?:sub)?command[^\n]*acp|unrecognized (?:sub)?command[^\n]*acp|unknown flag[^\n]*output-format|acp[^\n]*not supported|stream-json[^\n]*not supported/i;

/**
 * @typedef {"print-json" | "print-stream-json" | "acp"} BenchTransportMode
 */

/**
 * @typedef {{
 *   cwd: string,
 *   modes: BenchTransportMode[],
 *   runs: number,
 *   timeoutSec: number,
 *   model: string | null,
 *   effort: string | null,
 *   permissionMode: "read_only" | "workspace_write",
 *   schema: string | null,
 *   binary: string | null,
 *   out: string | null,
 *   dryRun: boolean,
 *   help: boolean,
 * }} BenchCliOptions
 */

/**
 * @typedef {{
 *   transport: BenchTransportMode,
 *   runIndex: number,
 *   status: string,
 *   skipped?: boolean,
 *   reason?: string | null,
 *   durationMs: number | null,
 *   handshakeMs: number | null,
 *   timeToFirstEventMs: number | null,
 *   timeToFirstTokenMs: number | null,
 *   eventCount: number,
 *   usage?: import("../src/core/types.mjs").NormalizedUsage | null,
 *   structuredJsonParsed: boolean | null,
 *   schemaApplicable: boolean,
 *   schemaChecked: boolean,
 *   schemaValid: boolean | null,
 *   schemaValidator: string | null,
 *   cleanExit: boolean,
 *   error?: string | null,
 * }} BenchRunRecord
 */

/**
 * Strips an outer Markdown ```json ... ``` code fence if present.
 * @param {string} text
 * @returns {string}
 */
function stripJsonFence(text) {
  const trimmed = String(text).trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (match) {
    return match[1].trim();
  }
  return trimmed;
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isWindowsBatchShim(filePath) {
  return /\.(cmd|bat)$/i.test(filePath);
}

/**
 * @param {fs.WriteStream | null} stream
 * @returns {Promise<void>}
 */
function closeWriteStream(stream) {
  if (!stream) {
    return Promise.resolve();
  }
  if (stream.writableFinished || stream.closed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      resolve();
    };
    stream.once("finish", done);
    stream.once("close", done);
    stream.once("error", done);
    stream.end();
  });
}

/**
 * Parses CLI flags for `tools/bench-acp.mjs`.
 * @param {string[]} argv
 * @returns {BenchCliOptions}
 */
export function parseBenchArgs(argv = []) {
  /** @type {BenchCliOptions} */
  const opts = {
    cwd: process.cwd(),
    modes: ["print-json", "print-stream-json", "acp"],
    runs: 1,
    timeoutSec: 120,
    model: null,
    effort: null,
    permissionMode: "read_only",
    schema: null,
    binary: null,
    out: null,
    dryRun: false,
    help: false,
  };

  /**
   * @param {string} flag
   * @param {string | undefined} inlineVal
   * @param {number} idx
   * @returns {{ value: string, nextIdx: number }}
   */
  function consumeValue(flag, inlineVal, idx) {
    if (inlineVal !== undefined) {
      return { value: inlineVal, nextIdx: idx };
    }
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for flag ${flag}`);
    }
    return { value: argv[idx + 1], nextIdx: idx + 1 };
  }

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") {
      opts.help = true;
      continue;
    }
    if (raw === "--dry-run") {
      opts.dryRun = true;
      continue;
    }

    const eqIdx = raw.indexOf("=");
    const flag = eqIdx !== -1 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx !== -1 ? raw.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case "--cwd": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        if (!value.trim()) {
          throw new Error("--cwd must be a non-empty directory path");
        }
        opts.cwd = path.resolve(value);
        break;
      }
      case "--modes": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        const parts = value
          .split(",")
          .map((m) => m.trim())
          .filter(Boolean);
        if (parts.length === 0) {
          throw new Error(`--modes must list at least one mode (${ALLOWED_BENCH_MODES.join(", ")})`);
        }
        /** @type {BenchTransportMode[]} */
        const deduped = [];
        for (const mode of parts) {
          if (!ALLOWED_MODE_SET.has(/** @type {any} */ (mode))) {
            throw new Error(
              `Invalid mode "${mode}". Allowed modes: ${ALLOWED_BENCH_MODES.join(", ")}`
            );
          }
          const typedMode = /** @type {BenchTransportMode} */ (mode);
          if (!deduped.includes(typedMode)) {
            deduped.push(typedMode);
          }
        }
        opts.modes = deduped;
        break;
      }
      case "--runs": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
          throw new Error(`Invalid --runs "${value}": must be an integer between 1 and 50`);
        }
        opts.runs = parsed;
        break;
      }
      case "--timeout-sec": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 5 || parsed > 3600) {
          throw new Error(
            `Invalid --timeout-sec "${value}": must be an integer between 5 and 3600`
          );
        }
        opts.timeoutSec = parsed;
        break;
      }
      case "--model": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        opts.model = value.trim() || null;
        break;
      }
      case "--effort": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        opts.effort = value.trim() || null;
        break;
      }
      case "--permission-mode": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        if (value !== "read_only" && value !== "workspace_write") {
          throw new Error(
            `Invalid --permission-mode "${value}": must be "read_only" or "workspace_write"`
          );
        }
        opts.permissionMode = value;
        break;
      }
      case "--schema": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        if (!value.trim()) {
          throw new Error("--schema must be a non-empty file path");
        }
        opts.schema = path.resolve(value);
        break;
      }
      case "--binary": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        if (!value.trim()) {
          throw new Error("--binary must be a non-empty path");
        }
        opts.binary = value.trim();
        break;
      }
      case "--out": {
        const { value, nextIdx } = consumeValue(flag, inlineVal, i);
        i = nextIdx;
        if (!value.trim()) {
          throw new Error("--out must be a non-empty output file path");
        }
        opts.out = path.resolve(value);
        break;
      }
      default:
        throw new Error(`Unknown CLI argument: ${raw}`);
    }
  }

  return opts;
}

/**
 * Detects whether CLI output indicates that a transport (`stream-json` or `acp`)
 * is unsupported by the installed `agy` binary so the benchmark can skip gracefully.
 * @param {string} [stderrText]
 * @param {string} [stdoutText]
 * @returns {boolean}
 */
export function isUnsupportedTransportError(stderrText = "", stdoutText = "") {
  const combined = `${stderrText || ""}\n${stdoutText || ""}`;
  return UNSUPPORTED_TRANSPORT_RE.test(combined);
}

/**
 * Parses NDJSON lines emitted by `agy --print --output-format stream-json`.
 * Accepts either plain strings or `{ line: string, elapsedMs?: number }` records.
 *
 * @param {Array<string | { line: string, elapsedMs?: number | null }>} lines
 * @param {{ expectStructured?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   envelope: Record<string, any> | null,
 *   resultText: string,
 *   structuredOutput: any,
 *   usage: import("../src/core/types.mjs").NormalizedUsage | undefined,
 *   parseError: string | null,
 *   eventCount: number,
 *   eventTypeCounts: Record<string, number>,
 *   timeToFirstEventMs: number | null,
 *   timeToFirstTokenMs: number | null,
 * }}
 */
export function parseStreamJsonLines(lines, { expectStructured = false } = {}) {
  const safeLines = Array.isArray(lines) ? lines : [];

  let eventCount = 0;
  /** @type {Record<string, number>} */
  const eventTypeCounts = {};
  /** @type {number | null} */
  let timeToFirstEventMs = null;
  /** @type {number | null} */
  let timeToFirstTokenMs = null;
  /** @type {string[]} */
  const textParts = [];
  /** @type {Record<string, any> | null} */
  let finalEnvelope = null;
  /** @type {string | null} */
  let finalResponseText = null;
  /** @type {import("../src/core/types.mjs").NormalizedUsage | undefined} */
  let usage = undefined;

  for (const item of safeLines) {
    const rawLine = typeof item === "string" ? item : item?.line;
    const elapsedMs =
      typeof item === "object" && item !== null && typeof item.elapsedMs === "number"
        ? item.elapsedMs
        : null;

    if (typeof rawLine !== "string" || rawLine.trim().length === 0) {
      continue;
    }

    /** @type {Record<string, any> | null} */
    let obj = null;
    try {
      const candidate = JSON.parse(rawLine);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        obj = candidate;
      }
    } catch {
      continue;
    }

    if (!obj) {
      continue;
    }

    eventCount += 1;
    if (timeToFirstEventMs === null && elapsedMs !== null) {
      timeToFirstEventMs = elapsedMs;
    }

    const eventType =
      typeof obj.type === "string" && obj.type.length > 0
        ? obj.type
        : typeof obj.event === "string" && obj.event.length > 0
          ? obj.event
          : typeof obj.sessionUpdate === "string" && obj.sessionUpdate.length > 0
            ? obj.sessionUpdate
            : typeof obj.response === "string"
              ? "result"
              : "unknown";
    eventTypeCounts[eventType] = (eventTypeCounts[eventType] ?? 0) + 1;

    // Extract streamed text delta chunks.
    let deltaText = "";
    if (
      eventType === "message" ||
      eventType === "delta" ||
      eventType === "text" ||
      eventType === "content" ||
      eventType === "assistant" ||
      eventType === "agent_message_chunk"
    ) {
      if (typeof obj.delta === "string") {
        deltaText = obj.delta;
      } else if (typeof obj.delta?.text === "string") {
        deltaText = obj.delta.text;
      } else if (typeof obj.content?.text === "string") {
        deltaText = obj.content.text;
      } else if (typeof obj.text === "string") {
        deltaText = obj.text;
      } else if (typeof obj.content === "string") {
        deltaText = obj.content;
      } else if (typeof obj.message === "string") {
        deltaText = obj.message;
      }
    }

    if (deltaText.length > 0) {
      textParts.push(deltaText);
      if (timeToFirstTokenMs === null && elapsedMs !== null) {
        timeToFirstTokenMs = elapsedMs;
      }
    }

    // Track final envelope / result event.
    if (
      eventType === "result" ||
      typeof obj.response === "string" ||
      obj.structured_output !== undefined ||
      obj.status === "ERROR" ||
      obj.status === "OK"
    ) {
      finalEnvelope = obj;
      if (typeof obj.response === "string" && obj.response.length > 0) {
        finalResponseText = obj.response;
      }
    }

    const rawUsage = obj.usage ?? obj._meta?.usage ?? obj.meta?.usage ?? null;
    if (rawUsage) {
      const normalized = normalizeUsage(rawUsage, { defaultEstimated: false });
      if (normalized) {
        usage = normalized;
      }
    }
  }

  if (eventCount === 0) {
    const joinedRaw = safeLines
      .map((item) => (typeof item === "string" ? item : item?.line ?? ""))
      .join("\n");
    const fallback = parseAgyJsonEnvelope(joinedRaw, { expectStructured });
    return {
      ok: fallback.ok,
      envelope: fallback.envelope,
      resultText: fallback.resultText,
      structuredOutput: fallback.structuredOutput,
      usage: fallback.usage,
      parseError: fallback.parseError,
      eventCount: fallback.ok ? 1 : 0,
      eventTypeCounts: fallback.ok ? { result: 1 } : {},
      timeToFirstEventMs,
      timeToFirstTokenMs,
    };
  }

  const streamedText = textParts.join("");
  const resultText =
    streamedText.length > 0 ? streamedText : (finalResponseText ?? "");

  if (finalEnvelope?.status === "ERROR") {
    return {
      ok: false,
      envelope: finalEnvelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError:
        typeof finalEnvelope.error === "string"
          ? finalEnvelope.error
          : "stream-json returned ERROR envelope.",
      eventCount,
      eventTypeCounts,
      timeToFirstEventMs,
      timeToFirstTokenMs,
    };
  }

  if (!expectStructured) {
    return {
      ok: resultText.trim().length > 0 || finalEnvelope !== null,
      envelope: finalEnvelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError:
        resultText.trim().length > 0 || finalEnvelope !== null
          ? null
          : "stream-json produced no text or result envelope.",
      eventCount,
      eventTypeCounts,
      timeToFirstEventMs,
      timeToFirstTokenMs,
    };
  }

  if (
    finalEnvelope?.structured_output !== undefined &&
    finalEnvelope.structured_output !== null &&
    typeof finalEnvelope.structured_output === "object"
  ) {
    return {
      ok: true,
      envelope: finalEnvelope,
      resultText,
      structuredOutput: finalEnvelope.structured_output,
      usage,
      parseError: null,
      eventCount,
      eventTypeCounts,
      timeToFirstEventMs,
      timeToFirstTokenMs,
    };
  }

  const cleaned = stripJsonFence(resultText);
  if (!cleaned) {
    return {
      ok: false,
      envelope: finalEnvelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: "Empty response when structured JSON output was expected.",
      eventCount,
      eventTypeCounts,
      timeToFirstEventMs,
      timeToFirstTokenMs,
    };
  }

  try {
    const structuredOutput = JSON.parse(cleaned);
    return {
      ok: true,
      envelope: finalEnvelope,
      resultText,
      structuredOutput,
      usage,
      parseError: null,
      eventCount,
      eventTypeCounts,
      timeToFirstEventMs,
      timeToFirstTokenMs,
    };
  } catch (err) {
    return {
      ok: false,
      envelope: finalEnvelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: `Failed to parse structured JSON output: ${/** @type {any} */ (err)?.message || String(err)}`,
      eventCount,
      eventTypeCounts,
      timeToFirstEventMs,
      timeToFirstTokenMs,
    };
  }
}

/**
 * Evaluates structured output against known Guild validators when `--schema`
 * matches `review-report.schema.json` or `wave-plan.schema.json`.
 * For arbitrary custom schemas, reports `checked: false, valid: null` so
 * `schemaValidRate` is never overstated as full JSON Schema validation.
 *
 * @param {any} structuredOutput
 * @param {string | null} schemaPath
 * @returns {{
 *   schemaApplicable: boolean,
 *   structuredJsonParsed: boolean | null,
 *   schemaChecked: boolean,
 *   schemaValid: boolean | null,
 *   schemaValidator: string | null,
 * }}
 */
function evaluateStructuredConformance(structuredOutput, schemaPath) {
  if (!schemaPath) {
    return {
      schemaApplicable: false,
      structuredJsonParsed: null,
      schemaChecked: false,
      schemaValid: null,
      schemaValidator: null,
    };
  }

  const jsonParsed = structuredOutput !== undefined && structuredOutput !== null;
  const baseName = path.basename(schemaPath).toLowerCase();

  if (baseName === "review-report.schema.json") {
    const valid = jsonParsed ? validateReviewReport(structuredOutput).ok : false;
    return {
      schemaApplicable: true,
      structuredJsonParsed: jsonParsed,
      schemaChecked: true,
      schemaValid: valid,
      schemaValidator: "validateReviewReport",
    };
  }

  if (baseName === "wave-plan.schema.json") {
    const valid = jsonParsed ? validateWavePlan(structuredOutput).ok : false;
    return {
      schemaApplicable: true,
      structuredJsonParsed: jsonParsed,
      schemaChecked: true,
      schemaValid: valid,
      schemaValidator: "validateWavePlan",
    };
  }

  return {
    schemaApplicable: true,
    structuredJsonParsed: jsonParsed,
    schemaChecked: false,
    schemaValid: null,
    schemaValidator: null,
  };
}

/**
 * Computes nearest-rank percentile on a numeric array (`p` in `[0, 1]`).
 * @param {number[]} values
 * @param {number} p
 * @returns {number | null}
 */
function computePercentile(values, p) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) {
    return sorted[0];
  }
  if (p === 0.5) {
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? sorted[mid]
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

/**
 * @param {number[]} values
 * @returns {{ median: number | null, p95: number | null }}
 */
function summarizeLatency(values) {
  return {
    median: computePercentile(values, 0.5),
    p95: computePercentile(values, 0.95),
  };
}

/**
 * Aggregates raw benchmark runs by transport into median/p95 latency and
 * conformance rates.
 *
 * @param {BenchRunRecord[]} results
 */
export function summarizeBenchmarkRuns(results = []) {
  /** @type {Map<string, BenchRunRecord[]>} */
  const groups = new Map();
  for (const r of results) {
    if (!r || typeof r.transport !== "string") {
      continue;
    }
    const list = groups.get(r.transport);
    if (list) {
      list.push(r);
    } else {
      groups.set(r.transport, [r]);
    }
  }

  /** @type {Array<Record<string, any>>} */
  const transports = [];

  for (const [transport, group] of groups.entries()) {
    /** @type {Record<string, number>} */
    const statusCounts = {};
    for (const r of group) {
      const key = r.status || "unknown";
      statusCounts[key] = (statusCounts[key] ?? 0) + 1;
    }

    const activeRuns = group.filter((r) => !r.skipped && r.status !== "unsupported");
    const skipped = activeRuns.length === 0 && group.length > 0;
    const skipReason = skipped
      ? (group.find((r) => typeof r.reason === "string" && r.reason.length > 0)?.reason ??
        "unsupported transport")
      : null;

    /** @param {(r: BenchRunRecord) => number | null | undefined} picker */
    const collectNums = (picker) =>
      activeRuns
        .map(picker)
        .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);

    const durationMs = summarizeLatency(/** @type {number[]} */ (collectNums((r) => r.durationMs)));
    const handshakeMs = summarizeLatency(
      /** @type {number[]} */ (collectNums((r) => r.handshakeMs))
    );
    const timeToFirstEventMs = summarizeLatency(
      /** @type {number[]} */ (collectNums((r) => r.timeToFirstEventMs))
    );
    const timeToFirstTokenMs = summarizeLatency(
      /** @type {number[]} */ (collectNums((r) => r.timeToFirstTokenMs))
    );

    const usageReportedRate =
      activeRuns.length > 0
        ? activeRuns.filter((r) => Boolean(r.usage)).length / activeRuns.length
        : null;

    const schemaApplicableRuns = activeRuns.filter(
      (r) => r.schemaApplicable || r.structuredJsonParsed !== null
    );
    const structuredJsonParsedRate =
      schemaApplicableRuns.length > 0
        ? schemaApplicableRuns.filter((r) => r.structuredJsonParsed === true).length /
          schemaApplicableRuns.length
        : null;

    const schemaCheckedRuns = activeRuns.filter((r) => r.schemaChecked === true);
    const schemaValidRate =
      schemaCheckedRuns.length > 0
        ? schemaCheckedRuns.filter((r) => r.schemaValid === true).length / schemaCheckedRuns.length
        : null;

    const cleanExitRate =
      activeRuns.length > 0
        ? activeRuns.filter((r) => r.cleanExit === true).length / activeRuns.length
        : null;

    transports.push({
      transport,
      runs: group.length,
      activeRuns: activeRuns.length,
      skipped,
      skipReason,
      statusCounts,
      durationMs,
      handshakeMs,
      timeToFirstEventMs,
      timeToFirstTokenMs,
      usageReportedRate,
      structuredJsonParsedRate,
      schemaValidRate,
      cleanExitRate,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    transports,
  };
}

/**
 * @param {number | null | undefined} rate
 * @returns {string}
 */
function formatRate(rate) {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return "n/a";
  }
  return `${Math.round(rate * 100)}%`;
}

/**
 * @param {{ median: number | null, p95: number | null } | null | undefined} metric
 * @returns {string}
 */
function formatLatencyPair(metric) {
  if (!metric || metric.median === null) {
    return "n/a";
  }
  return `${metric.median} / ${metric.p95 ?? metric.median}`;
}

/**
 * Formats a benchmark summary into a GitHub-Flavored Markdown comparison table
 * ready to paste into `docs/evaluations/issue-8-acp-transport.md`.
 * @param {{ transports: Array<Record<string, any>> }} summary
 * @returns {string}
 */
export function formatBenchmarkMarkdown(summary) {
  const rows = Array.isArray(summary?.transports) ? summary.transports : [];
  const header = [
    "| Transport | Runs / Status | Duration med / p95 (ms) | Handshake med (ms) | TTFE / TTFT med (ms) | Usage Reported | Structured JSON Parsed | Schema Validated | Clean Exit |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const t of rows) {
    if (t.skipped) {
      const reason = String(t.skipReason || "unsupported").replace(/\|/g, "\\|");
      header.push(
        `| \`${t.transport}\` | skipped (${reason}) | n/a | n/a | n/a | n/a | n/a | n/a | n/a |`
      );
      continue;
    }

    const statusSummary = Object.entries(t.statusCounts || {})
      .map(([k, v]) => `${k}:${v}`)
      .join(", ");
    const ttfe = t.timeToFirstEventMs?.median ?? "n/a";
    const ttft = t.timeToFirstTokenMs?.median ?? "n/a";
    const handshake = t.handshakeMs?.median ?? "n/a";
    const structuredJsonCell = formatRate(t.structuredJsonParsedRate);
    const schemaValidCell =
      t.schemaValidRate !== null
        ? formatRate(t.schemaValidRate)
        : t.structuredJsonParsedRate !== null
          ? "n/a (JSON syntax only)"
          : "n/a";

    header.push(
      `| \`${t.transport}\` | ${t.runs} (${statusSummary}) | ${formatLatencyPair(t.durationMs)} | ${handshake} | ${ttfe} / ${ttft} | ${formatRate(t.usageReportedRate)} | ${structuredJsonCell} | ${schemaValidCell} | ${formatRate(t.cleanExitRate)} |`
    );
  }

  return header.join("\n");
}

/**
 * Executes a single `agy --print --output-format stream-json` invocation with
 * byte-level NDJSON framing, redacted log files, active PID tracking, and hard tree-kill.
 *
 * @param {{
 *   binaryPath: string,
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 *   secretValues: string[],
 *   promptFile: string,
 *   permissionMode: "read_only" | "workspace_write",
 *   schema: string | null,
 *   model: string | null,
 *   effort: string | null,
 *   timeoutMs: number,
 *   logDir: string | null,
 *   logPrefix: string,
 *   activePids: Set<number>,
 * }} params
 */
async function runPrintStreamJsonInvocation({
  binaryPath,
  cwd,
  env,
  secretValues,
  promptFile,
  permissionMode,
  schema,
  model,
  effort,
  timeoutMs,
  logDir,
  logPrefix,
  activePids,
}) {
  if (process.platform === "win32" && isWindowsBatchShim(binaryPath)) {
    throw new Error(
      `Refusing to execute Windows batch shim "${binaryPath}" with shell: false; invoke the underlying executable directly.`
    );
  }

  const printTimeoutSec = Math.max(10, Math.floor(timeoutMs / 1000) - 10);
  const args = [
    "--add-dir",
    path.dirname(promptFile),
    `--print=Follow every instruction in the file: ${promptFile}`,
    "--output-format",
    "stream-json",
    "--print-timeout",
    `${printTimeoutSec}s`,
  ];

  if (permissionMode === "read_only") {
    args.push("--mode", "plan", "--sandbox");
  } else {
    args.push("--mode", "accept-edits", "--sandbox", "--disable-slash-commands");
  }

  if (schema) {
    args.push("--json-schema", schema);
  }
  if (model) {
    args.push("--model", model);
  }
  if (effort) {
    args.push("--effort", effort);
  }

  const startMs = Date.now();
  const stdoutLog = logDir
    ? (() => {
        fs.mkdirSync(logDir, { recursive: true });
        return fs.createWriteStream(path.join(logDir, `${logPrefix}.stdout.log`), {
          flags: "w",
          encoding: "utf8",
        });
      })()
    : null;
  const stderrLog = logDir
    ? (() => {
        fs.mkdirSync(logDir, { recursive: true });
        return fs.createWriteStream(path.join(logDir, `${logPrefix}.stderr.log`), {
          flags: "w",
          encoding: "utf8",
        });
      })()
    : null;

  const stdoutLogTransform = stdoutLog
    ? createRedactingLineTransform(secretValues, (line) => {
        stdoutLog.write(`${line}\n`);
      })
    : null;
  const stderrLogTransform = stderrLog
    ? createRedactingLineTransform(secretValues, (line) => {
        stderrLog.write(`${line}\n`);
      })
    : null;

  let child;
  try {
    child = spawn(binaryPath, args, {
      cwd,
      env: /** @type {NodeJS.ProcessEnv} */ (env),
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    await Promise.all([closeWriteStream(stdoutLog), closeWriteStream(stderrLog)]);
    return {
      status: "crash",
      skipped: false,
      reason: null,
      exitCode: null,
      durationMs: Date.now() - startMs,
      handshakeMs: null,
      timeToFirstEventMs: null,
      timeToFirstTokenMs: null,
      eventCount: 0,
      usage: null,
      structuredOutput: undefined,
      cleanExit: false,
      error: redact(/** @type {any} */ (err)?.message || String(err), secretValues),
    };
  }

  const childPid = typeof child.pid === "number" ? child.pid : null;
  if (childPid !== null) {
    activePids.add(childPid);
  }

  /** @type {Array<{ line: string, elapsedMs: number }>} */
  const parsedLines = [];
  /** @type {Buffer} */
  let pendingStdout = Buffer.alloc(0);
  /** @type {Buffer[]} */
  const stderrChunks = [];
  let stderrBytes = 0;
  let timedOut = false;
  let frameExceeded = false;
  /** @type {Error | null} */
  let spawnErr = null;

  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      if (childPid !== null) {
        killProcessTree(childPid).catch(() => {});
      }
    }, timeoutMs);
  }

  child.stdout?.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stdoutLogTransform?.push(buf);
    if (frameExceeded) {
      return;
    }
    pendingStdout = pendingStdout.length === 0 ? buf : Buffer.concat([pendingStdout, buf]);
    const now = Date.now() - startMs;
    let nlIdx = pendingStdout.indexOf(0x0a);
    while (nlIdx !== -1) {
      if (nlIdx > MAX_ACP_LINE_BYTES) {
        frameExceeded = true;
        pendingStdout = Buffer.alloc(0);
        if (childPid !== null) {
          killProcessTree(childPid).catch(() => {});
        }
        return;
      }
      const slice = pendingStdout.subarray(0, nlIdx);
      pendingStdout = pendingStdout.subarray(nlIdx + 1);
      const trimmed =
        slice.length > 0 && slice[slice.length - 1] === 0x0d
          ? slice.subarray(0, slice.length - 1)
          : slice;
      parsedLines.push({ line: trimmed.toString("utf8"), elapsedMs: now });
      nlIdx = pendingStdout.indexOf(0x0a);
    }
    if (pendingStdout.length > MAX_ACP_LINE_BYTES) {
      frameExceeded = true;
      pendingStdout = Buffer.alloc(0);
      if (childPid !== null) {
        killProcessTree(childPid).catch(() => {});
      }
    }
  });

  child.stdout?.on("end", () => {
    if (!frameExceeded && pendingStdout.length > 0) {
      const trimmed =
        pendingStdout[pendingStdout.length - 1] === 0x0d
          ? pendingStdout.subarray(0, pendingStdout.length - 1)
          : pendingStdout;
      pendingStdout = Buffer.alloc(0);
      parsedLines.push({ line: trimmed.toString("utf8"), elapsedMs: Date.now() - startMs });
    }
  });

  child.stderr?.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderrLogTransform?.push(buf);
    if (stderrBytes < MAX_ACP_LINE_BYTES && buf.length > 0) {
      const remaining = MAX_ACP_LINE_BYTES - stderrBytes;
      if (buf.length <= remaining) {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      } else {
        stderrChunks.push(buf.subarray(0, remaining));
        stderrBytes = MAX_ACP_LINE_BYTES;
      }
    }
  });

  /** @type {number | null} */
  const exitCode = await new Promise((resolve) => {
    child.on("error", (err) => {
      spawnErr = err;
      resolve(null);
    });
    child.on("close", (code) => {
      resolve(typeof code === "number" ? code : null);
    });
  });

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (childPid !== null) {
    activePids.delete(childPid);
  }
  stdoutLogTransform?.flush();
  stderrLogTransform?.flush();
  await Promise.all([closeWriteStream(stdoutLog), closeWriteStream(stderrLog)]);

  const durationMs = Date.now() - startMs;
  const stderrText = Buffer.concat(stderrChunks).toString("utf8");
  const rawStdoutText = parsedLines.map((p) => p.line).join("\n");

  if (spawnErr) {
    return {
      status: "crash",
      skipped: false,
      reason: null,
      exitCode: null,
      durationMs,
      handshakeMs: null,
      timeToFirstEventMs: null,
      timeToFirstTokenMs: null,
      eventCount: 0,
      usage: null,
      structuredOutput: undefined,
      cleanExit: false,
      error: redact(spawnErr.message, secretValues),
    };
  }

  if (exitCode !== 0 && !timedOut && isUnsupportedTransportError(stderrText, rawStdoutText)) {
    const reason = redact((stderrText || rawStdoutText).trim().split(/\r?\n/)[0] || "stream-json unsupported", secretValues);
    return {
      status: "unsupported",
      skipped: true,
      reason,
      exitCode,
      durationMs,
      handshakeMs: null,
      timeToFirstEventMs: null,
      timeToFirstTokenMs: null,
      eventCount: 0,
      usage: null,
      structuredOutput: undefined,
      cleanExit: false,
      error: null,
    };
  }

  const parsed = parseStreamJsonLines(parsedLines, { expectStructured: Boolean(schema) });

  if (frameExceeded) {
    return {
      status: "crash",
      skipped: false,
      reason: null,
      exitCode,
      durationMs,
      handshakeMs: null,
      timeToFirstEventMs: parsed.timeToFirstEventMs,
      timeToFirstTokenMs: parsed.timeToFirstTokenMs,
      eventCount: parsed.eventCount,
      usage: parsed.usage ?? null,
      structuredOutput: undefined,
      cleanExit: false,
      error: `stream-json line exceeded MAX_ACP_LINE_BYTES (${MAX_ACP_LINE_BYTES} bytes)`,
    };
  }

  if (timedOut || exitCode !== 0 || parsed.envelope?.status === "ERROR") {
    /** @type {Record<string, any>} */
    const classifyInput = {
      exitCode,
      timedOut,
      stderrText,
      envelope: parsed.envelope,
    };
    return {
      status: classifyAgyFailure(classifyInput),
      skipped: false,
      reason: null,
      exitCode,
      durationMs,
      handshakeMs: null,
      timeToFirstEventMs: parsed.timeToFirstEventMs,
      timeToFirstTokenMs: parsed.timeToFirstTokenMs,
      eventCount: parsed.eventCount,
      usage: parsed.usage ?? null,
      structuredOutput: parsed.structuredOutput,
      cleanExit: false,
      error: redact(parsed.parseError || stderrText.trim() || `exit=${exitCode}`, secretValues),
    };
  }

  return {
    status: parsed.ok ? "ok" : "crash",
    skipped: false,
    reason: null,
    exitCode,
    durationMs,
    handshakeMs: null,
    timeToFirstEventMs: parsed.timeToFirstEventMs,
    timeToFirstTokenMs: parsed.timeToFirstTokenMs,
    eventCount: parsed.eventCount,
    usage: parsed.usage ?? null,
    structuredOutput: parsed.structuredOutput,
    cleanExit: exitCode === 0,
    error: parsed.ok ? null : redact(parsed.parseError || "stream-json parse failure", secretValues),
  };
}

/**
 * Loads optional `<guildRoot>/guild.local.json` via `validateLocalConfig`.
 * @param {string} guildRoot
 * @returns {Record<string, any>}
 */
function loadOptionalLocalConfig(guildRoot) {
  const localPath = path.join(guildRoot, "guild.local.json");
  if (!fs.existsSync(localPath)) {
    /** @type {any} */
    const emptyRes = validateLocalConfig({}, { fromFile: false });
    return emptyRes.ok ? emptyRes.value : { adapters: {}, secretEnvVars: [] };
  }
  const raw = JSON.parse(fs.readFileSync(localPath, "utf8"));
  /** @type {any} */
  const validated = validateLocalConfig(raw, { fromFile: true });
  if (!validated.ok) {
    const details = validated.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new Error(`Invalid guild.local.json at ${localPath}: ${details}`);
  }
  return validated.value;
}

/**
 * Executes the configured ACP vs. print-json / print-stream-json benchmark matrix.
 * Supports injectable `runners` for deterministic offline unit tests and `--dry-run`
 * for zero-token configuration verification.
 *
 * @param {{
 *   cwd?: string,
 *   guildRoot?: string,
 *   modes?: BenchTransportMode[],
 *   runs?: number,
 *   timeoutSec?: number,
 *   model?: string | null,
 *   effort?: string | null,
 *   permissionMode?: "read_only" | "workspace_write",
 *   schema?: string | null,
 *   binary?: string | null,
 *   out?: string | null,
 *   dryRun?: boolean,
 *   promptText?: string | null,
 *   logDir?: string | null,
 *   baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   activePids?: Set<number>,
 *   runners?: Partial<Record<BenchTransportMode, (ctx: Record<string, any>) => Promise<Record<string, any>>>> | null,
 * }} [options]
 */
export async function runBenchmark(options = {}) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const guildRoot = path.resolve(options.guildRoot ?? DEFAULT_GUILD_ROOT);
  const modes = options.modes ?? ["print-json", "print-stream-json", "acp"];
  const runs = options.runs ?? 1;
  const timeoutSec = options.timeoutSec ?? 120;
  const timeoutMs = timeoutSec * 1000;
  const model = options.model ?? null;
  const effort = options.effort ?? null;
  const permissionMode = options.permissionMode ?? "read_only";
  const schema = options.schema ? path.resolve(options.schema) : null;
  const binaryOverride = options.binary ?? null;
  const outPath = options.out ? path.resolve(options.out) : null;
  const dryRun = Boolean(options.dryRun);
  const baseEnv = options.baseEnv ?? process.env;
  const activePids = options.activePids ?? new Set();
  const runners = options.runners ?? null;

  if (binaryOverride && process.platform === "win32" && isWindowsBatchShim(binaryOverride)) {
    throw new Error(
      `Refusing to execute Windows batch shim "${binaryOverride}" with shell: false; pass the underlying .exe binary.`
    );
  }

  const loadedLocal = loadOptionalLocalConfig(guildRoot);
  /** @type {Record<string, any>} */
  const effectiveLocalConfig = {
    ...loadedLocal,
    adapters: {
      ...(loadedLocal.adapters ?? {}),
      agy: {
        ...(loadedLocal.adapters?.agy ?? {}),
        ...(binaryOverride ? { binaryPath: binaryOverride } : {}),
      },
    },
  };

  const agyAdapter = createAgyAdapter(effectiveLocalConfig);
  const runtimeDirs = ensureRuntimeDirs(guildRoot);

  /** @type {Record<string, any>} */
  const requiredEnvVars = agyAdapter.requiredEnvVars();
  /** @type {Record<string, any>} */
  const buildEnvInput = {
    baseEnv,
    requiredEnvVars,
    runtimeDirs,
    secretEnvNames: Array.isArray(effectiveLocalConfig.secretEnvVars)
      ? effectiveLocalConfig.secretEnvVars
      : [],
  };
  const { env, secretValues } = buildAgentEnv(/** @type {any} */ (buildEnvInput));

  /** @type {string | null} */
  let resolvedBinaryPath =
    binaryOverride ||
    (typeof effectiveLocalConfig.adapters?.agy?.binaryPath === "string" &&
    effectiveLocalConfig.adapters.agy.binaryPath.trim().length > 0
      ? effectiveLocalConfig.adapters.agy.binaryPath.trim()
      : null);

  /** @type {string | null} */
  let probeDetails = null;
  if (!resolvedBinaryPath && !runners) {
    /** @type {Record<string, any>} */
    const probeExecOpts = {
      cwd,
      env,
      secretValues,
      logDir: null,
      logPrefix: "bench-probe",
      activePids,
    };
    const probeExec = createAdapterExec(/** @type {any} */ (probeExecOpts));
    const probeRes = await agyAdapter.probe(probeExec);
    if (probeRes.ok && probeRes.binaryPath) {
      resolvedBinaryPath = probeRes.binaryPath;
      probeDetails = redact(probeRes.details || "", secretValues);
    } else {
      probeDetails = redact(probeRes.details || "agy binary not found", secretValues);
    }
  }

  if (dryRun) {
    const plan = {
      cwd,
      modes: [...modes],
      runs,
      timeoutSec,
      permissionMode,
      model,
      effort,
      schema,
      binaryPath: resolvedBinaryPath,
      probeDetails,
      isolatedEnvVars: Object.keys(env).sort(),
    };
    const markdown = [
      "### ACP Benchmark Dry-Run Plan",
      "",
      `- **Workspace (\`cwd\`):** \`${plan.cwd}\``,
      `- **Transports:** ${plan.modes.map((m) => `\`${m}\``).join(", ")}`,
      `- **Runs per transport:** ${plan.runs}`,
      `- **Timeout:** ${plan.timeoutSec}s`,
      `- **Permission mode:** \`${plan.permissionMode}\``,
      `- **Model / Effort:** \`${plan.model ?? "(default)"}\` / \`${plan.effort ?? "(default)"}\``,
      `- **Schema:** \`${plan.schema ?? "(none)"}\``,
      `- **Resolved binary:** \`${plan.binaryPath ?? "(unresolved)"}\``,
      ...(plan.probeDetails ? [`- **Probe details:** ${plan.probeDetails}`] : []),
      `- **Isolated env var names (${plan.isolatedEnvVars.length}):** ${plan.isolatedEnvVars.map((k) => `\`${k}\``).join(", ")}`,
    ].join("\n");

    return {
      dryRun: true,
      plan,
      summary: null,
      runs: [],
      markdown,
    };
  }

  if (!resolvedBinaryPath && !runners) {
    throw new Error(
      `Could not resolve agy binary (${probeDetails || "not found"}). Pass --binary <path> or configure guild.local.json.`
    );
  }

  const promptText =
    typeof options.promptText === "string" && options.promptText.length > 0
      ? options.promptText
      : schema
        ? DEFAULT_STRUCTURED_PROMPT
        : DEFAULT_READ_ONLY_PROMPT;

  const benchRunId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const benchRuntimeDir = path.join(guildRoot, ".runtime", "acp-bench");
  fs.mkdirSync(benchRuntimeDir, { recursive: true });
  const promptFile = path.join(benchRuntimeDir, `prompt-${benchRunId}.md`);
  fs.writeFileSync(promptFile, promptText, "utf8");

  const effectiveLogDir =
    options.logDir !== undefined ? options.logDir : path.join(benchRuntimeDir, `logs-${benchRunId}`);

  /** @type {BenchRunRecord[]} */
  const allRuns = [];

  try {
    for (const transport of modes) {
      for (let runIdx = 1; runIdx <= runs; runIdx += 1) {
        const logPrefix = `${transport}-run-${runIdx}`;
        /** @type {Record<string, any>} */
        let rawRes;

        if (runners && typeof runners[transport] === "function") {
          rawRes = await runners[transport]({
            transport,
            runIndex: runIdx,
            cwd,
            env,
            secretValues,
            promptFile,
            promptText,
            permissionMode,
            schema,
            model,
            effort,
            timeoutMs,
            binaryPath: resolvedBinaryPath,
            logDir: effectiveLogDir,
            logPrefix,
            activePids,
          });
        } else if (transport === "print-json") {
          let lastStderr = "";
          let lastStdout = "";
          /** @type {Record<string, any>} */
          const execOpts = {
            cwd,
            env,
            secretValues,
            logDir: effectiveLogDir,
            logPrefix,
            activePids,
          };
          const baseExec = createAdapterExec(/** @type {any} */ (execOpts));
          /** @param {Record<string, any>} req */
          const capturingExec = async (req) => {
            const res = await baseExec(/** @type {any} */ (req));
            lastStderr = res.stderrText || "";
            lastStdout = res.stdoutText || "";
            return res;
          };

          /** @type {Record<string, any>} */
          const runLocalConfig = {
            ...effectiveLocalConfig,
            adapters: {
              ...(effectiveLocalConfig.adapters ?? {}),
              agy: {
                ...(effectiveLocalConfig.adapters?.agy ?? {}),
                binaryPath: resolvedBinaryPath,
              },
            },
          };
          const adapterForRun = createAgyAdapter(runLocalConfig);
          /** @type {Record<string, any>} */
          const res = await adapterForRun.run({
            role: `bench-${logPrefix}`,
            promptFile,
            permissionMode,
            outputSchemaPath: schema ?? undefined,
            model: model ?? undefined,
            effort: effort ?? undefined,
            timeoutMs,
            exec: capturingExec,
          });
          if (res.status !== "ok" && isUnsupportedTransportError(lastStderr, lastStdout)) {
            rawRes = {
              status: "unsupported",
              skipped: true,
              reason: redact(
                (lastStderr || lastStdout).trim().split(/\r?\n/)[0] || "print-json unsupported",
                secretValues
              ),
              durationMs: res.durationMs ?? null,
              handshakeMs: null,
              timeToFirstEventMs: null,
              timeToFirstTokenMs: null,
              eventCount: 0,
              usage: res.usage ?? null,
              structuredOutput: undefined,
              cleanExit: false,
            };
          } else {
            rawRes = {
              status: res.status,
              skipped: false,
              reason: null,
              durationMs: res.durationMs ?? null,
              handshakeMs: null,
              timeToFirstEventMs: null,
              timeToFirstTokenMs: null,
              eventCount: res.status === "ok" ? 1 : 0,
              usage: res.usage ?? null,
              structuredOutput: res.structuredOutput,
              cleanExit: res.exitCode === 0,
              error: res.error ? redact(res.error, secretValues) : null,
            };
          }
        } else if (transport === "print-stream-json") {
          rawRes = await runPrintStreamJsonInvocation({
            binaryPath: /** @type {string} */ (resolvedBinaryPath),
            cwd,
            env,
            secretValues,
            promptFile,
            permissionMode,
            schema,
            model,
            effort,
            timeoutMs,
            logDir: effectiveLogDir,
            logPrefix,
            activePids,
          });
        } else {
          // transport === "acp"
          const acpRes = await runAcpInvocation({
            binaryPath: /** @type {string} */ (resolvedBinaryPath),
            args: ["acp"],
            cwd,
            env,
            secretValues,
            promptText,
            permissionMode,
            model,
            effort,
            outputSchemaPath: schema,
            timeoutMs,
            logDir: effectiveLogDir,
            logPrefix,
            activePids,
          });
          const acpStderrLogPath = effectiveLogDir
            ? path.join(effectiveLogDir, `${logPrefix}.stderr.log`)
            : null;
          const acpStderrSample =
            acpStderrLogPath && fs.existsSync(acpStderrLogPath)
              ? fs.readFileSync(acpStderrLogPath, "utf8")
              : "";
          if (
            acpRes.status !== "ok" &&
            isUnsupportedTransportError(acpStderrSample, acpRes.error || "")
          ) {
            rawRes = {
              status: "unsupported",
              skipped: true,
              reason: redact(
                (acpStderrSample || acpRes.error || "agy acp unsupported").trim().split(/\r?\n/)[0],
                secretValues
              ),
              durationMs: acpRes.durationMs,
              handshakeMs: acpRes.metrics.handshakeMs,
              timeToFirstEventMs: acpRes.metrics.timeToFirstEventMs,
              timeToFirstTokenMs: acpRes.metrics.timeToFirstTokenMs,
              eventCount: acpRes.metrics.eventCount,
              usage: acpRes.usage ?? null,
              structuredOutput: undefined,
              cleanExit: false,
              error: null,
            };
          } else {
            rawRes = {
              status: acpRes.status,
              skipped: false,
              reason: null,
              durationMs: acpRes.durationMs,
              handshakeMs: acpRes.metrics.handshakeMs,
              timeToFirstEventMs: acpRes.metrics.timeToFirstEventMs,
              timeToFirstTokenMs: acpRes.metrics.timeToFirstTokenMs,
              eventCount: acpRes.metrics.eventCount,
              usage: acpRes.usage ?? null,
              structuredOutput: acpRes.structuredOutput,
              cleanExit: acpRes.metrics.cleanExit,
              error: acpRes.error ? redact(acpRes.error, secretValues) : null,
            };
          }
        }

        const skipped = Boolean(rawRes.skipped || rawRes.status === "unsupported");
        const conformance = skipped
          ? {
              schemaApplicable: Boolean(schema),
              structuredJsonParsed: null,
              schemaChecked: false,
              schemaValid: null,
              schemaValidator: null,
            }
          : evaluateStructuredConformance(rawRes.structuredOutput, schema);

        allRuns.push({
          transport,
          runIndex: runIdx,
          status: skipped ? "unsupported" : String(rawRes.status || "crash"),
          skipped,
          reason: skipped ? redact(String(rawRes.reason || "unsupported"), secretValues) : null,
          durationMs: typeof rawRes.durationMs === "number" ? rawRes.durationMs : null,
          handshakeMs: typeof rawRes.handshakeMs === "number" ? rawRes.handshakeMs : null,
          timeToFirstEventMs:
            typeof rawRes.timeToFirstEventMs === "number" ? rawRes.timeToFirstEventMs : null,
          timeToFirstTokenMs:
            typeof rawRes.timeToFirstTokenMs === "number" ? rawRes.timeToFirstTokenMs : null,
          eventCount: typeof rawRes.eventCount === "number" ? rawRes.eventCount : 0,
          usage: rawRes.usage ?? null,
          structuredJsonParsed: conformance.structuredJsonParsed,
          schemaApplicable: conformance.schemaApplicable,
          schemaChecked: conformance.schemaChecked,
          schemaValid: conformance.schemaValid,
          schemaValidator: conformance.schemaValidator,
          cleanExit: Boolean(rawRes.cleanExit),
          error: rawRes.error ? redact(String(rawRes.error), secretValues) : null,
        });

        // If a transport is unsupported on run 1, skip remaining runs for that transport.
        if (skipped) {
          break;
        }
      }
    }
  } finally {
    try {
      fs.rmSync(promptFile, { force: true });
    } catch {
      // Best-effort temp prompt cleanup.
    }
  }

  const summary = summarizeBenchmarkRuns(allRuns);
  const markdown = formatBenchmarkMarkdown(summary);

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const serialized = JSON.stringify(
      {
        generatedAt: summary.generatedAt,
        config: {
          cwd,
          modes,
          runs,
          timeoutSec,
          permissionMode,
          model,
          effort,
          schema,
          binaryPath: resolvedBinaryPath,
        },
        summary,
        runs: allRuns,
        markdown,
      },
      null,
      2
    );
    fs.writeFileSync(outPath, `${redact(serialized, secretValues)}\n`, "utf8");
  }

  return {
    dryRun: false,
    plan: null,
    summary,
    runs: allRuns,
    markdown,
  };
}

function printUsage() {
  const usage = [
    "Usage: node tools/bench-acp.mjs [options]",
    "",
    "Options:",
    "  --cwd <dir>                             Workspace directory (default: process.cwd())",
    "  --modes <print-json,print-stream-json,acp> Transports to benchmark",
    "  --runs <N>                              Runs per transport (1..50, default: 1)",
    "  --timeout-sec <S>                       Per-run timeout in seconds (default: 120)",
    "  --model <name>                          Optional model override",
    "  --effort <level>                        Optional effort override",
    "  --permission-mode <read_only|workspace_write> Permission mode (default: read_only)",
    "  --schema <path>                         Optional JSON schema file path",
    "  --binary <path>                         Optional explicit agy binary path",
    "  --out <json-path>                       Optional output path for JSON benchmark report",
    "  --dry-run                               Validate config & binary without running LLM turns",
    "  -h, --help                              Show this help text",
  ].join("\n");
  process.stdout.write(`${usage}\n`);
}

function isExecutedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

async function main() {
  const cliOpts = parseBenchArgs(process.argv.slice(2));
  if (cliOpts.help) {
    printUsage();
    return;
  }

  /** @type {Set<number>} */
  const activePids = new Set();
  let shuttingDown = false;

  /** @param {string} sig */
  const handleSignal = (sig) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const pids = [...activePids];
    Promise.allSettled(pids.map((pid) => killProcessTree(pid))).finally(() => {
      process.stderr.write(`Benchmark interrupted by ${sig}; cleaned up ${pids.length} active process(es).\n`);
      process.exit(130);
    });
  };

  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));

  const result = await runBenchmark({
    cwd: cliOpts.cwd,
    modes: cliOpts.modes,
    runs: cliOpts.runs,
    timeoutSec: cliOpts.timeoutSec,
    model: cliOpts.model,
    effort: cliOpts.effort,
    permissionMode: cliOpts.permissionMode,
    schema: cliOpts.schema,
    binary: cliOpts.binary,
    out: cliOpts.out,
    dryRun: cliOpts.dryRun,
    activePids,
  });

  process.stdout.write(`${result.markdown}\n\n`);
  process.stdout.write(
    `${JSON.stringify(result.dryRun ? { dryRun: true, plan: result.plan } : result.summary, null, 2)}\n`
  );
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    process.stderr.write(`bench-acp error: ${/** @type {any} */ (err)?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
