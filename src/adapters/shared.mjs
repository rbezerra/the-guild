// @ts-check
import fs from "node:fs";
import path from "node:path";
import { redact } from "../core/redactor.mjs";

export const MAX_CMD_SHIM_BYTES = 16_384;
export const DEFAULT_PATH_PROBE_TIMEOUT_MS = 5_000;
export const MAX_SAFE_ERROR_CHARS = 500;

const TIMEOUT_RE =
  /\bDEADLINE_EXCEEDED\b|\bprint_timeout\b|\bETIMEDOUT\b|request\s+timed?\s*out|\btimed\s*out\b/i;

const TERMINAL_QUOTA_RE =
  /\bquota_exhausted\b|\binsufficient_quota\b|\bbilling_hard_limit_reached\b|\berror_max_budget_usd\b|credit\s+balance|usage\s+limit\s+reached|weekly\s+limit|daily\s+limit|spending\s+cap|plan\s+limit|exceeded\s+your\s+current\s+quota/i;

const RATE_LIMIT_RE =
  /\brate_limited\b|\brate_limit_error\b|\brate_limit_exceeded\b|rate[\s_-]*limit|too\s+many\s+requests|retry-after|\boverloaded_error\b|requests\s+per\s+minute|tokens\s+per\s+minute|\bper[\s_-]*minute\b|\b(?:RPM|TPM)\b/i;

const ANCHORED_RATE_LIMIT_HTTP_RE =
  /(?:\b(?:http|status|code|error)\b[^\n\r]{0,16}\b(?:429|529)\b|\b(?:429|529)\b\s*(?:too\s+many\s+requests|rate[\s_-]*limit|overloaded))/i;

const RESOURCE_EXHAUSTED_RE = /\bRESOURCE_EXHAUSTED\b/i;

const REMAINING_QUOTA_RE = /\bRESOURCE_EXHAUSTED\b|quota[\s_-]*exceeded|quota[\s_-]*limit/i;

const AUTH_RE =
  /\bauth_error\b|\bauthentication_error\b|\binvalid_api_key\b|\bAPI_KEY_INVALID\b|\bUNAUTHENTICATED\b|not\s+authenticated|unauthorized|please\s+log\s*in|invalid.{0,20}token|token.{0,20}expired|expired.{0,20}token|API\s+key\s+not\s+valid|missing.{0,20}API.{0,20}key/i;

const ANCHORED_AUTH_HTTP_RE =
  /(?:\b(?:http|status|code|error)\b[^\n\r]{0,16}\b(?:401|403)\b|\b(?:401|403)\b\s*(?:unauthorized|forbidden|unauthenticated))/i;

/**
 * @typedef {{
 *   ok: true,
 *   command: string,
 *   prefixArgs: string[],
 *   binaryPath: string,
 *   shimPath?: string,
 *   error?: undefined,
 * }} BinaryExecTarget
 */

/**
 * @typedef {BinaryExecTarget | { ok: false, error: string }} BinaryTargetResult
 */

/**
 * @typedef {"quota_exhausted" | "rate_limited" | "auth_error" | "timeout" | "crash"} FailureStatus
 */

/**
 * Strict plain-object guard (`Object.prototype` or `null` prototype, excluding arrays).
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns `true` when `filePath` exists on disk and is a regular file.
 * @param {unknown} filePath
 * @returns {boolean}
 */
export function isExistingFile(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return false;
  }
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Returns `true` when `filePath` has a `.cmd` or `.bat` extension.
 * @param {unknown} filePath
 * @returns {boolean}
 */
export function isWindowsBatchShim(filePath) {
  return typeof filePath === "string" && /\.(?:cmd|bat)$/i.test(filePath);
}

/**
 * Returns `true` when `filePath` has a `.exe` or `.com` extension.
 * @param {unknown} filePath
 * @returns {boolean}
 */
export function isWindowsNativeExecutable(filePath) {
  return typeof filePath === "string" && /\.(?:exe|com)$/i.test(filePath);
}

/**
 * Returns `true` when `filePath` is a JavaScript module/script (`.js`, `.mjs`, `.cjs`).
 * @param {unknown} filePath
 * @returns {boolean}
 */
export function isNodeScriptFile(filePath) {
  return typeof filePath === "string" && /\.(?:m|c)?js$/i.test(filePath);
}

/**
 * Case-insensitive environment lookup on `win32`, exact lookup on POSIX.
 * @param {Record<string, string | undefined> | NodeJS.ProcessEnv | null | undefined} env
 * @param {string} name
 * @param {string} [platform]
 * @returns {string | undefined}
 */
export function lookupEnvValue(env, name, platform = process.platform) {
  if (!env || typeof env !== "object") {
    return undefined;
  }
  if (Object.hasOwn(env, name)) {
    return env[name];
  }
  if (platform === "win32") {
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
 * Parses a standard npm/pnpm/yarn Windows `.cmd` shim (<= 16 KB) referencing
 * `%dp0%` or `%~dp0` and resolves its underlying `.js`/`.mjs`/`.cjs` entrypoint.
 * Returns `null` if the file is missing, oversized, non-Node, or its target script does not exist.
 * @param {string} shimPath
 * @returns {string | null}
 */
export function parseNpmCmdShimTarget(shimPath) {
  if (!shimPath || typeof shimPath !== "string") {
    return null;
  }
  let stat;
  try {
    stat = fs.statSync(shimPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CMD_SHIM_BYTES) {
    return null;
  }

  let content;
  try {
    content = fs.readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }

  const shimDir = path.dirname(shimPath);
  const quotedRe = /"%(?:~dp0|dp0%)[/\\]?([^"]+?\.(?:m|c)?js)"/gi;
  const unquotedRe = /(?:^|[\s&|])%(?:~dp0|dp0%)[/\\]?([^\s"'&|]+?\.(?:m|c)?js)(?=$|[\s&|])/gi;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(?:@?REM\b|::|@?ECHO\b)/i.test(line)) {
      continue;
    }

    for (const re of [quotedRe, unquotedRe]) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(line)) !== null) {
        const rawRel = match[1].replace(/\\/g, "/").replace(/^\/+/, "");
        if (!rawRel) {
          continue;
        }
        const resolved = path.resolve(shimDir, rawRel);
        if (isNodeScriptFile(resolved) && isExistingFile(resolved)) {
          return resolved;
        }
      }
    }
  }

  return null;
}

/**
 * Converts a resolved binary or script path into a `shell: false`-safe execution target.
 * Unwraps `.js`/`.mjs`/`.cjs` files and parseable Windows npm `.cmd` shims to `process.execPath`.
 * @param {string} resolvedPath
 * @param {{ platform?: string, adapterName?: string }} [options]
 * @returns {BinaryTargetResult}
 */
export function toExecTarget(resolvedPath, { platform = process.platform, adapterName = "adapter" } = {}) {
  if (typeof resolvedPath !== "string" || resolvedPath.trim().length === 0) {
    return {
      ok: false,
      error: `Empty binary path configured for adapters.${adapterName}.binaryPath.`,
    };
  }
  const trimmed = resolvedPath.trim();

  if (isNodeScriptFile(trimmed)) {
    return {
      ok: true,
      command: process.execPath,
      prefixArgs: [trimmed],
      binaryPath: trimmed,
    };
  }

  if (platform === "win32" && isWindowsBatchShim(trimmed)) {
    const scriptPath = parseNpmCmdShimTarget(trimmed);
    if (scriptPath) {
      return {
        ok: true,
        command: process.execPath,
        prefixArgs: [scriptPath],
        binaryPath: scriptPath,
        shimPath: trimmed,
      };
    }
    return {
      ok: false,
      error: `Windows batch shim "${trimmed}" cannot be executed under shell: false; set adapters.${adapterName}.binaryPath to the underlying .exe or .js entrypoint.`,
    };
  }

  if (platform === "win32" && /\.ps1$/i.test(trimmed)) {
    return {
      ok: false,
      error: `PowerShell script "${trimmed}" cannot be executed under shell: false; set adapters.${adapterName}.binaryPath to the underlying .exe or .js entrypoint.`,
    };
  }

  return {
    ok: true,
    command: trimmed,
    prefixArgs: [],
    binaryPath: trimmed,
  };
}

/**
 * Searches `PATH` synchronously for `binaryName`.
 * On `win32`, prefers native `.exe`/`.com` executables, ignores extensionless POSIX scripts
 * and `.ps1` files, and falls back to parseable npm `.cmd` shims when `allowWinCmdShim` is true.
 * @param {string} binaryName
 * @param {{
 *   env?: Record<string, string | undefined> | NodeJS.ProcessEnv,
 *   platform?: string,
 *   allowWinCmdShim?: boolean,
 * }} [options]
 * @returns {string | null}
 */
export function findBinaryInPathSync(
  binaryName,
  { env = process.env, platform = process.platform, allowWinCmdShim = true } = {}
) {
  const pathVar = lookupEnvValue(env, "PATH", platform) || "";
  if (!pathVar) {
    return null;
  }

  const delimiter = platform === "win32" ? ";" : ":";
  const dirs = pathVar
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);

  if (platform === "win32") {
    for (const dir of dirs) {
      for (const ext of [".exe", ".com"]) {
        const candidate = path.join(dir, `${binaryName}${ext}`);
        if (isExistingFile(candidate)) {
          return candidate;
        }
      }
    }

    if (allowWinCmdShim) {
      for (const dir of dirs) {
        const cmdCandidate = path.join(dir, `${binaryName}.cmd`);
        if (isExistingFile(cmdCandidate) && parseNpmCmdShimTarget(cmdCandidate) !== null) {
          return cmdCandidate;
        }
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Searches `PATH` via control-plane `exec` (`where.exe` on `win32`, `which` on POSIX),
 * falling back to `findBinaryInPathSync` on `ENOENT`.
 * @param {import("../core/types.mjs").AdapterExecFn} exec
 * @param {string} binaryName
 * @param {{
 *   timeoutMs?: number,
 *   env?: Record<string, string | undefined> | NodeJS.ProcessEnv,
 *   platform?: string,
 *   allowWinCmdShim?: boolean,
 * }} [options]
 * @returns {Promise<string | null>}
 */
export async function findBinaryViaExec(
  exec,
  binaryName,
  {
    timeoutMs = DEFAULT_PATH_PROBE_TIMEOUT_MS,
    env = process.env,
    platform = process.platform,
    allowWinCmdShim = true,
  } = {}
) {
  const locator = platform === "win32" ? "where.exe" : "which";
  let result;
  try {
    result = await exec({
      command: locator,
      args: [binaryName],
      timeoutMs,
      logName: "probe-which",
    });
  } catch (err) {
    if (/** @type {any} */ (err)?.code === "ENOENT") {
      return findBinaryInPathSync(binaryName, { env, platform, allowWinCmdShim });
    }
    return null;
  }

  if (!result || result.timedOut || result.exitCode !== 0) {
    return null;
  }

  const lines = String(result.stdoutText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return null;
  }

  if (platform === "win32") {
    const nativeMatch = lines.find((line) => isWindowsNativeExecutable(line));
    if (nativeMatch) {
      return nativeMatch;
    }
    if (allowWinCmdShim) {
      const cmdMatch = lines.find(
        (line) => isWindowsBatchShim(line) && parseNpmCmdShimTarget(line) !== null
      );
      if (cmdMatch) {
        return cmdMatch;
      }
    }
    return null;
  }

  return lines[0];
}

/**
 * Resolves an adapter binary during `probe(exec)` with precedence:
 * `localConfig.adapters.<name>.binaryPath` -> `PATH` -> `fallbackPaths`.
 * @param {{
 *   exec: import("../core/types.mjs").AdapterExecFn,
 *   adapterName: string,
 *   configuredPath?: string | null,
 *   binaryName: string,
 *   fallbackPaths?: string[],
 *   env?: Record<string, string | undefined> | NodeJS.ProcessEnv,
 *   platform?: string,
 *   allowWinCmdShim?: boolean,
 * }} params
 * @returns {Promise<{ ok: true, target: BinaryExecTarget, error?: undefined } | { ok: false, error: string }>}
 */
export async function resolveAdapterBinaryForProbe({
  exec,
  adapterName,
  configuredPath = null,
  binaryName,
  fallbackPaths = [],
  env = process.env,
  platform = process.platform,
  allowWinCmdShim = true,
}) {
  if (typeof configuredPath === "string" && configuredPath.trim().length > 0) {
    const target = toExecTarget(configuredPath.trim(), { platform, adapterName });
    if (!target.ok) {
      return { ok: false, error: target.error };
    }
    return { ok: true, target };
  }

  const fromPath = await findBinaryViaExec(exec, binaryName, {
    env,
    platform,
    allowWinCmdShim,
  });
  if (fromPath) {
    const target = toExecTarget(fromPath, { platform, adapterName });
    if (target.ok) {
      return { ok: true, target };
    }
    return { ok: false, error: target.error };
  }

  for (const candidate of fallbackPaths) {
    if (!isExistingFile(candidate)) {
      continue;
    }
    const target = toExecTarget(candidate, { platform, adapterName });
    if (target.ok) {
      return { ok: true, target };
    }
  }

  return {
    ok: false,
    error: `${binaryName} binary not found in localConfig.adapters.${adapterName}.binaryPath, PATH, or platform fallback locations.`,
  };
}

/**
 * Resolves an adapter binary synchronously during `run(request)` with precedence:
 * `localConfig.adapters.<name>.binaryPath` -> `cachedTarget` -> `PATH` -> `fallbackPaths` -> bare `binaryName`.
 * @param {{
 *   adapterName: string,
 *   configuredPath?: string | null,
 *   cachedTarget?: BinaryExecTarget | null,
 *   binaryName: string,
 *   fallbackPaths?: string[],
 *   env?: Record<string, string | undefined> | NodeJS.ProcessEnv,
 *   platform?: string,
 *   allowWinCmdShim?: boolean,
 * }} params
 * @returns {{ ok: true, target: BinaryExecTarget, error?: undefined } | { ok: false, error: string }}
 */
export function resolveAdapterBinaryForRun({
  adapterName,
  configuredPath = null,
  cachedTarget = null,
  binaryName,
  fallbackPaths = [],
  env = process.env,
  platform = process.platform,
  allowWinCmdShim = true,
}) {
  if (typeof configuredPath === "string" && configuredPath.trim().length > 0) {
    const target = toExecTarget(configuredPath.trim(), { platform, adapterName });
    if (!target.ok) {
      return { ok: false, error: target.error };
    }
    return { ok: true, target };
  }

  if (cachedTarget && cachedTarget.ok) {
    return { ok: true, target: cachedTarget };
  }

  const fromPath = findBinaryInPathSync(binaryName, { env, platform, allowWinCmdShim });
  if (fromPath) {
    const target = toExecTarget(fromPath, { platform, adapterName });
    if (target.ok) {
      return { ok: true, target };
    }
    return { ok: false, error: target.error };
  }

  for (const candidate of fallbackPaths) {
    if (!isExistingFile(candidate)) {
      continue;
    }
    const target = toExecTarget(candidate, { platform, adapterName });
    if (target.ok) {
      return { ok: true, target };
    }
  }

  return {
    ok: true,
    target: {
      ok: true,
      command: binaryName,
      prefixArgs: [],
      binaryPath: binaryName,
    },
  };
}

/**
 * Strips a single outer markdown code fence (```json ... ``` or ``` ... ```).
 * @param {string} text
 * @returns {string}
 */
export function stripJsonFence(text) {
  const trimmed = String(text ?? "").trim();
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/i.exec(trimmed);
  if (match) {
    return match[1].trim();
  }
  return trimmed;
}

/**
 * Scans `text` for balanced JSON object literals while respecting string escapes
 * and recovering from unmatched `{` characters in leading prose.
 * Returns parsed plain objects in document order.
 * @param {string} text
 * @returns {Array<Record<string, any>>}
 */
export function extractBalancedJsonObjects(text) {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }

  /** @type {Array<Record<string, any>>} */
  const objects = [];
  const lastClose = text.lastIndexOf("}");
  if (lastClose === -1) {
    return objects;
  }

  for (let start = 0; start <= lastClose; start += 1) {
    if (text[start] !== "{") {
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let matchedEnd = -1;

    for (let i = start; i <= lastClose; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (isPlainObject(parsed)) {
              objects.push(parsed);
              matchedEnd = i;
            }
          } catch {
            // Recover by letting the outer loop advance past this `{`.
          }
          break;
        }
      }
    }

    if (matchedEnd !== -1) {
      start = matchedEnd;
    }
  }

  return objects;
}

/**
 * Parses the last valid plain JSON object from `stdoutText` (supporting both
 * single-object JSON and multi-line pretty-printed JSON preceded by preamble logs).
 * @param {string} stdoutText
 * @returns {Record<string, any> | null}
 */
export function parseLastJsonObject(stdoutText) {
  const trimmed = typeof stdoutText === "string" ? stdoutText.trim() : "";
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("{")) {
    try {
      const candidate = JSON.parse(trimmed);
      if (isPlainObject(candidate)) {
        return candidate;
      }
    } catch {
      // Fall through to balanced scan for noisy/multi-object output.
    }
  }

  const objects = extractBalancedJsonObjects(trimmed);
  return objects.length > 0 ? objects[objects.length - 1] : null;
}

/**
 * Parses newline-delimited plain JSON objects, skipping non-JSON diagnostic lines.
 * @param {string} stdoutText
 * @returns {Array<Record<string, any>>}
 */
export function parseJsonLines(stdoutText) {
  if (typeof stdoutText !== "string" || stdoutText.length === 0) {
    return [];
  }

  /** @type {Array<Record<string, any>>} */
  const objects = [];
  for (const rawLine of stdoutText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (isPlainObject(parsed)) {
        objects.push(parsed);
      }
    } catch {
      // Ignore non-JSON or truncated diagnostic lines.
    }
  }
  return objects;
}

/**
 * Extracts a single plain JSON object from an adapter text response.
 * Checks direct/outer-fenced JSON first, then all fenced blocks (last to first),
 * then balanced JSON objects (last valid plain object).
 * @param {string} text
 * @returns {{ ok: true, value: Record<string, any>, error?: undefined } | { ok: false, error: string }}
 */
export function extractStructuredJson(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) {
    return { ok: false, error: "Could not extract a valid JSON object from adapter response." };
  }

  const cleaned = stripJsonFence(raw);
  try {
    const direct = JSON.parse(cleaned);
    if (isPlainObject(direct)) {
      return { ok: true, value: direct };
    }
  } catch {
    // Fall through to fenced block scan.
  }

  const fenceRe = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;
  /** @type {string[]} */
  const fencedBlocks = [];
  let match;
  while ((match = fenceRe.exec(raw)) !== null) {
    fencedBlocks.push(match[1].trim());
  }
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(fencedBlocks[i]);
      if (isPlainObject(parsed)) {
        return { ok: true, value: parsed };
      }
    } catch {
      // Try earlier fenced block.
    }
  }

  const objects = extractBalancedJsonObjects(raw);
  if (objects.length > 0) {
    return { ok: true, value: objects[objects.length - 1] };
  }

  return { ok: false, error: "Could not extract a valid JSON object from adapter response." };
}

/**
 * Reads and validates a JSON Schema file and appends deterministic JSON output
 * instructions to `promptText` without mutating either source file.
 * @param {string} promptText
 * @param {string} schemaPath
 * @returns {string}
 */
export function buildPromptWithInjectedSchema(promptText, schemaPath) {
  const rawSchema = fs.readFileSync(schemaPath, "utf8");
  const parsedSchema = JSON.parse(rawSchema);
  if (!isPlainObject(parsedSchema)) {
    throw new Error(`Output JSON Schema at "${schemaPath}" must be a JSON object.`);
  }
  const prettySchema = JSON.stringify(parsedSchema, null, 2);
  return (
    `${String(promptText ?? "").trimEnd()}\n\n` +
    "## Required JSON Output Schema\n\n" +
    "Return ONLY a single valid JSON object matching the JSON Schema below, " +
    "with no surrounding prose or markdown code fences.\n\n" +
    `\`\`\`json\n${prettySchema}\n\`\`\`\n`
  );
}

/**
 * Returns `value` when it is a finite number `>= 0`, or `null` otherwise.
 * @param {unknown} value
 * @returns {number | null}
 */
export function pickNonNegFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Formats a concise, secret-redacted, bounded (<= 500 chars) adapter error message.
 * @param {{
 *   adapterName: string,
 *   status: string,
 *   exitCode?: number | null,
 *   detail?: string | null,
 * }} params
 * @returns {string}
 */
export function buildSafeAdapterError({ adapterName, status, exitCode = null, detail = "" }) {
  const rawDetail = typeof detail === "string" ? detail.trim() : "";
  const redactedDetail = rawDetail ? redact(rawDetail, []).replace(/\s+/g, " ").trim() : "";
  const base = redactedDetail
    ? `${adapterName} (${status}, exit=${exitCode ?? "null"}): ${redactedDetail}`
    : `${adapterName} failed with status "${status}" (exit=${exitCode ?? "null"})`;
  if (base.length <= MAX_SAFE_ERROR_CHARS) {
    return base;
  }
  return `${base.slice(0, MAX_SAFE_ERROR_CHARS - 3)}...`;
}

/**
 * Classifies common CLI failure diagnostics into normalized adapter status codes.
 * Priority: timeout -> explicit terminal quota/billing -> transient rate limit/overload
 * -> remaining RESOURCE_EXHAUSTED/quota -> auth_error -> crash.
 * @param {{
 *   exitCode?: number | null,
 *   timedOut?: boolean,
 *   diagnosticsText?: string,
 *   retryable?: boolean | null,
 * }} [params]
 * @returns {FailureStatus}
 */
export function classifyCommonFailure({
  exitCode = null,
  timedOut = false,
  diagnosticsText = "",
  retryable = null,
} = {}) {
  void exitCode;
  if (timedOut) {
    return "timeout";
  }

  const text = typeof diagnosticsText === "string" ? diagnosticsText : "";
  if (!text.trim()) {
    return "crash";
  }

  if (TIMEOUT_RE.test(text)) {
    return "timeout";
  }

  if (TERMINAL_QUOTA_RE.test(text)) {
    return "quota_exhausted";
  }

  if (RATE_LIMIT_RE.test(text) || ANCHORED_RATE_LIMIT_HTTP_RE.test(text)) {
    return "rate_limited";
  }

  if (
    RESOURCE_EXHAUSTED_RE.test(text) &&
    (retryable === true || /\bper[\s_-]*minute\b|\bretry\b/i.test(text))
  ) {
    return "rate_limited";
  }

  if (REMAINING_QUOTA_RE.test(text)) {
    return "quota_exhausted";
  }

  if (AUTH_RE.test(text) || ANCHORED_AUTH_HTTP_RE.test(text)) {
    return "auth_error";
  }

  return "crash";
}

/**
 * Returns `true` when an invocation was aborted by `signal` or threw an abort error.
 * @param {unknown} err
 * @param {AbortSignal | null | undefined} signal
 * @returns {boolean}
 */
export function isAbortFailure(err, signal) {
  if (signal?.aborted) {
    return true;
  }
  if (err && typeof err === "object") {
    const obj = /** @type {{ name?: unknown, code?: unknown }} */ (err);
    if (obj.name === "AbortError" || obj.code === "ABORT_ERR") {
      return true;
    }
  }
  return false;
}
