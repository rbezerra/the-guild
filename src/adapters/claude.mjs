// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeUsage } from "../core/usage.mjs";
import {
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
 * Extracts diagnostic text from a Claude Code CLI JSON envelope and stderr.
 * @param {Record<string, any> | null} envelope
 * @param {string} stderrText
 * @returns {string}
 */
function extractClaudeDiagnosticText(envelope, stderrText) {
  /** @type {string[]} */
  const parts = [];

  if (isPlainObject(envelope)) {
    if (typeof envelope.subtype === "string" && envelope.subtype.trim().length > 0) {
      parts.push(envelope.subtype.trim());
    }
    if (typeof envelope.error === "string" && envelope.error.trim().length > 0) {
      parts.push(envelope.error.trim());
    } else if (isPlainObject(envelope.error)) {
      if (typeof envelope.error.type === "string" && envelope.error.type.trim().length > 0) {
        parts.push(envelope.error.type.trim());
      }
      if (typeof envelope.error.message === "string" && envelope.error.message.trim().length > 0) {
        parts.push(envelope.error.message.trim());
      }
      if (typeof envelope.error.code === "number" || typeof envelope.error.code === "string") {
        parts.push(`code ${envelope.error.code}`);
      }
    }
    if (envelope.is_error === true && typeof envelope.result === "string" && envelope.result.trim().length > 0) {
      parts.push(envelope.result.trim());
    }
    if (Array.isArray(envelope.errors)) {
      for (const item of envelope.errors) {
        if (typeof item === "string" && item.trim().length > 0) {
          parts.push(item.trim());
        } else if (isPlainObject(item) && typeof item.message === "string" && item.message.trim().length > 0) {
          parts.push(item.message.trim());
        }
      }
    }
  }

  if (typeof stderrText === "string" && stderrText.trim().length > 0) {
    parts.push(stderrText.trim());
  }

  return parts.join("\n");
}

/**
 * Parses `claude -p --output-format json` stdout into normalized
 * `{ ok, envelope, resultText, structuredOutput, usage, parseError }`.
 * Accepts both single-object envelopes and JSON arrays of events (selecting the last `type === "result"` event).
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
export function parseClaudeJsonEnvelope(stdoutText, { expectStructured = false } = {}) {
  const raw = typeof stdoutText === "string" ? stdoutText.trim() : "";
  if (!raw) {
    return {
      ok: false,
      envelope: null,
      resultText: "",
      structuredOutput: undefined,
      usage: undefined,
      parseError: "Empty claude stdout; expected JSON envelope.",
    };
  }

  /** @type {Record<string, any> | null} */
  let envelope = null;
  if (raw.startsWith("[")) {
    try {
      const parsedArray = JSON.parse(raw);
      if (Array.isArray(parsedArray)) {
        for (let i = parsedArray.length - 1; i >= 0; i -= 1) {
          const item = parsedArray[i];
          if (isPlainObject(item) && item.type === "result") {
            envelope = item;
            break;
          }
        }
        if (!envelope) {
          for (let i = parsedArray.length - 1; i >= 0; i -= 1) {
            if (isPlainObject(parsedArray[i])) {
              envelope = parsedArray[i];
              break;
            }
          }
        }
      }
    } catch {
      envelope = null;
    }
  }

  if (!envelope) {
    envelope = parseLastJsonObject(raw);
  }

  if (!envelope) {
    return {
      ok: false,
      envelope: null,
      resultText: "",
      structuredOutput: undefined,
      usage: undefined,
      parseError: "Could not find a valid JSON envelope in claude stdout.",
    };
  }

  const resultText = typeof envelope.result === "string" ? envelope.result : "";

  /** @type {import("../core/types.mjs").NormalizedUsage | undefined} */
  let usage;
  if (isPlainObject(envelope.usage)) {
    const u = envelope.usage;
    const rawInput = pickNonNegFinite(u.input_tokens);
    const rawCacheCreate = pickNonNegFinite(u.cache_creation_input_tokens);
    const rawOutput = pickNonNegFinite(u.output_tokens);
    const rawCacheRead = pickNonNegFinite(u.cache_read_input_tokens);
    const rawCost = pickNonNegFinite(envelope.total_cost_usd);

    /** @type {Record<string, number>} */
    const usagePayload = {};
    if (rawInput !== null || rawCacheCreate !== null) {
      usagePayload.inputTokens = (rawInput ?? 0) + (rawCacheCreate ?? 0);
    }
    if (rawOutput !== null) {
      usagePayload.outputTokens = rawOutput;
    }
    if (rawCacheRead !== null) {
      usagePayload.cacheReadTokens = rawCacheRead;
    }
    if (rawCost !== null) {
      usagePayload.costUsd = rawCost;
    }
    usage = normalizeUsage(usagePayload, { defaultEstimated: false }) ?? undefined;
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

  const isEnvelopeError =
    envelope.is_error === true || String(envelope.subtype || "").startsWith("error_");
  if (isEnvelopeError) {
    return {
      ok: false,
      envelope,
      resultText,
      structuredOutput: undefined,
      usage,
      parseError: extractClaudeDiagnosticText(envelope, "") || "claude returned an error envelope.",
    };
  }

  if (isPlainObject(envelope.structured_output)) {
    return {
      ok: true,
      envelope,
      resultText,
      structuredOutput: envelope.structured_output,
      usage,
      parseError: null,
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
 * Classifies a Claude Code CLI failure into normalized adapter status codes.
 * @param {{
 *   exitCode?: number | null,
 *   timedOut?: boolean,
 *   stderrText?: string,
 *   envelope?: Record<string, any> | null,
 * }} [params]
 * @returns {import("./shared.mjs").FailureStatus}
 */
export function classifyClaudeFailure({
  exitCode = null,
  timedOut = false,
  stderrText = "",
  envelope = null,
} = {}) {
  if (timedOut) {
    return "timeout";
  }
  if (isPlainObject(envelope) && envelope.subtype === "error_max_budget_usd") {
    return "quota_exhausted";
  }

  const diagnosticsText = extractClaudeDiagnosticText(envelope, stderrText);
  return classifyCommonFailure({
    exitCode,
    timedOut,
    diagnosticsText,
  });
}

/**
 * Builds platform fallback binary paths for Claude Code CLI.
 * @param {string} platform
 * @param {Record<string, string | undefined> | NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function getClaudeFallbackPaths(platform, env) {
  /** @type {string[]} */
  const paths = [];
  if (platform === "win32") {
    const userProfile = lookupEnvValue(env, "USERPROFILE", platform);
    if (userProfile) {
      paths.push(path.join(userProfile, ".local", "bin", "claude.exe"));
    }
    const localAppData = lookupEnvValue(env, "LOCALAPPDATA", platform);
    if (localAppData) {
      paths.push(path.join(localAppData, "Programs", "claude", "claude.exe"));
    }
    const appData = lookupEnvValue(env, "APPDATA", platform);
    if (appData) {
      paths.push(path.join(appData, "npm", "claude.cmd"));
    }
  } else {
    const home = lookupEnvValue(env, "HOME", platform) || os.homedir();
    if (home) {
      paths.push(path.join(home, ".local", "bin", "claude"));
    }
  }
  return paths;
}

/**
 * Creates the Claude Code CLI (`claude`) adapter bound to workstation `localConfig`.
 * @param {Record<string, any>} [localConfig]
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined> | NodeJS.ProcessEnv,
 * }} [options]
 * @returns {import("../core/types.mjs").AgentAdapter}
 */
export function createClaudeAdapter(localConfig = {}, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  /** @type {import("./shared.mjs").BinaryExecTarget | null} */
  let cachedTarget = null;

  function configuredBinaryPath() {
    const candidate = localConfig?.adapters?.claude?.binaryPath;
    return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : null;
  }

  return {
    name: "claude",

    requiredEnvVars() {
      return {
        passthrough: [
          "CLAUDE_CONFIG_DIR",
          "ANTHROPIC_BASE_URL",
          "CLAUDE_CODE_USE_VERTEX",
          "CLOUD_ML_REGION",
          "ANTHROPIC_VERTEX_PROJECT_ID",
          "GOOGLE_APPLICATION_CREDENTIALS",
        ],
        secret: [
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "CLAUDE_CODE_OAUTH_TOKEN",
        ],
      };
    },

    async probe(exec) {
      if (typeof exec !== "function") {
        throw new TypeError("claude.probe(exec) requires a control-plane exec function.");
      }

      const resolved = await resolveAdapterBinaryForProbe({
        exec,
        adapterName: "claude",
        configuredPath: configuredBinaryPath(),
        binaryName: "claude",
        fallbackPaths: getClaudeFallbackPaths(platform, env),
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
            adapterName: "claude",
            status: "crash",
            detail: `Failed to execute claude --version: ${/** @type {any} */ (err)?.message || String(err)}`,
          }),
        };
      }

      if (!versionRes || versionRes.timedOut || versionRes.exitCode !== 0) {
        return {
          ok: false,
          version: "",
          binaryPath: target.binaryPath,
          details: buildSafeAdapterError({
            adapterName: "claude",
            status: versionRes?.timedOut ? "timeout" : "crash",
            exitCode: versionRes?.exitCode ?? null,
            detail: `claude --version failed: ${(versionRes?.stderrText || versionRes?.stdoutText || "").trim()}`,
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
        lookupEnvValue(env, "ANTHROPIC_API_KEY", platform) ||
          lookupEnvValue(env, "ANTHROPIC_AUTH_TOKEN", platform)
      );
      const hasOAuth = Boolean(lookupEnvValue(env, "CLAUDE_CODE_OAUTH_TOKEN", platform));
      const hasVertex = Boolean(lookupEnvValue(env, "CLAUDE_CODE_USE_VERTEX", platform));
      const hasConfigDir = Boolean(lookupEnvValue(env, "CLAUDE_CONFIG_DIR", platform));

      let authSummary;
      if (hasApiKey) {
        authSummary = "auth=API key/token env";
      } else if (hasOAuth) {
        authSummary = "auth=OAuth token env";
      } else if (hasVertex) {
        authSummary = "auth=Vertex AI env";
      } else if (platform !== "win32" && !hasConfigDir) {
        authSummary =
          "auth=CLI session (note: XDG_CONFIG_HOME is isolated; use ~/.claude, CLAUDE_CONFIG_DIR, or ANTHROPIC_API_KEY)";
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
        throw new TypeError("claude.run(request) requires a request object.");
      }

      const {
        role,
        promptFile,
        permissionMode,
        outputSchemaPath,
        model = null,
        effort = null,
        timeoutMs,
        exec,
        signal = null,
      } = request;

      if (typeof exec !== "function") {
        throw new TypeError("claude.run(request) requires a control-plane exec function.");
      }
      if (typeof promptFile !== "string" || promptFile.length === 0) {
        throw new TypeError("claude.run(request) requires a non-empty promptFile path.");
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

      let promptText;
      try {
        promptText = fs.readFileSync(promptFile, "utf8");
      } catch (err) {
        return {
          status: "crash",
          exitCode: null,
          durationMs: Date.now() - startedAt,
          resultText: "",
          error: buildSafeAdapterError({
            adapterName: "claude",
            status: "crash",
            detail: `Unable to read promptFile "${promptFile}": ${/** @type {any} */ (err)?.message || String(err)}`,
          }),
        };
      }

      /** @type {string | null} */
      let minifiedSchema = null;
      if (typeof outputSchemaPath === "string" && outputSchemaPath.length > 0) {
        try {
          const rawSchema = fs.readFileSync(outputSchemaPath, "utf8");
          const parsedSchema = JSON.parse(rawSchema);
          if (!isPlainObject(parsedSchema)) {
            throw new Error(`Output JSON Schema at "${outputSchemaPath}" must be a JSON object.`);
          }
          minifiedSchema = JSON.stringify(parsedSchema);
        } catch (err) {
          return {
            status: "crash",
            exitCode: null,
            durationMs: Date.now() - startedAt,
            resultText: "",
            error: buildSafeAdapterError({
              adapterName: "claude",
              status: "crash",
              detail: `Invalid outputSchemaPath "${outputSchemaPath}": ${/** @type {any} */ (err)?.message || String(err)}`,
            }),
          };
        }
      }

      const resolved = resolveAdapterBinaryForRun({
        adapterName: "claude",
        configuredPath: configuredBinaryPath(),
        cachedTarget,
        binaryName: "claude",
        fallbackPaths: getClaudeFallbackPaths(platform, env),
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
            adapterName: "claude",
            status: "crash",
            detail: resolved.error,
          }),
        };
      }

      const { target } = resolved;
      const args = ["-p", "--output-format", "json", "--no-session-persistence"];

      const promptDir = path.dirname(promptFile);
      if (promptDir && promptDir.length > 0) {
        args.push("--add-dir", promptDir);
      }

      if (permissionMode === "read_only") {
        args.push("--permission-mode", "plan", "--disallowedTools", "Edit,Write,NotebookEdit,Bash");
      } else {
        args.push("--permission-mode", "acceptEdits", "--disallowedTools", "Bash");
      }

      if (minifiedSchema !== null) {
        args.push("--json-schema", minifiedSchema);
      }
      if (typeof model === "string" && model.trim().length > 0) {
        args.push("--model", model.trim());
      }
      if (typeof effort === "string" && effort.trim().length > 0) {
        args.push("--effort", effort.trim());
      }

      let execResult;
      try {
        execResult = await exec({
          command: target.command,
          args: [...target.prefixArgs, ...args],
          stdinText: promptText,
          timeoutMs,
          logName: role || "claude",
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
            adapterName: "claude",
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

      const parsed = parseClaudeJsonEnvelope(execResult.stdoutText, {
        expectStructured: Boolean(outputSchemaPath),
      });

      const baseOutput = {
        exitCode: execResult.exitCode,
        durationMs: execResult.durationMs,
        resultText: parsed.resultText,
        ...(parsed.structuredOutput !== undefined ? { structuredOutput: parsed.structuredOutput } : {}),
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      };

      const isEnvelopeError =
        parsed.envelope?.is_error === true ||
        String(parsed.envelope?.subtype || "").startsWith("error_");

      if (execResult.timedOut || execResult.exitCode !== 0 || isEnvelopeError) {
        const status = classifyClaudeFailure({
          exitCode: execResult.exitCode,
          timedOut: execResult.timedOut,
          stderrText: execResult.stderrText,
          envelope: parsed.envelope,
        });
        const detail =
          extractClaudeDiagnosticText(parsed.envelope, execResult.stderrText) ||
          parsed.parseError ||
          "";
        return {
          ...baseOutput,
          status,
          error: buildSafeAdapterError({
            adapterName: "claude",
            status,
            exitCode: execResult.exitCode,
            detail,
          }),
        };
      }

      if (!parsed.ok || (parsed.structuredOutput === undefined && parsed.resultText.trim().length === 0)) {
        return {
          ...baseOutput,
          status: "crash",
          error: buildSafeAdapterError({
            adapterName: "claude",
            status: "crash",
            exitCode: execResult.exitCode,
            detail: parsed.parseError || "Empty response from claude CLI.",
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
