// @ts-check
/**
 * Zero-dependency, ephemeral-process ACP (Agent Client Protocol) JSON-RPC 2.0
 * stdio client spike built on The Guild's control-plane invariants:
 * - 1 fresh OS process = 1 ACP session = 1 turn (no long-lived shared daemons)
 * - Byte-level UTF-8-safe NDJSON framing with 4 MB frame limit
 * - Control-plane redaction across stdin, stdout, stderr, callbacks, and metrics,
 *   including stateful cross-frame 32 KB PEM private-key buffering (fail-closed)
 * - Deterministic fail-closed workspace-contained `session/request_permission` policy
 * - Cooperative `session/cancel` (when sessionId exists) + hard `killProcessTree`
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { classifyAgyFailure } from "../src/adapters/agy.mjs";
import { killProcessTree } from "../src/core/process.mjs";
import { createRedactingLineTransform, redact } from "../src/core/redactor.mjs";
import { normalizeUsage } from "../src/core/usage.mjs";

export const DEFAULT_ACP_PROTOCOL_VERSION = 1;
export const MAX_ACP_LINE_BYTES = 4 * 1024 * 1024;
export const PEM_BUFFER_CAP_BYTES = 32768;

const MAX_PROTOCOL_WARNINGS = 50;

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const READ_ONLY_ALLOWED_KINDS = new Set(["read", "search", "fetch"]);
const WORKSPACE_WRITE_READ_KINDS = new Set(["read", "search"]);
const WORKSPACE_WRITE_MUTATING_KINDS = new Set(["edit", "write", "move", "delete"]);

/**
 * Protocol envelope keys whose values should not be stripped by cross-frame PEM
 * state while still passing through final `redact(serialized, secretValues)`.
 */
const ACP_STRUCTURAL_KEYS = new Set([
  "jsonrpc",
  "method",
  "sessionId",
  "sessionUpdate",
  "type",
  "kind",
  "toolCallId",
  "status",
  "optionId",
  "stopReason",
  "protocolVersion",
]);

/**
 * @typedef {{
 *   outcome: "selected",
 *   optionId: string,
 * } | {
 *   outcome: "cancelled",
 * }} AcpPermissionOutcome
 */

/**
 * @typedef {{
 *   allowed: boolean,
 *   reason: string,
 *   toolKind: string,
 *   paths: string[],
 * }} AcpPermissionDecision
 */

/**
 * @typedef {{
 *   toolKind: string,
 *   allowed: boolean,
 *   reason: string,
 *   outcome: string,
 *   optionId: string | null,
 *   paths: string[],
 * }} AcpPermissionAuditEntry
 */

/**
 * @typedef {{
 *   pid: number | null,
 *   sessionId: string | null,
 *   handshakeMs: number | null,
 *   timeToFirstEventMs: number | null,
 *   timeToFirstTokenMs: number | null,
 *   eventCount: number,
 *   eventTypeCounts: Record<string, number>,
 *   stopReason: string | null,
 *   appliedMode: string | null,
 *   appliedConfigOptions: Record<string, string>,
 *   advertisedModes: string[],
 *   advertisedConfigOptions: string[],
 *   permissionRequests: AcpPermissionAuditEntry[],
 *   protocolWarnings: string[],
 *   cleanExit: boolean,
 * }} AcpInvocationMetrics
 */

/**
 * @typedef {{
 *   status: "ok" | "timeout" | "rate_limited" | "quota_exhausted" | "auth_error" | "aborted" | "crash",
 *   exitCode: number | null,
 *   durationMs: number,
 *   resultText: string,
 *   structuredOutput?: any,
 *   usage?: import("../src/core/types.mjs").NormalizedUsage,
 *   error?: string,
 *   metrics: AcpInvocationMetrics,
 * }} AcpInvocationResult
 */

/**
 * Strips an outer Markdown ```json ... ``` code fence if present.
 * Matches `src/adapters/agy.mjs` line 90.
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
 * Symlink-aware path canonicalization mirroring `src/config/manifest.mjs`.
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalizeForContainment(targetPath) {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  /** @type {string[]} */
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    suffix.unshift(path.basename(current));
    current = parent;
  }
  let realBase = current;
  try {
    realBase = fs.realpathSync(current);
  } catch {
    realBase = current;
  }
  const joined = suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
  const posix = joined.replace(/\\/g, "/");
  const trimmed = posix.length > 3 ? posix.replace(/\/+$/, "") : posix;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isWindowsBatchShim(filePath) {
  return /\.(cmd|bat)$/i.test(filePath);
}

/**
 * @param {Record<string, string | undefined> | NodeJS.ProcessEnv | undefined} env
 * @param {string} name
 * @returns {string | undefined}
 */
function lookupEnv(env, name) {
  if (!env || typeof env !== "object") {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(env, name)) {
    return env[name];
  }
  if (process.platform === "win32") {
    const upper = name.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === upper) {
        return env[key];
      }
    }
  }
  return undefined;
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Rejects Windows `.cmd`/`.bat` shims matching `src/core/process.mjs` (`shell: false`).
 * @param {string} command
 * @param {Record<string, string | undefined> | NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveBinaryCommand(command, env) {
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new Error("runAcpInvocation requires a non-empty binaryPath string.");
  }
  if (process.platform !== "win32") {
    return command;
  }
  if (isWindowsBatchShim(command)) {
    throw new Error(
      `Refusing to execute Windows batch shim "${command}" with shell: false; invoke the underlying executable directly.`
    );
  }

  const pathextRaw = lookupEnv(env, "PATHEXT") ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  const exts = pathextRaw
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);

  const hasSeparator = command.includes("/") || command.includes("\\");
  if (hasSeparator) {
    if (path.extname(command)) {
      return command;
    }
    for (const ext of exts) {
      const candidate = `${command}${ext}`;
      if (isExistingFile(candidate)) {
        if (isWindowsBatchShim(candidate)) {
          throw new Error(
            `Refusing to execute Windows batch shim "${candidate}" with shell: false; invoke the underlying executable directly.`
          );
        }
        return candidate;
      }
    }
    return command;
  }

  const pathVar = lookupEnv(env, "PATH") ?? process.env.PATH ?? "";
  if (!pathVar) {
    return command;
  }

  const hasExplicitExt = Boolean(path.extname(command));
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    if (hasExplicitExt) {
      const candidate = path.join(dir, command);
      if (isExistingFile(candidate)) {
        if (isWindowsBatchShim(candidate)) {
          throw new Error(
            `Refusing to execute Windows batch shim "${candidate}" with shell: false; invoke the underlying executable directly.`
          );
        }
        return candidate;
      }
      continue;
    }
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (isExistingFile(candidate)) {
        if (isWindowsBatchShim(candidate)) {
          throw new Error(
            `Refusing to execute Windows batch shim "${candidate}" with shell: false; invoke the underlying executable directly.`
          );
        }
        return candidate;
      }
    }
  }
  return command;
}

/**
 * @param {string | null} filePath
 * @returns {fs.WriteStream | null}
 */
function openLogStream(filePath) {
  if (!filePath) {
    return null;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return fs.createWriteStream(filePath, { flags: "w", encoding: "utf8" });
}

/**
 * Mirrors `closeWriteStream` in `src/core/process.mjs`.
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
 * @param {string} segment
 * @returns {string}
 */
function sanitizeLogSegment(segment) {
  return String(segment).replace(/[^A-Za-z0-9._-]+/g, "-");
}

/**
 * Returns true if `text` opens a PEM private key header that is not closed
 * within the same string.
 * @param {string} text
 * @returns {boolean}
 */
function hasUnclosedPemBegin(text) {
  if (!text || !PEM_BEGIN_RE.test(text)) {
    return false;
  }
  const withoutComplete = text.replace(PEM_BLOCK_RE, "[REDACTED]");
  return PEM_BEGIN_RE.test(withoutComplete);
}

/**
 *Stateful PEM-block scrubber for incremental text channels (`agent_message_chunk`,
 * `agent_thought_chunk`, `tool_call` text). Caps buffered PEM content at
 * `PEM_BUFFER_CAP_BYTES` and fails closed on cap or EOF flush so zero raw PEM
 * private-key bytes are ever emitted.
 * @param {string[]} secretValues
 */
function createTextStreamPemRedactor(secretValues) {
  let inPem = false;
  let pemBytes = 0;

  /**
   * @param {string} chunk
   * @returns {string}
   */
  function push(chunk) {
    if (typeof chunk !== "string" || chunk.length === 0) {
      return "";
    }
    let out = "";
    let rest = chunk;

    while (rest.length > 0) {
      if (inPem) {
        const endMatch = PEM_END_RE.exec(rest);
        if (!endMatch) {
          pemBytes += Buffer.byteLength(rest, "utf8");
          if (pemBytes >= PEM_BUFFER_CAP_BYTES) {
            // Fail closed on cap: the [REDACTED] placeholder was emitted at BEGIN.
            inPem = false;
            pemBytes = 0;
          }
          rest = "";
          break;
        }
        inPem = false;
        pemBytes = 0;
        rest = rest.slice(endMatch.index + endMatch[0].length);
      } else {
        const beginMatch = PEM_BEGIN_RE.exec(rest);
        if (!beginMatch) {
          out += rest;
          rest = "";
          break;
        }
        out += rest.slice(0, beginMatch.index);
        out += "[REDACTED]";
        inPem = true;
        pemBytes = Buffer.byteLength(beginMatch[0], "utf8");
        rest = rest.slice(beginMatch.index + beginMatch[0].length);
      }
    }

    return out.length > 0 ? redact(out, secretValues) : "";
  }

  /**
   * Flushes any open PEM block state on stream EOF. Because `[REDACTED]` is
   * already emitted when `PEM_BEGIN_RE` is encountered, failing closed only
   * needs to drop the buffered state.
   * @returns {string}
   */
  function flush() {
    inPem = false;
    pemBytes = 0;
    return "";
  }

  return { push, flush };
}

/**
 * Recursively extracts payload strings from a parsed JSON-RPC frame (excluding
 * structural protocol keys) to detect cross-frame PEM boundaries.
 * @param {any} value
 * @param {string | null} parentKey
 * @param {string[]} out
 */
function collectPayloadStrings(value, parentKey, out) {
  if (typeof value === "string") {
    if (parentKey === null || !ACP_STRUCTURAL_KEYS.has(parentKey)) {
      out.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPayloadStrings(item, null, out);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      collectPayloadStrings(v, k, out);
    }
  }
}

/**
 * Recursively transforms payload strings in a cloned JSON-RPC frame using `fn`,
 * preserving structural envelope fields while scrubbing all payload strings.
 * @param {any} value
 * @param {string | null} parentKey
 * @param {(str: string) => string} fn
 * @returns {any}
 */
function mapPayloadStrings(value, parentKey, fn) {
  if (typeof value === "string") {
    if (parentKey !== null && ACP_STRUCTURAL_KEYS.has(parentKey)) {
      return value;
    }
    return fn(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => mapPayloadStrings(item, null, fn));
  }
  if (value && typeof value === "object") {
    /** @type {Record<string, any>} */
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      next[k] = mapPayloadStrings(v, k, fn);
    }
    return next;
  }
  return value;
}

/**
 * Stateful cross-frame PEM-aware redactor for `.acp-out.jsonl`.
 * Holds frames while a PEM private key block is open across consecutive
 * JSON-RPC notifications (up to `PEM_BUFFER_CAP_BYTES`), redacting the complete
 * span before writing to disk, and failing closed on EOF or buffer cap.
 * @param {string[]} secretValues
 * @param {(line: string) => void} onRedactedLine
 */
function createAcpOutLogRedactor(secretValues, onRedactedLine) {
  let inPem = false;
  let pendingBytes = 0;
  /** @type {Array<{ rawLine: string, parsed: Record<string, any> | null }>} */
  let pendingFrames = [];

  /**
   * @param {string} str
   * @param {{ active: boolean }} state
   * @returns {string}
   */
  function scrubWithPemState(str, state) {
    let out = "";
    let rest = str;
    while (rest.length > 0) {
      if (state.active) {
        const endMatch = PEM_END_RE.exec(rest);
        if (!endMatch) {
          rest = "";
          break;
        }
        state.active = false;
        rest = rest.slice(endMatch.index + endMatch[0].length);
      } else {
        const beginMatch = PEM_BEGIN_RE.exec(rest);
        if (!beginMatch) {
          out += rest;
          rest = "";
          break;
        }
        out += rest.slice(0, beginMatch.index);
        out += "[REDACTED]";
        state.active = true;
        rest = rest.slice(beginMatch.index + beginMatch[0].length);
      }
    }
    return out;
  }

  function flushPending() {
    if (pendingFrames.length === 0) {
      inPem = false;
      pendingBytes = 0;
      return;
    }
    const frames = pendingFrames;
    pendingFrames = [];
    pendingBytes = 0;
    inPem = false;

    const state = { active: false };
    for (const frame of frames) {
      if (frame.parsed) {
        const scrubbedObj = mapPayloadStrings(frame.parsed, null, (s) =>
          scrubWithPemState(s, state)
        );
        const serialized = JSON.stringify(scrubbedObj);
        onRedactedLine(redact(serialized, secretValues));
      } else {
        const scrubbedRaw = scrubWithPemState(frame.rawLine, state);
        onRedactedLine(redact(scrubbedRaw, secretValues));
      }
    }
  }

  /**
   * @param {string} rawLine
   * @param {Record<string, any> | null} parsed
   */
  function pushFrame(rawLine, parsed) {
    /** @type {string[]} */
    const strings = [];
    if (parsed) {
      collectPayloadStrings(parsed, null, strings);
    } else {
      strings.push(rawLine);
    }

    if (!inPem) {
      const opensPem = strings.some((s) => hasUnclosedPemBegin(s));
      if (!opensPem) {
        onRedactedLine(redact(rawLine, secretValues));
        return;
      }
      inPem = true;
      pendingFrames.push({ rawLine, parsed });
      pendingBytes += Buffer.byteLength(rawLine, "utf8");
      if (pendingBytes >= PEM_BUFFER_CAP_BYTES) {
        flushPending();
      }
      return;
    }

    pendingFrames.push({ rawLine, parsed });
    pendingBytes += Buffer.byteLength(rawLine, "utf8");

    // Simulate whether the buffered frames have closed the active PEM block.
    const simState = { active: false };
    for (const f of pendingFrames) {
      /** @type {string[]} */
      const fStrings = [];
      if (f.parsed) {
        collectPayloadStrings(f.parsed, null, fStrings);
      } else {
        fStrings.push(f.rawLine);
      }
      for (const s of fStrings) {
        scrubWithPemState(s, simState);
      }
    }

    if (!simState.active || pendingBytes >= PEM_BUFFER_CAP_BYTES) {
      flushPending();
    }
  }

  function flush() {
    flushPending();
  }

  return { pushFrame, flush };
}

/**
 * Selects the first matching `optionId` from `options` according to `preferredKinds`.
 * Fails closed to `{ outcome: "cancelled" }` when no preferred option is offered.
 * @param {any} options
 * @param {string[]} preferredKinds
 * @returns {AcpPermissionOutcome}
 */
function selectPermissionOption(options, preferredKinds) {
  if (!Array.isArray(options) || options.length === 0) {
    return { outcome: "cancelled" };
  }
  for (const kind of preferredKinds) {
    const found = options.find(
      (opt) =>
        opt &&
        typeof opt === "object" &&
        opt.kind === kind &&
        typeof opt.optionId === "string" &&
        opt.optionId.length > 0
    );
    if (found) {
      return { outcome: "selected", optionId: found.optionId };
    }
  }
  return { outcome: "cancelled" };
}

/**
 * Extracts target filesystem paths declared in an ACP `session/request_permission` payload.
 * @param {any} params
 * @returns {string[]}
 */
function extractPermissionPaths(params) {
  /** @type {string[]} */
  const rawPaths = [];
  const toolCall = params?.toolCall;

  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc === "string" && loc.trim().length > 0) {
        rawPaths.push(loc.trim());
      } else if (loc && typeof loc === "object" && typeof loc.path === "string" && loc.path.trim().length > 0) {
        rawPaths.push(loc.path.trim());
      }
    }
  }

  const rawInput = toolCall?.rawInput;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const singleKeys = ["path", "filePath", "file_path", "targetPath", "target_path", "source", "destination", "src", "dest"];
    for (const key of singleKeys) {
      const val = rawInput[key];
      if (typeof val === "string" && val.trim().length > 0) {
        rawPaths.push(val.trim());
      }
    }
    if (Array.isArray(rawInput.paths)) {
      for (const item of rawInput.paths) {
        if (typeof item === "string" && item.trim().length > 0) {
          rawPaths.push(item.trim());
        }
      }
    }
  }

  return [...new Set(rawPaths)];
}

/**
 * Builds a deterministic, fail-closed `session/request_permission` handler enforcing
 * The Guild's `read_only` vs. `workspace_write` invariants and canonical `cwd` containment.
 *
 * @param {"read_only" | "workspace_write"} permissionMode
 * @param {{ cwd?: string }} [options]
 * @returns {(params: any) => { outcome: AcpPermissionOutcome, decision: AcpPermissionDecision }}
 */
export function createPermissionPolicy(permissionMode, { cwd } = {}) {
  if (permissionMode !== "read_only" && permissionMode !== "workspace_write") {
    throw new Error(
      `Unsupported permissionMode "${String(permissionMode)}". Expected "read_only" or "workspace_write".`
    );
  }
  const hasCwd = typeof cwd === "string" && cwd.trim().length > 0;
  if (permissionMode === "workspace_write" && !hasCwd) {
    throw new TypeError("createPermissionPolicy('workspace_write', { cwd }) requires a non-empty cwd string.");
  }

  const resolvedCwd = hasCwd ? path.resolve(/** @type {string} */ (cwd)) : null;
  const canonCwd = resolvedCwd ? canonicalizeForContainment(resolvedCwd) : null;

  /**
   * @param {string} rawPath
   * @returns {{ inside: boolean, inGit: boolean }}
   */
  function checkContainment(rawPath) {
    if (!resolvedCwd || !canonCwd) {
      return { inside: true, inGit: false };
    }
    const absTarget = path.resolve(resolvedCwd, rawPath);
    const canonTarget = canonicalizeForContainment(absTarget);
    const inside = canonTarget === canonCwd || canonTarget.startsWith(`${canonCwd}/`);
    const inGit =
      canonTarget === `${canonCwd}/.git` || canonTarget.startsWith(`${canonCwd}/.git/`);
    return { inside, inGit };
  }

  /**
   * @param {any} params
   * @returns {{ outcome: AcpPermissionOutcome, decision: AcpPermissionDecision }}
   */
  return function evaluatePermissionRequest(params) {
    const rawKind = params?.toolCall?.kind;
    const toolKind =
      typeof rawKind === "string" && rawKind.trim().length > 0
        ? rawKind.trim().toLowerCase()
        : "unknown";
    const options = params?.options;
    const paths = extractPermissionPaths(params);

    /**
     * @param {string} reason
     * @returns {{ outcome: AcpPermissionOutcome, decision: AcpPermissionDecision }}
     */
    function reject(reason) {
      return {
        outcome: selectPermissionOption(options, ["reject_once", "reject_always"]),
        decision: { allowed: false, reason, toolKind, paths },
      };
    }

    /**
     * @param {string} reason
     * @returns {{ outcome: AcpPermissionOutcome, decision: AcpPermissionDecision }}
     */
    function allow(reason) {
      const outcome = selectPermissionOption(options, ["allow_once"]);
      if (outcome.outcome !== "selected") {
        return {
          outcome: { outcome: "cancelled" },
          decision: {
            allowed: false,
            reason: "No allow_once option offered by server (fail-closed)",
            toolKind,
            paths,
          },
        };
      }
      return {
        outcome,
        decision: { allowed: true, reason, toolKind, paths },
      };
    }

    if (permissionMode === "read_only") {
      if (!READ_ONLY_ALLOWED_KINDS.has(toolKind)) {
        return reject(`Tool kind "${toolKind}" is disallowed in read_only mode`);
      }
      if (canonCwd && paths.length > 0) {
        for (const p of paths) {
          const { inside } = checkContainment(p);
          if (!inside) {
            return reject(`Declared path "${p}" escapes workspace root`);
          }
        }
      }
      return allow(`Read-only tool kind "${toolKind}" allowed`);
    }

    // permissionMode === "workspace_write"
    if (WORKSPACE_WRITE_READ_KINDS.has(toolKind)) {
      for (const p of paths) {
        const { inside } = checkContainment(p);
        if (!inside) {
          return reject(`Declared read path "${p}" escapes workspace root`);
        }
      }
      return allow(`Read tool kind "${toolKind}" allowed in workspace_write mode`);
    }

    if (WORKSPACE_WRITE_MUTATING_KINDS.has(toolKind)) {
      if (paths.length === 0) {
        return reject(`Mutating tool kind "${toolKind}" declared no inspectable paths (fail-closed)`);
      }
      for (const p of paths) {
        const { inside, inGit } = checkContainment(p);
        if (!inside) {
          return reject(`Mutating path "${p}" escapes workspace root`);
        }
        if (inGit) {
          return reject(`Mutating path "${p}" targets protected .git metadata`);
        }
      }
      return allow(`Workspace-contained "${toolKind}" allowed`);
    }

    return reject(`Tool kind "${toolKind}" is disallowed in workspace_write mode`);
  };
}

/**
 * Maps ACP JSON-RPC errors, stop reasons, timeouts, aborts, and stderr payloads
 * into The Guild's normalized adapter status taxonomy.
 *
 * @param {{
 *   rpcError?: any,
 *   stopReason?: string | null,
 *   timedOut?: boolean,
 *   aborted?: boolean,
 *   exitCode?: number | null,
 *   stderrText?: string,
 * }} [input]
 * @returns {"timeout" | "rate_limited" | "quota_exhausted" | "auth_error" | "aborted" | "crash"}
 */
export function classifyAcpError({
  rpcError = null,
  stopReason = null,
  timedOut = false,
  aborted = false,
  exitCode = null,
  stderrText = "",
} = {}) {
  if (aborted) {
    return "aborted";
  }
  if (timedOut) {
    return "timeout";
  }

  if (rpcError && typeof rpcError === "object") {
    const code = rpcError.code;
    const message = typeof rpcError.message === "string" ? rpcError.message : "";
    const data = rpcError.data;
    const dataObj = data && typeof data === "object" && !Array.isArray(data) ? data : null;
    const dataReason = String(dataObj?.reason ?? "").toLowerCase();
    const dataStatus = String(dataObj?.status ?? "").toUpperCase();
    const dataRetryable = dataObj?.retryable === true;
    const dataText =
      typeof data === "string"
        ? data
        : dataObj
          ? [dataObj.message, dataObj.short_error, dataObj.reason, dataObj.status]
              .filter((v) => typeof v === "string" && v.length > 0)
              .join(" ")
          : "";
    const combinedRpc = [message, dataText].filter(Boolean).join("\n");

    if (
      dataReason === "print_timeout" ||
      dataReason === "timeout" ||
      dataStatus === "DEADLINE_EXCEEDED" ||
      /\bDEADLINE_EXCEEDED\b|\bprint_timeout\b|\btimed?\s*out\b/i.test(combinedRpc)
    ) {
      return "timeout";
    }
    if (
      dataReason === "rate_limited" ||
      (dataStatus === "RESOURCE_EXHAUSTED" && dataRetryable) ||
      code === 429 ||
      /\b429\b|rate[\s_-]*limit|retry-after|too many requests/i.test(combinedRpc)
    ) {
      return "rate_limited";
    }
    if (
      dataReason === "quota_exhausted" ||
      dataStatus === "RESOURCE_EXHAUSTED" ||
      /\bRESOURCE_EXHAUSTED\b|quota[\s_-]*exhausted|quota[\s_-]*exceeded|quota[\s_-]*limit|limit reached/i.test(
        combinedRpc
      )
    ) {
      return "quota_exhausted";
    }
    if (
      dataReason === "auth_error" ||
      dataStatus === "UNAUTHENTICATED" ||
      code === 401 ||
      code === 403 ||
      /\bUNAUTHENTICATED\b|\b401\b|\b403\b|not authenticated|auth[\s_-]*error|unauthorized|invalid.{0,20}token|token.{0,20}expired|expired.{0,20}token/i.test(
        combinedRpc
      )
    ) {
      return "auth_error";
    }
  }

  if (typeof stopReason === "string") {
    const normalizedStop = stopReason.trim().toLowerCase();
    if (normalizedStop === "timeout" || normalizedStop === "print_timeout") {
      return "timeout";
    }
    if (normalizedStop === "cancelled" || normalizedStop === "canceled") {
      return "aborted";
    }
  }

  /** @type {Record<string, any>} */
  const agyClassifyInput = {
    exitCode,
    timedOut: false,
    stderrText: typeof stderrText === "string" ? stderrText : "",
  };
  return /** @type {"timeout" | "rate_limited" | "quota_exhausted" | "auth_error" | "crash"} */ (
    classifyAgyFailure(agyClassifyInput)
  );
}

/**
 * Extracts and normalizes token usage from ACP `session/update` notifications or
 * the `session/prompt` result payload.
 *
 * @param {Array<Record<string, any>>} [updates]
 * @param {Record<string, any> | null} [promptResult]
 * @returns {import("../src/core/types.mjs").NormalizedUsage | undefined}
 */
export function extractAcpUsage(updates = [], promptResult = null) {
  /** @type {any[]} */
  const candidates = [];

  if (promptResult && typeof promptResult === "object") {
    if (promptResult.usage) {
      candidates.push(promptResult.usage);
    }
    if (promptResult._meta?.usage) {
      candidates.push(promptResult._meta.usage);
    }
    if (promptResult.meta?.usage) {
      candidates.push(promptResult.meta.usage);
    }
  }

  if (Array.isArray(updates)) {
    for (let i = updates.length - 1; i >= 0; i -= 1) {
      const entry = updates[i];
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const updateObj =
        entry.update && typeof entry.update === "object" ? entry.update : entry;
      if (updateObj.usage) {
        candidates.push(updateObj.usage);
      }
      if (updateObj._meta?.usage) {
        candidates.push(updateObj._meta.usage);
      }
      if (updateObj.meta?.usage) {
        candidates.push(updateObj.meta.usage);
      }
      if (updateObj.sessionUpdate === "usage_update") {
        candidates.push(updateObj);
      }
    }
  }

  for (const raw of candidates) {
    const normalized = normalizeUsage(raw, { defaultEstimated: false });
    if (normalized) {
      return normalized;
    }
  }
  return undefined;
}

/**
 * @returns {AcpInvocationMetrics}
 */
function createInitialMetrics() {
  return {
    pid: null,
    sessionId: null,
    handshakeMs: null,
    timeToFirstEventMs: null,
    timeToFirstTokenMs: null,
    eventCount: 0,
    eventTypeCounts: {},
    stopReason: null,
    appliedMode: null,
    appliedConfigOptions: {},
    advertisedModes: [],
    advertisedConfigOptions: [],
    permissionRequests: [],
    protocolWarnings: [],
    cleanExit: false,
  };
}

/**
 * Extracts text delta from an ACP `session/update` payload.
 * @param {Record<string, any>} update
 * @returns {string}
 */
function extractUpdateText(update) {
  if (!update || typeof update !== "object") {
    return "";
  }
  if (typeof update.content?.text === "string") {
    return update.content.text;
  }
  if (typeof update.text === "string") {
    return update.text;
  }
  if (typeof update.delta === "string") {
    return update.delta;
  }
  if (typeof update.delta?.text === "string") {
    return update.delta.text;
  }
  return "";
}

/**
 * Extracts advertised mode IDs from a `session/new` response.
 * @param {any} sessionRes
 * @returns {string[]}
 */
function extractAdvertisedModes(sessionRes) {
  const rawList = Array.isArray(sessionRes?.modes?.availableModes)
    ? sessionRes.modes.availableModes
    : Array.isArray(sessionRes?.modes)
      ? sessionRes.modes
      : [];
  /** @type {string[]} */
  const ids = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.trim().length > 0) {
      ids.push(item.trim());
    } else if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim().length > 0) {
      ids.push(item.id.trim());
    }
  }
  return ids;
}

/**
 * Extracts advertised config options from a `session/new` response.
 * @param {any} sessionRes
 * @returns {Array<{ id: string, category: string | null }>}
 */
function extractAdvertisedConfigOptions(sessionRes) {
  const rawList = Array.isArray(sessionRes?.configOptions) ? sessionRes.configOptions : [];
  /** @type {Array<{ id: string, category: string | null }>} */
  const opts = [];
  for (const item of rawList) {
    if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim().length > 0) {
      opts.push({
        id: item.id.trim(),
        category: typeof item.category === "string" ? item.category.trim().toLowerCase() : null,
      });
    }
  }
  return opts;
}

/**
 * Picks a matching advertised mode ID for The Guild's permissionMode.
 * @param {string[]} advertisedModes
 * @param {"read_only" | "workspace_write"} permissionMode
 * @returns {string | null}
 */
function pickCompatibleModeId(advertisedModes, permissionMode) {
  const preferred =
    permissionMode === "read_only"
      ? ["plan", "read_only", "read-only"]
      : ["accept-edits", "acceptEdits", "accept_edits", "workspace_write"];
  for (const target of preferred) {
    const match = advertisedModes.find((m) => m.toLowerCase() === target.toLowerCase());
    if (match) {
      return match;
    }
  }
  return null;
}

/**
 * Appends strict JSON-schema instructions when `outputSchemaPath` is supplied.
 * @param {string} promptText
 * @param {string | null} outputSchemaPath
 * @returns {string}
 */
function buildEffectivePrompt(promptText, outputSchemaPath) {
  if (!outputSchemaPath) {
    return promptText;
  }
  const schemaRaw = fs.readFileSync(outputSchemaPath, "utf8").trim();
  return [
    promptText,
    "",
    "---",
    "OUTPUT REQUIREMENT: Respond with ONLY a single valid JSON document conforming strictly to the following JSON Schema (no surrounding prose):",
    "```json",
    schemaRaw,
    "```",
  ].join("\n");
}

/**
 * Executes a single ephemeral ACP JSON-RPC 2.0 invocation (1 process = 1 session = 1 turn).
 *
 * @param {{
 *   binaryPath: string,
 *   args?: string[],
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   secretValues?: string[],
 *   promptText: string,
 *   permissionMode?: "read_only" | "workspace_write",
 *   model?: string | null,
 *   effort?: string | null,
 *   outputSchemaPath?: string | null,
 *   timeoutMs?: number,
 *   cancelGraceMs?: number,
 *   shutdownGraceMs?: number,
 *   logDir?: string | null,
 *   logPrefix?: string,
 *   activePids?: Set<number> | null,
 *   signal?: AbortSignal | null,
 *   onUpdate?: ((event: Record<string, any>) => void) | null,
 * }} options
 * @returns {Promise<AcpInvocationResult>}
 */
export async function runAcpInvocation(options) {
  if (!options || typeof options !== "object") {
    throw new TypeError("runAcpInvocation requires an options object.");
  }

  const {
    binaryPath,
    args = ["acp"],
    cwd = process.cwd(),
    env = process.env,
    secretValues = [],
    promptText,
    permissionMode = "read_only",
    model = null,
    effort = null,
    outputSchemaPath = null,
    timeoutMs = 60_000,
    cancelGraceMs = 3_000,
    shutdownGraceMs = 2_000,
    logDir = null,
    logPrefix = "acp",
    activePids = null,
    signal = null,
    onUpdate = null,
  } = options;

  const metrics = createInitialMetrics();

  if (signal?.aborted) {
    return {
      status: "aborted",
      exitCode: null,
      durationMs: 0,
      resultText: "",
      error: "Invocation aborted by control plane",
      metrics,
    };
  }

  if (typeof promptText !== "string") {
    throw new TypeError("runAcpInvocation requires promptText to be a string.");
  }

  const permissionPolicy = createPermissionPolicy(permissionMode, { cwd });
  const resolvedCommand = resolveBinaryCommand(binaryPath, env);
  const effectivePrompt = buildEffectivePrompt(promptText, outputSchemaPath);

  const startMs = Date.now();
  const safePrefix = sanitizeLogSegment(logPrefix || "acp");
  const inLog = logDir ? openLogStream(path.join(logDir, `${safePrefix}.acp-in.jsonl`)) : null;
  const outLog = logDir ? openLogStream(path.join(logDir, `${safePrefix}.acp-out.jsonl`)) : null;
  const stderrLog = logDir ? openLogStream(path.join(logDir, `${safePrefix}.stderr.log`)) : null;

  const outLogRedactor = createAcpOutLogRedactor(secretValues, (redactedLine) => {
    outLog?.write(`${redactedLine}\n`);
  });
  const stderrTransform = stderrLog
    ? createRedactingLineTransform(secretValues, (line) => {
        stderrLog.write(`${line}\n`);
      })
    : null;

  const messagePemRedactor = createTextStreamPemRedactor(secretValues);
  const thoughtPemRedactor = createTextStreamPemRedactor(secretValues);
  const toolPemRedactor = createTextStreamPemRedactor(secretValues);

  let child;
  try {
    child = spawn(resolvedCommand, args, {
      cwd,
      env: /** @type {NodeJS.ProcessEnv} */ (env),
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    await Promise.all([closeWriteStream(inLog), closeWriteStream(outLog), closeWriteStream(stderrLog)]);
    return {
      status: "crash",
      exitCode: null,
      durationMs: Date.now() - startMs,
      resultText: "",
      error: redact(/** @type {any} */ (err)?.message || String(err), secretValues),
      metrics,
    };
  }

  const childPid = typeof child.pid === "number" ? child.pid : null;
  metrics.pid = childPid;
  if (childPid !== null && activePids && typeof activePids.add === "function") {
    activePids.add(childPid);
  }

  // Prevent uncaught EPIPE errors if the child exits before stdin writes complete.
  child.stdin?.on("error", () => {});

  /** @type {Map<number, { method: string, resolve: (val: any) => void, reject: (err: any) => void }>} */
  const pendingRpcs = new Map();
  let nextRpcId = 1;
  /** @type {string | null} */
  let currentSessionId = null;
  let timedOut = false;
  let aborted = false;
  let cancelSent = false;
  let hardKilled = false;
  let frameLimitExceeded = false;
  let childExited = false;
  /** @type {number | null} */
  let exitCode = null;
  /** @type {Error | null} */
  let spawnError = null;

  /** @type {string[]} */
  const resultParts = [];
  /** @type {Array<Record<string, any>>} */
  const rawUpdates = [];
  /** @type {Buffer[]} */
  const stderrChunks = [];
  let stderrBytes = 0;

  /** @type {ReturnType<typeof setTimeout> | null} */
  let softTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let hardTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let abortKillTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let shutdownTimer = null;

  /**
   * @param {string} msg
   */
  function recordProtocolWarning(msg) {
    if (metrics.protocolWarnings.length < MAX_PROTOCOL_WARNINGS) {
      metrics.protocolWarnings.push(redact(msg, secretValues));
    }
  }

  /**
   * @param {Record<string, any>} message
   */
  function writeJsonRpc(message) {
    const serialized = JSON.stringify(message);
    inLog?.write(`${redact(serialized, secretValues)}\n`);
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
      try {
        child.stdin.write(`${serialized}\n`);
      } catch {
        // Swallowed; close/error handlers settle pending RPCs.
      }
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, any>} params
   * @returns {Promise<any>}
   */
  function sendRequest(method, params) {
    if (childExited) {
      return Promise.reject(new Error(`ACP process exited before sending ${method}`));
    }
    const id = nextRpcId;
    nextRpcId += 1;
    return new Promise((resolve, reject) => {
      pendingRpcs.set(id, { method, resolve, reject });
      writeJsonRpc({ jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * @param {string} method
   * @param {Record<string, any>} params
   */
  function sendNotification(method, params) {
    writeJsonRpc({ jsonrpc: "2.0", method, params });
  }

  /**
   * @param {number | string} id
   * @param {Record<string, any>} result
   */
  function sendResponse(id, result) {
    writeJsonRpc({ jsonrpc: "2.0", id, result });
  }

  /**
   * @param {number | string} id
   * @param {number} code
   * @param {string} message
   */
  function sendErrorResponse(id, code, message) {
    writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
  }

  /**
   * @param {Error} err
   */
  function rejectAllPending(err) {
    for (const entry of pendingRpcs.values()) {
      entry.reject(err);
    }
    pendingRpcs.clear();
  }

  function forceKillChild() {
    hardKilled = true;
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors during teardown.
    }
    if (childPid !== null && !childExited) {
      killProcessTree(childPid).catch(() => {});
    }
  }

  /**
   * @param {"timeout" | "abort"} reason
   */
  function triggerCancelOrKill(reason) {
    if (reason === "abort") {
      aborted = true;
    } else {
      timedOut = true;
    }

    if (childExited) {
      return;
    }

    if (currentSessionId && !cancelSent) {
      cancelSent = true;
      sendNotification("session/cancel", { sessionId: currentSessionId });
      if (reason === "abort" && !abortKillTimer) {
        const grace = typeof cancelGraceMs === "number" && cancelGraceMs > 0 ? cancelGraceMs : 1;
        abortKillTimer = setTimeout(() => {
          forceKillChild();
        }, grace);
      }
      return;
    }

    // Pre-sessionId timeout/abort: skip session/cancel and immediately terminate.
    if (!currentSessionId) {
      forceKillChild();
    }
  }

  const onAbort = () => {
    triggerCancelOrKill("abort");
  };

  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  if (typeof timeoutMs === "number" && timeoutMs > 0) {
    const safeGrace = typeof cancelGraceMs === "number" && cancelGraceMs > 0 ? cancelGraceMs : 0;
    const softDelayMs =
      safeGrace > 0 && timeoutMs > safeGrace
        ? timeoutMs - safeGrace
        : Math.max(1, Math.floor(timeoutMs / 2));

    softTimer = setTimeout(() => {
      triggerCancelOrKill("timeout");
    }, softDelayMs);

    hardTimer = setTimeout(() => {
      timedOut = true;
      forceKillChild();
    }, timeoutMs);
  }

  /**
   * @param {Record<string, any>} updateObj
   */
  function handleSessionUpdate(updateObj) {
    const elapsedMs = Date.now() - startMs;
    if (metrics.timeToFirstEventMs === null) {
      metrics.timeToFirstEventMs = elapsedMs;
    }
    metrics.eventCount += 1;

    const updateType =
      typeof updateObj.sessionUpdate === "string" && updateObj.sessionUpdate.length > 0
        ? updateObj.sessionUpdate
        : typeof updateObj.type === "string" && updateObj.type.length > 0
          ? updateObj.type
          : "unknown";

    metrics.eventTypeCounts[updateType] = (metrics.eventTypeCounts[updateType] ?? 0) + 1;
    rawUpdates.push(updateObj);

    /** @type {Record<string, any>} */
    let scrubbedEvent;

    if (updateType === "agent_message_chunk") {
      const rawText = extractUpdateText(updateObj);
      if (rawText.length > 0 && metrics.timeToFirstTokenMs === null) {
        metrics.timeToFirstTokenMs = elapsedMs;
      }
      const safeText = messagePemRedactor.push(rawText);
      if (safeText.length > 0) {
        resultParts.push(safeText);
      }
      scrubbedEvent = {
        sessionUpdate: updateType,
        text: safeText,
        elapsedMs,
      };
    } else if (updateType === "agent_thought_chunk") {
      const rawText = extractUpdateText(updateObj);
      const safeText = thoughtPemRedactor.push(rawText);
      scrubbedEvent = {
        sessionUpdate: updateType,
        text: safeText,
        elapsedMs,
      };
    } else {
      scrubbedEvent = mapPayloadStrings(updateObj, null, (s) =>
        redact(toolPemRedactor.push(s), secretValues)
      );
      scrubbedEvent.sessionUpdate = redact(updateType, secretValues);
      scrubbedEvent.elapsedMs = elapsedMs;
    }

    if (typeof onUpdate === "function") {
      try {
        onUpdate(scrubbedEvent);
      } catch {
        // Isolate observer callback failures from protocol execution.
      }
    }
  }

  /**
   * @param {string} line
   */
  function handleStdoutLine(line) {
    if (line.trim().length === 0) {
      return;
    }

    /** @type {any} */
    let parsed = null;
    try {
      const candidate = JSON.parse(line);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate;
      }
    } catch {
      parsed = null;
    }

    if (!parsed) {
      outLogRedactor.pushFrame(line, null);
      recordProtocolWarning(`Non-JSON stdout line ignored: ${line.slice(0, 200)}`);
      return;
    }

    outLogRedactor.pushFrame(line, parsed);

    const hasId = Object.hasOwn(parsed, "id") && parsed.id !== undefined && parsed.id !== null;
    const hasMethod = typeof parsed.method === "string" && parsed.method.length > 0;

    // 1. JSON-RPC Response
    if (hasId && !hasMethod && (Object.hasOwn(parsed, "result") || Object.hasOwn(parsed, "error"))) {
      const pending = pendingRpcs.get(parsed.id);
      if (!pending) {
        recordProtocolWarning(`Received response for unknown RPC id ${String(parsed.id)}`);
        return;
      }
      pendingRpcs.delete(parsed.id);
      if (parsed.error !== undefined && parsed.error !== null) {
        const rpcErr = /** @type {Error & { rpcError?: any }} */ (
          new Error(
            typeof parsed.error?.message === "string"
              ? parsed.error.message
              : `ACP RPC error on ${pending.method}`
          )
        );
        rpcErr.rpcError = parsed.error;
        pending.reject(rpcErr);
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    // 2. Server-initiated JSON-RPC Request
    if (hasId && hasMethod) {
      if (parsed.method === "session/request_permission") {
        const { outcome, decision } = permissionPolicy(parsed.params);
        metrics.permissionRequests.push({
          toolKind: decision.toolKind,
          allowed: decision.allowed,
          reason: redact(decision.reason, secretValues),
          outcome: outcome.outcome,
          optionId: outcome.outcome === "selected" ? outcome.optionId : null,
          paths: decision.paths.map((p) => redact(p, secretValues)),
        });
        sendResponse(parsed.id, { outcome });
        return;
      }

      recordProtocolWarning(`Rejected unsupported server-initiated RPC method "${parsed.method}"`);
      sendErrorResponse(parsed.id, -32601, `Method not supported: ${parsed.method}`);
      return;
    }

    // 3. Server Notification
    if (!hasId && hasMethod) {
      if (parsed.method === "session/update") {
        const updateObj =
          parsed.params?.update && typeof parsed.params.update === "object"
            ? parsed.params.update
            : parsed.params && typeof parsed.params === "object"
              ? parsed.params
              : {};
        handleSessionUpdate(updateObj);
        return;
      }
      recordProtocolWarning(`Ignored unknown ACP notification "${parsed.method}"`);
    }
  }

  /** @type {Buffer} */
  let stdoutPending = Buffer.alloc(0);

  child.stdout?.on("data", (chunk) => {
    if (frameLimitExceeded) {
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stdoutPending = stdoutPending.length === 0 ? buf : Buffer.concat([stdoutPending, buf]);

    let nlIdx = stdoutPending.indexOf(0x0a);
    while (nlIdx !== -1) {
      if (nlIdx > MAX_ACP_LINE_BYTES) {
        frameLimitExceeded = true;
        stdoutPending = Buffer.alloc(0);
        rejectAllPending(
          new Error(`ACP stdout frame exceeded MAX_ACP_LINE_BYTES (${MAX_ACP_LINE_BYTES} bytes)`)
        );
        forceKillChild();
        return;
      }
      const lineBuf = stdoutPending.subarray(0, nlIdx);
      stdoutPending = stdoutPending.subarray(nlIdx + 1);
      const trimmedBuf =
        lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
          ? lineBuf.subarray(0, lineBuf.length - 1)
          : lineBuf;
      handleStdoutLine(trimmedBuf.toString("utf8"));
      nlIdx = stdoutPending.indexOf(0x0a);
    }

    if (stdoutPending.length > MAX_ACP_LINE_BYTES) {
      frameLimitExceeded = true;
      stdoutPending = Buffer.alloc(0);
      rejectAllPending(
        new Error(`ACP stdout frame exceeded MAX_ACP_LINE_BYTES (${MAX_ACP_LINE_BYTES} bytes)`)
      );
      forceKillChild();
    }
  });

  child.stdout?.on("end", () => {
    if (!frameLimitExceeded && stdoutPending.length > 0) {
      const trimmedBuf =
        stdoutPending[stdoutPending.length - 1] === 0x0d
          ? stdoutPending.subarray(0, stdoutPending.length - 1)
          : stdoutPending;
      stdoutPending = Buffer.alloc(0);
      handleStdoutLine(trimmedBuf.toString("utf8"));
    }
  });

  child.stderr?.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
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
    stderrTransform?.push(buf);
  });

  const childClosedPromise = new Promise((resolve) => {
    child.on("error", (err) => {
      spawnError = err;
      childExited = true;
      rejectAllPending(err);
      resolve(null);
    });

    child.on("close", (code) => {
      childExited = true;
      exitCode = typeof code === "number" ? code : null;
      rejectAllPending(new Error(`ACP process exited (code=${exitCode ?? "null"})`));
      resolve(exitCode);
    });
  });

  /** @type {Record<string, any> | null} */
  let promptRes = null;
  /** @type {any} */
  let rpcError = null;
  /** @type {Error | null} */
  let protocolError = null;

  const isTerminating = () => aborted || timedOut || frameLimitExceeded;

  try {
    const handshakeStart = Date.now();

    await sendRequest("initialize", {
      protocolVersion: DEFAULT_ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: "the-guild-acp-spike",
        version: "0.1.0",
      },
    });

    if (!isTerminating()) {
      const sessionRes = await sendRequest("session/new", {
        cwd,
        mcpServers: [],
      });

      if (!sessionRes || typeof sessionRes.sessionId !== "string" || sessionRes.sessionId.length === 0) {
        throw new Error("ACP session/new response missing valid sessionId.");
      }

      currentSessionId = sessionRes.sessionId;
      metrics.sessionId = currentSessionId;
      metrics.handshakeMs = Date.now() - handshakeStart;

      const advertisedModes = extractAdvertisedModes(sessionRes);
      const advertisedConfigOptions = extractAdvertisedConfigOptions(sessionRes);
      metrics.advertisedModes = advertisedModes;
      metrics.advertisedConfigOptions = advertisedConfigOptions.map((c) => c.id);

      const matchedMode = pickCompatibleModeId(advertisedModes, permissionMode);
      if (matchedMode && !isTerminating()) {
        await sendRequest("session/set_mode", {
          sessionId: currentSessionId,
          modeId: matchedMode,
        });
        metrics.appliedMode = matchedMode;
      }

      if (!isTerminating() && typeof model === "string" && model.trim().length > 0) {
        const modelOpt = advertisedConfigOptions.find(
          (c) => c.id.toLowerCase() === "model" || c.category === "model"
        );
        if (modelOpt) {
          await sendRequest("session/set_config_option", {
            sessionId: currentSessionId,
            configId: modelOpt.id,
            value: model.trim(),
          });
          metrics.appliedConfigOptions[modelOpt.id] = model.trim();
        }
      }

      if (!isTerminating() && typeof effort === "string" && effort.trim().length > 0) {
        const effortOpt = advertisedConfigOptions.find(
          (c) =>
            c.id.toLowerCase() === "effort" ||
            c.id.toLowerCase() === "reasoning_effort" ||
            c.category === "effort" ||
            c.category === "reasoning_effort"
        );
        if (effortOpt) {
          await sendRequest("session/set_config_option", {
            sessionId: currentSessionId,
            configId: effortOpt.id,
            value: effort.trim(),
          });
          metrics.appliedConfigOptions[effortOpt.id] = effort.trim();
        }
      }

      if (!isTerminating()) {
        promptRes = await sendRequest("session/prompt", {
          sessionId: currentSessionId,
          prompt: [{ type: "text", text: effectivePrompt }],
        });
      }
    }
  } catch (err) {
    const typedErr = /** @type {Error & { rpcError?: any }} */ (err);
    if (typedErr?.rpcError !== undefined) {
      rpcError = typedErr.rpcError;
    } else {
      protocolError = typedErr instanceof Error ? typedErr : new Error(String(err));
    }
  } finally {
    // Gracefully close stdin so ephemeral ACP server exits, with hard tree-kill fallback.
    if (!childExited) {
      try {
        child.stdin?.end();
      } catch {
        // Ignore close errors.
      }
      const safeShutdownGrace =
        typeof shutdownGraceMs === "number" && shutdownGraceMs > 0 ? shutdownGraceMs : 1;
      shutdownTimer = setTimeout(() => {
        if (!childExited) {
          forceKillChild();
        }
      }, safeShutdownGrace);
    }

    await childClosedPromise;

    if (softTimer) {
      clearTimeout(softTimer);
      softTimer = null;
    }
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (abortKillTimer) {
      clearTimeout(abortKillTimer);
      abortKillTimer = null;
    }
    if (shutdownTimer) {
      clearTimeout(shutdownTimer);
      shutdownTimer = null;
    }
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    if (childPid !== null && activePids && typeof activePids.delete === "function") {
      activePids.delete(childPid);
    }

    const msgTail = messagePemRedactor.flush();
    if (msgTail.length > 0) {
      resultParts.push(msgTail);
    }
    thoughtPemRedactor.flush();
    toolPemRedactor.flush();
    outLogRedactor.flush();
    stderrTransform?.flush();

    await Promise.all([
      closeWriteStream(inLog),
      closeWriteStream(outLog),
      closeWriteStream(stderrLog),
    ]);
  }

  const durationMs = Date.now() - startMs;
  const stderrText = Buffer.concat(stderrChunks).toString("utf8");
  const resultText = redact(resultParts.join(""), secretValues);
  const usage = extractAcpUsage(rawUpdates, promptRes);
  const stopReason =
    typeof promptRes?.stopReason === "string" && promptRes.stopReason.length > 0
      ? promptRes.stopReason
      : null;

  metrics.stopReason = stopReason;
  metrics.cleanExit = !hardKilled && !frameLimitExceeded && exitCode === 0;

  /** @type {Omit<AcpInvocationResult, "status">} */
  const baseResult = {
    exitCode,
    durationMs,
    resultText,
    ...(usage ? { usage } : {}),
    metrics,
  };

  // Precedence: aborted > timedOut > frameLimitExceeded > rpc/protocol/spawn errors > structured JSON check > stopReason > ok
  if (aborted) {
    return {
      ...baseResult,
      status: "aborted",
      error: redact("Invocation aborted by control plane", secretValues),
    };
  }

  if (timedOut) {
    return {
      ...baseResult,
      status: "timeout",
      error: redact(`ACP invocation timed out after ${timeoutMs}ms`, secretValues),
    };
  }

  if (frameLimitExceeded) {
    return {
      ...baseResult,
      status: "crash",
      error: redact(
        `ACP stdout frame exceeded MAX_ACP_LINE_BYTES (${MAX_ACP_LINE_BYTES} bytes)`,
        secretValues
      ),
    };
  }

  if (spawnError || rpcError || protocolError) {
    const status = classifyAcpError({
      rpcError,
      stopReason,
      timedOut: false,
      aborted: false,
      exitCode,
      stderrText,
    });
    const rawErrorMessage =
      typeof rpcError?.message === "string" && rpcError.message.length > 0
        ? rpcError.message
        : spawnError?.message || protocolError?.message || "ACP invocation failed";
    return {
      ...baseResult,
      status,
      error: redact(rawErrorMessage, secretValues),
    };
  }

  if (stopReason && (stopReason.toLowerCase() === "cancelled" || stopReason.toLowerCase() === "canceled")) {
    return {
      ...baseResult,
      status: "aborted",
      error: redact("ACP turn cancelled", secretValues),
    };
  }

  if (outputSchemaPath) {
    const cleaned = stripJsonFence(resultText);
    if (!cleaned) {
      return {
        ...baseResult,
        status: "crash",
        error: redact("Empty ACP response when structured JSON output was expected.", secretValues),
      };
    }
    try {
      const structuredOutput = JSON.parse(cleaned);
      return {
        ...baseResult,
        status: "ok",
        structuredOutput,
      };
    } catch (err) {
      return {
        ...baseResult,
        status: "crash",
        error: redact(
          `Failed to parse structured JSON output: ${/** @type {any} */ (err)?.message || String(err)}`,
          secretValues
        ),
      };
    }
  }

  if (resultText.trim().length === 0) {
    return {
      ...baseResult,
      status: "crash",
      error: redact("ACP invocation returned empty resultText.", secretValues),
    };
  }

  return {
    ...baseResult,
    status: "ok",
  };
}
