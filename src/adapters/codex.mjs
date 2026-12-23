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
  parseJsonLines,
  pickNonNegFinite,
  resolveAdapterBinaryForProbe,
  resolveAdapterBinaryForRun,
} from "./shared.mjs";

const DEFAULT_VERSION_TIMEOUT_MS = 10_000;

/**
 * Extracts text content from a Codex `agent_message` item.
 * @param {Record<string, any>} item
 * @returns {string}
 */
function extractAgentMessageText(item) {
  if (typeof item.text === "string") {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    /** @type {string[]} */
    const chunks = [];
    for (const part of item.content) {
      if (typeof part === "string") {
        chunks.push(part);
      } else if (isPlainObject(part) && typeof part.text === "string") {
        chunks.push(part.text);
      }
    }
    return chunks.join("");
  }
  return "";
}

/**
 * Extracts a diagnostic message string from a Codex `turn.failed` or `error` event.
 * @param {Record<string, any>} event
 * @returns {string}
 */
function extractCodexEventErrorText(event) {
  /** @type {string[]} */
  const parts = [];
  if (typeof event.message === "string" && event.message.trim().length > 0) {
    parts.push(event.message.trim());
  }
  if (typeof event.error === "string" && event.error.trim().length > 0) {
    parts.push(event.error.trim());
  } else if (isPlainObject(event.error)) {
    if (typeof event.error.type === "string" && event.error.type.trim().length > 0) {
      parts.push(event.error.type.trim());
    }
    if (typeof event.error.code === "string" || typeof event.error.code === "number") {
      parts.push(`code ${event.error.code}`);
    }
    if (typeof event.error.message === "string" && event.error.message.trim().length > 0) {
      parts.push(event.error.message.trim());
    }
  }
  return parts.join(" ").trim();
}

/**
 * Parses `codex exec --json` JSONL output into normalized agent text,
 * structured output, non-double-counted multi-turn usage, and lifecycle flags.
 * @param {string} stdoutText
 * @param {{ expectStructured?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   events: Array<Record<string, any>>,
 *   resultText: string,
 *   structuredOutput: Record<string, any> | undefined,
 *   usage: import("../core/types.mjs").NormalizedUsage | undefined,
 *   hasTurnCompleted: boolean,
 *   hasTurnFailed: boolean,
 *   turnFailedMessages: string[],
 *   errorEvents: string[],
 *   parseError: string | null,
 * }}
 */
export function parseCodexJsonlOutput(stdoutText, { expectStructured = false } = {}) {
  const events = parseJsonLines(stdoutText);
  if (events.length === 0) {
    return {
      ok: false,
      events: [],
      resultText: "",
      structuredOutput: undefined,
      usage: undefined,
      hasTurnCompleted: false,
      hasTurnFailed: false,
      turnFailedMessages: [],
      errorEvents: [],
      parseError: "No valid JSONL events found in codex stdout.",
    };
  }

  let resultText = "";
  let hasTurnCompleted = false;
  let hasTurnFailed = false;
  /** @type {string[]} */
  const turnFailedMessages = [];
  /** @type {string[]} */
  const errorEvents = [];

  let hasAnyMetric = false;
  let sumInput = 0;
  let sumOutput = 0;
  let sumThinking = 0;
  let sumCacheRead = 0;
  let sumTotal = 0;

  for (const event of events) {
    const type = event.type;
    if (type === "item.completed" && isPlainObject(event.item) && event.item.type === "agent_message") {
      const text = extractAgentMessageText(event.item);
      if (text.trim().length > 0) {
        resultText = text;
      }
    } else if (type === "turn.completed") {
      hasTurnCompleted = true;
      if (isPlainObject(event.usage)) {
        const u = event.usage;
        const rawInput = pickNonNegFinite(u.input_tokens);
        const rawCached = pickNonNegFinite(u.cached_input_tokens ?? u.cache_read_tokens);
        const rawOutput = pickNonNegFinite(u.output_tokens);
        const rawReasoning = pickNonNegFinite(u.reasoning_output_tokens ?? u.thinking_tokens);
        const rawTotal = pickNonNegFinite(u.total_tokens);

        if (
          rawInput !== null ||
          rawCached !== null ||
          rawOutput !== null ||
          rawReasoning !== null ||
          rawTotal !== null
        ) {
          hasAnyMetric = true;
          const cached = rawCached ?? 0;
          const nonCachedInput = rawInput !== null ? Math.max(0, rawInput - cached) : 0;
          const reasoning = rawReasoning ?? 0;
          const nonReasoningOutput = rawOutput !== null ? Math.max(0, rawOutput - reasoning) : 0;
          const turnTotal =
            rawTotal ?? (nonCachedInput + cached + nonReasoningOutput + reasoning);

          sumInput += nonCachedInput;
          sumOutput += nonReasoningOutput;
          sumThinking += reasoning;
          sumCacheRead += cached;
          sumTotal += turnTotal;
        }
      }
    } else if (type === "turn.failed") {
      hasTurnFailed = true;
      const msg = extractCodexEventErrorText(event);
      if (msg) {
        turnFailedMessages.push(msg);
      }
    } else if (type === "error") {
      const msg = extractCodexEventErrorText(event);
      errorEvents.push(msg || "codex stream error");
    }
  }

  /** @type {import("../core/types.mjs").NormalizedUsage | undefined} */
  const usage = hasAnyMetric
    ? normalizeUsage(
        {
          inputTokens: sumInput,
          outputTokens: sumOutput,
          thinkingTokens: sumThinking,
          cacheReadTokens: sumCacheRead,
          totalTokens: sumTotal,
        },
        { defaultEstimated: false }
      ) ?? undefined
    : undefined;

  if (!expectStructured) {
    return {
      ok: true,
      events,
      resultText,
      structuredOutput: undefined,
      usage,
      hasTurnCompleted,
      hasTurnFailed,
      turnFailedMessages,
      errorEvents,
      parseError: null,
    };
  }

  if (hasTurnFailed || (errorEvents.length > 0 && !hasTurnCompleted)) {
    return {
      ok: false,
      events,
      resultText,
      structuredOutput: undefined,
      usage,
      hasTurnCompleted,
      hasTurnFailed,
      turnFailedMessages,
      errorEvents,
      parseError: [...turnFailedMessages, ...errorEvents].join("; ") || "codex turn failed.",
    };
  }

  const extracted = extractStructuredJson(resultText);
  if (!extracted.ok) {
    return {
      ok: false,
      events,
      resultText,
      structuredOutput: undefined,
      usage,
      hasTurnCompleted,
      hasTurnFailed,
      turnFailedMessages,
      errorEvents,
      parseError: extracted.error,
    };
  }

  return {
    ok: true,
    events,
    resultText,
    structuredOutput: extracted.value,
    usage,
    hasTurnCompleted,
    hasTurnFailed,
    turnFailedMessages,
    errorEvents,
    parseError: null,
  };
}

/**
 * Classifies a Codex CLI failure into normalized adapter status codes.
 * @param {{
 *   exitCode?: number | null,
 *   timedOut?: boolean,
 *   stderrText?: string,
 *   errorMessages?: string[],
 * }} [params]
 * @returns {import("./shared.mjs").FailureStatus}
 */
export function classifyCodexFailure({
  exitCode = null,
  timedOut = false,
  stderrText = "",
  errorMessages = [],
} = {}) {
  const parts = [
    ...(Array.isArray(errorMessages) ? errorMessages : []),
    typeof stderrText === "string" ? stderrText : "",
  ]
    .map((part) => String(part || "").trim())
    .filter(Boolean);

  return classifyCommonFailure({
    exitCode,
    timedOut,
    diagnosticsText: parts.join("\n"),
  });
}

/**
 * Builds platform fallback binary paths for OpenAI Codex CLI.
 * @param {string} platform
 * @param {Record<string, string | undefined> | NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function getCodexFallbackPaths(platform, env) {
  /** @type {string[]} */
  const paths = [];
  if (platform === "win32") {
    const appData = lookupEnvValue(env, "APPDATA", platform);
    if (appData) {
      paths.push(path.join(appData, "npm", "codex.cmd"));
    }
  }
  return paths;
}

/**
 * Creates the OpenAI Codex CLI (`codex`) adapter bound to workstation `localConfig`.
 * @param {Record<string, any>} [localConfig]
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined> | NodeJS.ProcessEnv,
 * }} [options]
 * @returns {import("../core/types.mjs").AgentAdapter}
 */
export function createCodexAdapter(localConfig = {}, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  /** @type {import("./shared.mjs").BinaryExecTarget | null} */
  let cachedTarget = null;

  function configuredBinaryPath() {
    const candidate = localConfig?.adapters?.codex?.binaryPath;
    return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : null;
  }

  return {
    name: "codex",

    requiredEnvVars() {
      return {
        passthrough: [
          "CODEX_HOME",
          "OPENAI_BASE_URL",
          "OPENAI_ORG_ID",
          "OPENAI_PROJECT_ID",
        ],
        secret: [
          "OPENAI_API_KEY",
          "CODEX_API_KEY",
        ],
      };
    },

    async probe(exec) {
      if (typeof exec !== "function") {
        throw new TypeError("codex.probe(exec) requires a control-plane exec function.");
      }

      const resolved = await resolveAdapterBinaryForProbe({
        exec,
        adapterName: "codex",
        configuredPath: configuredBinaryPath(),
        binaryName: "codex",
        fallbackPaths: getCodexFallbackPaths(platform, env),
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
            adapterName: "codex",
            status: "crash",
            detail: `Failed to execute codex --version: ${/** @type {any} */ (err)?.message || String(err)}`,
          }),
        };
      }

      if (!versionRes || versionRes.timedOut || versionRes.exitCode !== 0) {
        return {
          ok: false,
          version: "",
          binaryPath: target.binaryPath,
          details: buildSafeAdapterError({
            adapterName: "codex",
            status: versionRes?.timedOut ? "timeout" : "crash",
            exitCode: versionRes?.exitCode ?? null,
            detail: `codex --version failed: ${(versionRes?.stderrText || versionRes?.stdoutText || "").trim()}`,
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
        lookupEnvValue(env, "OPENAI_API_KEY", platform) ||
          lookupEnvValue(env, "CODEX_API_KEY", platform)
      );
      const hasCodexHome = Boolean(lookupEnvValue(env, "CODEX_HOME", platform));

      let authSummary;
      if (hasApiKey) {
        authSummary = "auth=API key env";
      } else if (platform !== "win32" && !hasCodexHome) {
        authSummary =
          "auth=CLI session (note: XDG_CONFIG_HOME is isolated; use ~/.codex, CODEX_HOME, or OPENAI_API_KEY)";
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
        throw new TypeError("codex.run(request) requires a request object.");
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
        throw new TypeError("codex.run(request) requires a control-plane exec function.");
      }
      if (typeof promptFile !== "string" || promptFile.length === 0) {
        throw new TypeError("codex.run(request) requires a non-empty promptFile path.");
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
            adapterName: "codex",
            status: "crash",
            detail: `Unable to prepare prompt input: ${/** @type {any} */ (err)?.message || String(err)}`,
          }),
        };
      }

      const resolved = resolveAdapterBinaryForRun({
        adapterName: "codex",
        configuredPath: configuredBinaryPath(),
        cachedTarget,
        binaryName: "codex",
        fallbackPaths: getCodexFallbackPaths(platform, env),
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
            adapterName: "codex",
            status: "crash",
            detail: resolved.error,
          }),
        };
      }

      const { target } = resolved;
      const args = [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        permissionMode === "read_only" ? "read-only" : "workspace-write",
      ];

      if (typeof model === "string" && model.trim().length > 0) {
        args.push("--model", model.trim());
      }
      if (typeof effort === "string" && effort.trim().length > 0) {
        args.push("-c", `model_reasoning_effort=${JSON.stringify(effort.trim())}`);
      }
      args.push("-");

      let execResult;
      try {
        execResult = await exec({
          command: target.command,
          args: [...target.prefixArgs, ...args],
          stdinText,
          timeoutMs,
          logName: role || "codex",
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
            adapterName: "codex",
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

      const parsed = parseCodexJsonlOutput(execResult.stdoutText, {
        expectStructured: Boolean(outputSchemaPath),
      });

      const baseOutput = {
        exitCode: execResult.exitCode,
        durationMs: execResult.durationMs,
        resultText: parsed.resultText,
        ...(parsed.structuredOutput !== undefined ? { structuredOutput: parsed.structuredOutput } : {}),
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      };

      const hasTerminalErrorEvent = parsed.errorEvents.length > 0 && !parsed.hasTurnCompleted;
      if (execResult.timedOut || execResult.exitCode !== 0 || parsed.hasTurnFailed || hasTerminalErrorEvent) {
        const errorMessages = [...parsed.turnFailedMessages, ...parsed.errorEvents];
        const status = classifyCodexFailure({
          exitCode: execResult.exitCode,
          timedOut: execResult.timedOut,
          stderrText: execResult.stderrText,
          errorMessages,
        });
        const detail =
          [...errorMessages, execResult.stderrText].filter(Boolean).join("\n") ||
          parsed.parseError ||
          "";
        return {
          ...baseOutput,
          status,
          error: buildSafeAdapterError({
            adapterName: "codex",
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
            adapterName: "codex",
            status: "crash",
            exitCode: execResult.exitCode,
            detail: parsed.parseError || "Empty response from codex CLI.",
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
