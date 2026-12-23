import fs from "node:fs";
import path from "node:path";
import { normalizeUsage } from "../core/usage.mjs";

const DEFAULT_VERSION_TIMEOUT_MS = 10_000;
const DEFAULT_USAGE_TIMEOUT_MS = 15_000;
const DEFAULT_PATH_PROBE_TIMEOUT_MS = 5_000;

function isExistingFile(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return false;
  }
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isWindowsBatchShim(filePath) {
  return /\.(cmd|bat)$/i.test(filePath);
}

function findAgyInPathSync(env = process.env) {
  const pathVar = env.PATH || env.Path || "";
  if (!pathVar) {
    return null;
  }
  const candidates =
    process.platform === "win32" ? ["agy.exe", "agy.com", "agy"] : ["agy"];

  for (const dir of pathVar.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) {
      continue;
    }
    for (const name of candidates) {
      const fullPath = path.join(trimmed, name);
      if (isExistingFile(fullPath) && !isWindowsBatchShim(fullPath)) {
        return fullPath;
      }
    }
  }
  return null;
}

function getLocalAppDataAgyPath(env = process.env) {
  const localAppData = env.LOCALAPPDATA || env.LocalAppData || "";
  if (!localAppData) {
    return null;
  }
  const candidate = path.join(localAppData, "agy", "bin", "agy.exe");
  return isExistingFile(candidate) ? candidate : null;
}

async function findAgyViaExec(exec) {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  let result;
  try {
    result = await exec({
      command: locator,
      args: ["agy"],
      timeoutMs: DEFAULT_PATH_PROBE_TIMEOUT_MS,
      logName: "probe-which",
    });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return findAgyInPathSync();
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

  // Skip .cmd/.bat shims because spawnProcess enforces shell: false.
  const nonBatch = lines.filter((line) => !isWindowsBatchShim(line));
  if (nonBatch.length === 0) {
    return null;
  }

  if (process.platform === "win32") {
    const exeMatch = nonBatch.find((line) => /\.exe$/i.test(line));
    return exeMatch || nonBatch[0];
  }
  return nonBatch[0];
}

function stripJsonFence(text) {
  const trimmed = String(text).trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (match) {
    return match[1].trim();
  }
  return trimmed;
}

function extractAgyErrorJson(stderrText) {
  if (!stderrText || typeof stderrText !== "string") {
    return null;
  }
  const lines = stderrText.split(/\r?\n/);
  let parsed = null;
  for (const line of lines) {
    const idx = line.indexOf("AGY_ERROR:");
    if (idx === -1) {
      continue;
    }
    const jsonPart = line.slice(idx + "AGY_ERROR:".length).trim();
    if (!jsonPart) {
      continue;
    }
    try {
      const obj = JSON.parse(jsonPart);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj;
      }
    } catch {
      // Fall through to regex heuristics when AGY_ERROR payload is malformed.
    }
  }
  return parsed;
}

/**
 * Parses 4-column `agy usage` TSV output:
 * `<family>\t<window>\t<percent>%\t<reset_iso8601>`
 */
export function parseAgyUsageTsv(tsvText) {
  const raw = typeof tsvText === "string" ? tsvText : "";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  const windows = [];
  for (const line of lines) {
    const cols = line.split("\t").map((col) => col.trim());
    if (cols.length < 4) {
      continue;
    }
    const [family, windowName, percentRaw, resetAt] = cols;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(percentRaw);
    if (!pctMatch) {
      continue;
    }
    const percent = Number(pctMatch[1]);
    if (!Number.isFinite(percent)) {
      continue;
    }
    windows.push({
      family,
      window: windowName,
      percent,
      resetAt,
    });
  }

  const zeroWindows = windows.filter((w) => w.percent <= 0);
  const hasZeroQuota = zeroWindows.length > 0;

  let details;
  if (windows.length === 0) {
    details = "No quota windows reported by agy usage.";
  } else {
    const summary = windows
      .map((w) => `${w.family} / ${w.window}: ${w.percent}% (resets ${w.resetAt})`)
      .join("; ");
    details = hasZeroQuota
      ? `WARNING: 0% quota remaining on ${zeroWindows.map((w) => `${w.family} (${w.window})`).join(", ")}. ${summary}`
      : summary;
  }

  return { windows, hasZeroQuota, details };
}

/**
 * Parses `agy --output-format json` stdout into normalized `{ resultText, structuredOutput, usage }`.
 */
export function parseAgyJsonEnvelope(stdoutText, { expectStructured = false } = {}) {
  const raw = typeof stdoutText === "string" ? stdoutText.trim() : "";
  if (!raw) {
    return {
      ok: false,
      envelope: null,
      resultText: "",
      structuredOutput: undefined,
      usage: undefined,
      parseError: "Empty agy stdout; expected JSON envelope.",
    };
  }

  let envelope = null;
  if (raw.startsWith("{")) {
    try {
      const candidate = JSON.parse(raw);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        envelope = candidate;
      }
    } catch {
      envelope = null;
    }
  }

  if (!envelope) {
    const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].startsWith("{")) {
        continue;
      }
      try {
        const candidate = JSON.parse(lines[i]);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          envelope = candidate;
          break;
        }
      } catch {
        // Keep scanning backwards for the final valid JSON object line.
      }
    }
  }

  if (!envelope) {
    return {
      ok: false,
      envelope: null,
      resultText: "",
      structuredOutput: undefined,
      usage: undefined,
      parseError: "Could not find a valid JSON envelope in agy stdout.",
    };
  }

  const resultText = typeof envelope.response === "string" ? envelope.response : "";
  const usage = normalizeUsage(envelope.usage, { defaultEstimated: false }) ?? undefined;

  if (!expectStructured) {
    return {
      ok: true,
      envelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: null,
    };
  }

  if (envelope.status === "ERROR") {
    return {
      ok: false,
      envelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: envelope.error || "agy returned ERROR envelope.",
    };
  }

  if (
    envelope.structured_output !== undefined &&
    envelope.structured_output !== null &&
    typeof envelope.structured_output === "object"
  ) {
    return {
      ok: true,
      envelope,
      resultText,
      structuredOutput: envelope.structured_output,
      usage,
      parseError: null,
    };
  }

  const cleaned = stripJsonFence(resultText);
  if (!cleaned) {
    return {
      ok: false,
      envelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: "Empty response when structured JSON output was expected.",
    };
  }

  try {
    const structuredOutput = JSON.parse(cleaned);
    return {
      ok: true,
      envelope,
      resultText,
      structuredOutput,
      usage,
      parseError: null,
    };
  } catch (err) {
    return {
      ok: false,
      envelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: `Failed to parse structured JSON output: ${err.message}`,
    };
  }
}

/**
 * Classifies an agy CLI failure into normalized adapter status codes.
 */
export function classifyAgyFailure({ exitCode, timedOut = false, stderrText = "", envelope = null } = {}) {
  if (timedOut) {
    return "timeout";
  }

  const agyError = extractAgyErrorJson(stderrText);
  if (agyError) {
    const reason = String(agyError.reason || "").toLowerCase();
    const status = String(agyError.status || "").toUpperCase();

    if (reason === "print_timeout" || status === "DEADLINE_EXCEEDED") {
      return "timeout";
    }
    if (reason === "rate_limited") {
      return "rate_limited";
    }
    if (reason === "quota_exhausted") {
      return "quota_exhausted";
    }
    if (reason === "auth_error" || status === "UNAUTHENTICATED") {
      return "auth_error";
    }
    if (status === "RESOURCE_EXHAUSTED") {
      return agyError.retryable === true ? "rate_limited" : "quota_exhausted";
    }
  }

  if (String(envelope?.finished_reason || "").toLowerCase() === "print_timeout") {
    return "timeout";
  }

  const combined = [
    agyError?.short_error,
    envelope?.error,
    stderrText,
  ]
    .filter((part) => typeof part === "string" && part.length > 0)
    .join("\n");

  if (/\bDEADLINE_EXCEEDED\b|\bprint_timeout\b|print timeout|\btimed\s*out\b|\btimedOut\b/i.test(combined)) {
    return "timeout";
  }
  if (/\b429\b|rate[\s_-]*limit|retry-after|too many requests/i.test(combined)) {
    return "rate_limited";
  }
  if (/\bRESOURCE_EXHAUSTED\b|quota[\s_-]*exceeded|quota[\s_-]*limit|limit reached/i.test(combined)) {
    return "quota_exhausted";
  }
  if (
    /\bUNAUTHENTICATED\b|not authenticated|auth[\s_-]*error|\blogin\b|unauthorized|invalid.{0,20}token|token.{0,20}expired|expired.{0,20}token/i.test(
      combined
    )
  ) {
    return "auth_error";
  }

  void exitCode;
  return "crash";
}

/**
 * Creates the Antigravity CLI (`agy`) adapter bound to workstation `localConfig`.
 */
export function createAgyAdapter(localConfig = {}) {
  let cachedBinaryPath = null;

  function configuredBinaryPath() {
    const candidate = localConfig?.adapters?.agy?.binaryPath;
    return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : null;
  }

  async function resolveBinaryForProbe(exec) {
    const configured = configuredBinaryPath();
    if (configured) {
      return configured;
    }

    const fromPath = await findAgyViaExec(exec);
    if (fromPath) {
      return fromPath;
    }

    const fromLocalAppData = getLocalAppDataAgyPath();
    if (fromLocalAppData) {
      return fromLocalAppData;
    }

    return null;
  }

  function resolveBinaryForRun(request) {
    if (request?.sandboxed === true) {
      const fromRequest =
        typeof request.containerBinaryPath === "string" && request.containerBinaryPath.trim().length > 0
          ? request.containerBinaryPath.trim()
          : null;
      if (fromRequest) {
        return fromRequest;
      }
      const fromLocal = localConfig?.adapters?.agy?.containerBinaryPath;
      if (typeof fromLocal === "string" && fromLocal.trim().length > 0) {
        return fromLocal.trim();
      }
      return "agy";
    }
    const configured = configuredBinaryPath();
    if (configured) {
      return configured;
    }
    if (cachedBinaryPath) {
      return cachedBinaryPath;
    }
    return findAgyInPathSync() || getLocalAppDataAgyPath() || "agy";
  }

  return {
    name: "agy",
    supportsContainerSandbox: true,

    requiredEnvVars() {
      return { passthrough: ["AGY_ACCOUNT"], secret: [] };
    },

    async probe(exec) {
      if (typeof exec !== "function") {
        throw new TypeError("agy.probe(exec) requires a control-plane exec function.");
      }

      const binaryPath = await resolveBinaryForProbe(exec);
      if (!binaryPath) {
        return {
          ok: false,
          version: "",
          binaryPath: "",
          details: "agy binary not found in localConfig.adapters.agy.binaryPath, PATH, or %LOCALAPPDATA%\\agy\\bin\\agy.exe.",
        };
      }

      let versionRes;
      try {
        versionRes = await exec({
          command: binaryPath,
          args: ["--version"],
          timeoutMs: DEFAULT_VERSION_TIMEOUT_MS,
          logName: "probe-version",
        });
      } catch (err) {
        return {
          ok: false,
          version: "",
          binaryPath,
          details: `Failed to execute agy --version: ${err.message}`,
        };
      }

      if (!versionRes || versionRes.timedOut || versionRes.exitCode !== 0) {
        return {
          ok: false,
          version: "",
          binaryPath,
          details: `agy --version failed (exit=${versionRes?.exitCode ?? "null"}, timedOut=${Boolean(versionRes?.timedOut)}): ${(versionRes?.stderrText || versionRes?.stdoutText || "").trim()}`,
        };
      }

      const version =
        String(versionRes.stdoutText || "")
          .trim()
          .split(/\r?\n/)[0]
          ?.trim() || "unknown";

      let usageRes;
      try {
        usageRes = await exec({
          command: binaryPath,
          args: ["usage"],
          timeoutMs: DEFAULT_USAGE_TIMEOUT_MS,
          logName: "probe-usage",
        });
      } catch (err) {
        return {
          ok: false,
          version,
          binaryPath,
          details: `Failed to execute agy usage: ${err.message}`,
        };
      }

      if (!usageRes || usageRes.timedOut || usageRes.exitCode !== 0) {
        return {
          ok: false,
          version,
          binaryPath,
          details: `agy usage failed (exit=${usageRes?.exitCode ?? "null"}, timedOut=${Boolean(usageRes?.timedOut)}): ${(usageRes?.stderrText || usageRes?.stdoutText || "").trim()}`,
        };
      }

      cachedBinaryPath = binaryPath;
      const parsedUsage = parseAgyUsageTsv(usageRes.stdoutText);
      return {
        ok: true,
        version,
        binaryPath,
        details: parsedUsage.details,
      };
    },

    async run(request) {
      if (!request || typeof request !== "object") {
        throw new TypeError("agy.run(request) requires a request object.");
      }
      const {
        role,
        promptFile,
        permissionMode,
        outputSchemaPath,
        model = localConfig?.model ?? null,
        effort = localConfig?.effort ?? null,
        timeoutMs,
        exec,
      } = request;

      if (typeof exec !== "function") {
        throw new TypeError("agy.run(request) requires a control-plane exec function.");
      }
      if (typeof promptFile !== "string" || promptFile.length === 0) {
        throw new TypeError("agy.run(request) requires a non-empty promptFile path.");
      }
      if (permissionMode !== "read_only" && permissionMode !== "workspace_write") {
        throw new Error(`Unsupported permissionMode "${permissionMode}". Expected "read_only" or "workspace_write".`);
      }

      const printTimeoutSec = Math.max(10, Math.floor((Number(timeoutMs) || 60_000) / 1000) - 10);
      const promptDir = promptFile.startsWith("/")
        ? path.posix.dirname(promptFile)
        : path.dirname(promptFile);
      const args = [
        "--add-dir",
        promptDir,
        `--print=Follow every instruction in the file: ${promptFile}`,
        "--output-format",
        "json",
        "--print-timeout",
        `${printTimeoutSec}s`,
      ];

      if (permissionMode === "read_only") {
        // Keep slash commands enabled in plan mode so --mode plan remains effective.
        args.push("--mode", "plan", "--sandbox");
      } else {
        args.push("--mode", "accept-edits");
        if (request.disableInnerSandbox !== true) {
          args.push("--sandbox");
        }
        args.push("--disable-slash-commands");
      }

      if (typeof outputSchemaPath === "string" && outputSchemaPath.length > 0) {
        args.push("--json-schema", outputSchemaPath);
      }
      if (typeof model === "string" && model.trim().length > 0) {
        args.push("--model", model.trim());
      }
      if (typeof effort === "string" && effort.trim().length > 0) {
        args.push("--effort", effort.trim());
      }

      const binaryPath = resolveBinaryForRun(request);
      const startedAt = Date.now();
      let execResult;
      try {
        execResult = await exec({
          command: binaryPath,
          args,
          timeoutMs,
          logName: role || "agy",
        });
      } catch (err) {
        return {
          status: "crash",
          exitCode: null,
          durationMs: Date.now() - startedAt,
          resultText: "",
          error: err.message,
        };
      }

      if (execResult?.aborted) {
        return {
          status: "aborted",
          exitCode: null,
          durationMs: execResult.durationMs ?? Date.now() - startedAt,
          resultText: "",
          error: "Invocation aborted by control plane",
        };
      }

      const parsed = parseAgyJsonEnvelope(execResult.stdoutText, {
        expectStructured: Boolean(outputSchemaPath),
      });

      const baseOutput = {
        exitCode: execResult.exitCode,
        durationMs: execResult.durationMs,
        resultText: parsed.resultText,
        ...(parsed.structuredOutput !== undefined ? { structuredOutput: parsed.structuredOutput } : {}),
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      };

      if (
        execResult.timedOut ||
        execResult.exitCode !== 0 ||
        parsed.envelope?.status === "ERROR"
      ) {
        return {
          ...baseOutput,
          status: classifyAgyFailure({
            exitCode: execResult.exitCode,
            timedOut: execResult.timedOut,
            stderrText: execResult.stderrText,
            envelope: parsed.envelope,
          }),
        };
      }

      if (!parsed.ok || (parsed.structuredOutput === undefined && parsed.resultText.trim().length === 0)) {
        return {
          ...baseOutput,
          status: "crash",
        };
      }

      return {
        ...baseOutput,
        status: "ok",
      };
    },
  };
}
