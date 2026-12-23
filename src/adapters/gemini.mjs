// @ts-check
import fs from "node:fs";
import path from "node:path";
import { normalizeUsage } from "../core/usage.mjs";
import {
  buildPromptWithInjectedSchema,
  buildSafeAdapterError,
  classifyCommonFailure,
  extractStructuredJson,
  isAbortFailure,
  isPlainObject,
  lookupEnvValue,
  parseLastJsonObject,
  pickNonNegFinite,
  resolveAdapterBinaryForProbe,
  resolveAdapterBinaryForRun,
} from "./shared.mjs";

const DEFAULT_VERSION_TIMEOUT_MS = 10_000;

/**
 * Extracts diagnostic text and optional `retryable` flag from a Gemini CLI JSON envelope and stderr.
 * @param {Record<string, any> | null} envelope
 * @param {string} stderrText
 * @returns {{ text: string, retryable: boolean | null }}
 */
function extractGeminiDiagnostics(envelope, stderrText) {
  /** @type {string[]} */
  const parts = [];
  /** @type {boolean | null} */
  let retryable = null;

  if (isPlainObject(envelope) && envelope.error) {
    const errObj = envelope.error;
    if (typeof errObj === "string" && errObj.trim().length > 0) {
      parts.push(errObj.trim());
    } else if (isPlainObject(errObj)) {
      if (typeof errObj.status === "string" && errObj.status.trim().length > 0) {
        parts.push(errObj.status.trim());
      }
      if (typeof errObj.type === "string" && errObj.type.trim().length > 0) {
        parts.push(errObj.type.trim());
      }
      if (typeof errObj.code === "number" || typeof errObj.code === "string") {
        parts.push(`code ${errObj.code}`);
      }
      if (typeof errObj.message === "string" && errObj.message.trim().length > 0) {
        parts.push(errObj.message.trim());
      }
      if (typeof errObj.retryable === "boolean") {
        retryable = errObj.retryable;
      }
    }
  }

  if (typeof stderrText === "string" && stderrText.trim().length > 0) {
    parts.push(stderrText.trim());
  }

  return {
    text: parts.join("\n"),
    retryable,
  };
}

/**
 * Parses `gemini --output-format json` stdout into normalized
 * `{ ok, envelope, resultText, structuredOutput, usage, parseError }`.
 * Handles pretty-printed multi-line JSON preceded by CLI startup notices and
 * aggregates multi-model token stats without double-counting cached tokens.
 * @param {string} stdoutText
 * @param {{ expectStructured?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   envelope: Record<string, any> | null,
 *   resultText: string,
 *   structuredOutput: Record<string, any> | undefined,
 *   usage: import("../core/types.mjs").NormalizedUsage | undefined,
 *   parseError: string | null,
 * }}
 */
export function parseGeminiJsonEnvelope(stdoutText, { expectStructured = false } = {}) {
  const envelope = parseLastJsonObject(stdoutText);
  if (!envelope) {
    return {
      ok: false,
      envelope: null,
      resultText: "",
      structuredOutput: undefined,
      usage: undefined,
      parseError: "Could not find a valid JSON envelope in gemini stdout.",
    };
  }

  const resultText = typeof envelope.response === "string" ? envelope.response : "";

  /** @type {import("../core/types.mjs").NormalizedUsage | undefined} */
  let usage;
  if (isPlainObject(envelope.stats) && isPlainObject(envelope.stats.models)) {
    let measuredModels = 0;
    let allHaveTotal = true;
    let sumInput = 0;
    let sumOutput = 0;
    let sumThinking = 0;
    let sumCacheRead = 0;
    let sumTotal = 0;

    for (const entry of Object.values(envelope.stats.models)) {
      if (!isPlainObject(entry) || !isPlainObject(entry.tokens)) {
        continue;
      }
      const t = entry.tokens;
      const rawPrompt = pickNonNegFinite(t.prompt ?? t.input);
      const rawCandidates = pickNonNegFinite(t.candidates ?? t.output);
      const rawThoughts = pickNonNegFinite(t.thoughts ?? t.thinking);
      const rawCached = pickNonNegFinite(t.cached ?? t.cacheRead);
      const rawTotal = pickNonNegFinite(t.total ?? t.totalTokens);

      if (
        rawPrompt === null &&
        rawCandidates === null &&
        rawThoughts === null &&
        rawCached === null &&
        rawTotal === null
      ) {
        continue;
      }

      measuredModels += 1;
      const cached = rawCached ?? 0;
      const nonCachedInput = rawPrompt !== null ? Math.max(0, rawPrompt - cached) : 0;

      sumInput += nonCachedInput;
      sumOutput += rawCandidates ?? 0;
      sumThinking += rawThoughts ?? 0;
      sumCacheRead += cached;
      if (rawTotal !== null) {
        sumTotal += rawTotal;
      } else {
        allHaveTotal = false;
      }
    }

    if (measuredModels > 0) {
      const usagePayload = {
        inputTokens: sumInput,
        outputTokens: sumOutput,
        thinkingTokens: sumThinking,
        cacheReadTokens: sumCacheRead,
        ...(allHaveTotal ? { totalTokens: sumTotal } : {}),
      };
      usage = normalizeUsage(usagePayload, { defaultEstimated: false }) ?? undefined;
    }
  }

  if (!usage && isPlainObject(envelope.usage)) {
    usage = normalizeUsage(envelope.usage, { defaultEstimated: false }) ?? undefined;
  }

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

  if (envelope.error) {
    const diag = extractGeminiDiagnostics(envelope, "");
    return {
      ok: false,
      envelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: diag.text || "gemini returned an error envelope.",
    };
  }

  const extracted = extractStructuredJson(resultText);
  if (!extracted.ok) {
    return {
      ok: false,
      envelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: extracted.error,
    };
  }

  return {
    ok: true,
    envelope,
    resultText,
    structuredOutput: extracted.value,
    usage,
    parseError: null,
  };
}

/**
 * Classifies a Gemini CLI failure into normalized adapter status codes.
 * @param {{
 *   exitCode?: number | null,
 *   timedOut?: boolean,
 *   stderrText?: string,
 *   envelope?: Record<string, any> | null,
 * }} [params]
 * @returns {import("./shared.mjs").FailureStatus}
 */
export function classifyGeminiFailure({
  exitCode = null,
  timedOut = false,
  stderrText = "",
  envelope = null,
} = {}) {
  const diag = extractGeminiDiagnostics(envelope, stderrText);
  return classifyCommonFailure({
    exitCode,
    timedOut,
    diagnosticsText: diag.text,
    retryable: diag.retryable,
  });
}

/**
 * Builds platform fallback binary paths for Google Gemini CLI.
 * @param {string} platform
 * @param {Record<string, string | undefined> | NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function getGeminiFallbackPaths(platform, env) {
  /** @type {string[]} */
  const paths = [];
  if (platform === "win32") {
    const appData = lookupEnvValue(env, "APPDATA", platform);
    if (appData) {
      paths.push(path.join(appData, "npm", "gemini.cmd"));
    }
  }
  return paths;
}

/**
 * Creates the Google Gemini CLI (`gemini`) adapter bound to workstation `localConfig`.
 * @param {Record<string, any>} [localConfig]
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined> | NodeJS.ProcessEnv,
 * }} [options]
 * @returns {import("../core/types.mjs").AgentAdapter}
 */
export function createGeminiAdapter(localConfig = {}, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  /** @type {import("./shared.mjs").BinaryExecTarget | null} */
  let cachedTarget = null;

  function configuredBinaryPath() {
    const candidate = localConfig?.adapters?.gemini?.binaryPath;
    return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : null;
  }

  return {
    name: "gemini",

    requiredEnvVars() {
      return {
        passthrough: [
          "GOOGLE_CLOUD_PROJECT",
          "GOOGLE_CLOUD_LOCATION",
          "GOOGLE_GENAI_USE_VERTEXAI",
          "GOOGLE_APPLICATION_CREDENTIALS",
          "GEMINI_CLI_HOME",
        ],
        secret: [
          "GEMINI_API_KEY",
          "GOOGLE_API_KEY",
        ],
      };
    },

    async probe(exec) {
      if (typeof exec !== "function") {
        throw new TypeError("gemini.probe(exec) requires a control-plane exec function.");
      }

      const resolved = await resolveAdapterBinaryForProbe({
        exec,
        adapterName: "gemini",
        configuredPath: configuredBinaryPath(),
        binaryName: "gemini",
        fallbackPaths: getGeminiFallbackPaths(platform, env),
        env,
        platform,
      });

      if (!resolved.ok) {
        return {
          ok: false,
          version: "",
          binaryPath: "",
          details: resolved.error,
        };
      }

      const { target } = resolved;
      let versionRes;
      try {
        versionRes = await exec({
          command: target.command,
          args: [...target.prefixArgs, "--version"],
          timeoutMs: DEFAULT_VERSION_TIMEOUT_MS,
          logName: "probe-version",
        });
      } catch (err) {
        return {
          ok: false,
          version: "",
          binaryPath: target.binaryPath,
          details: buildSafeAdapterError({
            adapterName: "gemini",
            status: "crash",
            detail: `Failed to execute gemini --version: ${/** @type {any} */ (err)?.message || String(err)}`,
          }),
        };
      }

      if (!versionRes || versionRes.timedOut || versionRes.exitCode !== 0) {
        return {
          ok: false,
          version: "",
          binaryPath: target.binaryPath,
          details: buildSafeAdapterError({
            adapterName: "gemini",
            status: versionRes?.timedOut ? "timeout" : "crash",
            exitCode: versionRes?.exitCode ?? null,
            detail: `gemini --version failed: ${(versionRes?.stderrText || versionRes?.stdoutText || "").trim()}`,
          }),
        };
      }

      const version =
        String(versionRes.stdoutText || "")
          .trim()
          .split(/\r?\n/)[0]
          ?.trim() || "unknown";

      cachedTarget = target;

      const hasApiKey = Boolean(
        lookupEnvValue(env, "GEMINI_API_KEY", platform) ||
          lookupEnvValue(env, "GOOGLE_API_KEY", platform)
      );
      const hasExplicitCredsOrHome = Boolean(
        lookupEnvValue(env, "GOOGLE_APPLICATION_CREDENTIALS", platform) ||
          lookupEnvValue(env, "GEMINI_CLI_HOME", platform)
      );

      let authSummary;
      if (hasApiKey) {
        authSummary = "auth=API key env";
      } else if (hasExplicitCredsOrHome) {
        authSummary = "auth=credentials/GEMINI_CLI_HOME env";
      } else if (platform !== "win32") {
        authSummary =
          "auth=CLI session (note: XDG_CONFIG_HOME is isolated on POSIX; set GEMINI_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, or GEMINI_CLI_HOME if ADC lives under $XDG_CONFIG_HOME)";
      } else {
        authSummary = "auth=CLI session";
      }

      const targetSummary = target.shimPath
        ? `binary=${target.binaryPath} (unwrapped from ${target.shimPath})`
        : `binary=${target.binaryPath}`;

      return {
        ok: true,
        version,
        binaryPath: target.binaryPath,
        details: `${targetSummary}; ${authSummary}`,
      };
    },

    async run(request) {
      if (!request || typeof request !== "object") {
        throw new TypeError("gemini.run(request) requires a request object.");
      }

      const {
        role,
        promptFile,
        permissionMode,
        outputSchemaPath,
        model = null,
        timeoutMs,
        exec,
        signal = null,
      } = request;

      if (typeof exec !== "function") {
        throw new TypeError("gemini.run(request) requires a control-plane exec function.");
      }
      if (typeof promptFile !== "string" || promptFile.length === 0) {
        throw new TypeError("gemini.run(request) requires a non-empty promptFile path.");
      }
      if (permissionMode !== "read_only" && permissionMode !== "workspace_write") {
        throw new Error(
          `Unsupported permissionMode "${permissionMode}". Expected "read_only" or "workspace_write".`
        );
      }

      if (signal?.aborted) {
        return {
          status: "aborted",
          exitCode: null,
          durationMs: 0,
          resultText: "",
          error: "Invocation aborted by control plane",
        };
      }

      const startedAt = Date.now();

      let stdinText;
      try {
        const promptText = fs.readFileSync(promptFile, "utf8");
        stdinText =
          typeof outputSchemaPath === "string" && outputSchemaPath.length > 0
            ? buildPromptWithInjectedSchema(promptText, outputSchemaPath)
            : promptText;
      } catch (err) {
        return {
          status: "crash",
          exitCode: null,
          durationMs: Date.now() - startedAt,
          resultText: "",
          error: buildSafeAdapterError({
            adapterName: "gemini",
            status: "crash",
            detail: `Unable to prepare prompt input: ${/** @type {any} */ (err)?.message || String(err)}`,
          }),
        };
      }

      const resolved = resolveAdapterBinaryForRun({
        adapterName: "gemini",
        configuredPath: configuredBinaryPath(),
        cachedTarget,
        binaryName: "gemini",
        fallbackPaths: getGeminiFallbackPaths(platform, env),
        env,
        platform,
      });
      if (!resolved.ok) {
        return {
          status: "crash",
          exitCode: null,
          durationMs: Date.now() - startedAt,
          resultText: "",
          error: buildSafeAdapterError({
            adapterName: "gemini",
            status: "crash",
            detail: resolved.error,
          }),
        };
      }

      const { target } = resolved;
      const args = ["--output-format", "json"];

      const promptDir = path.dirname(promptFile);
      if (promptDir && promptDir.length > 0) {
        args.push("--include-directories", promptDir);
      }

      args.push("--approval-mode", permissionMode === "read_only" ? "plan" : "auto_edit");

      if (typeof model === "string" && model.trim().length > 0) {
        args.push("--model", model.trim());
      }
      // `effort` is intentionally ignored: Gemini CLI does not expose a universal --effort flag.

      let execResult;
      try {
        execResult = await exec({
          command: target.command,
          args: [...target.prefixArgs, ...args],
          stdinText,
          timeoutMs,
          logName: role || "gemini",
          signal: signal ?? null,
        });
      } catch (err) {
        if (isAbortFailure(err, signal)) {
          return {
            status: "aborted",
            exitCode: null,
            durationMs: Date.now() - startedAt,
            resultText: "",
            error: "Invocation aborted by control plane",
          };
        }
        return {
          status: "crash",
          exitCode: null,
          durationMs: Date.now() - startedAt,
          resultText: "",
          error: buildSafeAdapterError({
            adapterName: "gemini",
            status: "crash",
            detail: /** @type {any} */ (err)?.message || String(err),
          }),
        };
      }

      if (signal?.aborted || execResult?.aborted) {
        return {
          status: "aborted",
          exitCode: null,
          durationMs: execResult?.durationMs ?? Date.now() - startedAt,
          resultText: "",
          error: "Invocation aborted by control plane",
        };
      }

      const parsed = parseGeminiJsonEnvelope(execResult.stdoutText, {
        expectStructured: Boolean(outputSchemaPath),
      });

      const baseOutput = {
        exitCode: execResult.exitCode,
        durationMs: execResult.durationMs,
        resultText: parsed.resultText,
        ...(parsed.structuredOutput !== undefined ? { structuredOutput: parsed.structuredOutput } : {}),
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      };

      if (execResult.timedOut || execResult.exitCode !== 0 || Boolean(parsed.envelope?.error)) {
        const status = classifyGeminiFailure({
          exitCode: execResult.exitCode,
          timedOut: execResult.timedOut,
          stderrText: execResult.stderrText,
          envelope: parsed.envelope,
        });
        const diag = extractGeminiDiagnostics(parsed.envelope, execResult.stderrText);
        return {
          ...baseOutput,
          status,
          error: buildSafeAdapterError({
            adapterName: "gemini",
            status,
            exitCode: execResult.exitCode,
            detail: diag.text || parsed.parseError || "",
          }),
        };
      }

      if (!parsed.ok || (parsed.structuredOutput === undefined && parsed.resultText.trim().length === 0)) {
        return {
          ...baseOutput,
          status: "crash",
          error: buildSafeAdapterError({
            adapterName: "gemini",
            status: "crash",
            exitCode: execResult.exitCode,
            detail: parsed.parseError || "Empty response from gemini CLI.",
          }),
        };
      }

      return {
        ...baseOutput,
        status: "ok",
      };
    },
  };
}
