import fs from "node:fs";
import path from "node:path";
import { applyDockerComposeArgs } from "./docker-compose.mjs";
import { buildFailureSummary } from "./gauntlet-parser.mjs";
import { spawnProcess, withSystemCaNodeOptions } from "./process.mjs";
import { safeNotify } from "./progress.mjs";
import { collectSecretValues, redact } from "./redactor.mjs";

export const DEFAULT_PREFLIGHT_TIMEOUT_MS = 60000;
export const DEFAULT_GAUNTLET_TIMEOUT_SEC = 300;
export const DEFAULT_EXCERPT_MAX_BYTES = 12288;

const COMPOSE_SECRET_ENV_NAME_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|AUTH_?KEY)|(?:^|_)(?:PASS|AUTH)(?:$|_)/i;

function collectComposeSecretNames(composeEnv) {
  if (!composeEnv || typeof composeEnv !== "object") {
    return [];
  }
  return Object.keys(composeEnv).filter((key) => COMPOSE_SECRET_ENV_NAME_RE.test(key));
}

function mergeSecrets(secretValues = [], env = process.env, composeEnv = null) {
  const fromEnv = collectSecretValues(env, collectComposeSecretNames(composeEnv));
  const extra = Array.isArray(secretValues) ? secretValues : [];
  return [...new Set([...fromEnv, ...extra])];
}

function sanitizeGauntletEnv(env) {
  if (!env || typeof env !== "object") {
    return env;
  }
  const isWin = process.platform === "win32";
  const isNodeTestContext = (key) =>
    isWin ? key.toUpperCase() === "NODE_TEST_CONTEXT" : key === "NODE_TEST_CONTEXT";
  const keys = Object.keys(env);
  if (!keys.some(isNodeTestContext)) {
    return withSystemCaNodeOptions(env);
  }
  const cleaned = {};
  for (const key of keys) {
    if (!isNodeTestContext(key)) {
      cleaned[key] = env[key];
    }
  }
  return withSystemCaNodeOptions(cleaned);
}

function openSingleLogStream(logFile) {
  if (!logFile) {
    return null;
  }
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  return fs.createWriteStream(logFile, { flags: "w", encoding: "utf8" });
}

function closeStream(stream) {
  if (!stream || stream.writableFinished || stream.closed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => resolve();
    stream.once("finish", done);
    stream.once("close", done);
    stream.once("error", done);
    stream.end();
  });
}

function sliceHeadUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0 || !str) {
    return "";
  }
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) {
    return str;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function sliceTailUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0 || !str) {
    return "";
  }
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) {
    return str;
  }
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Splices `["--label", "guild.quest=<questId>"]` at index 3 when `argv` starts with
 * `["docker", "compose", "run"]` and `questId` is non-empty, without mutating `argv`.
 */
export function injectDockerQuestLabel(argv, questId) {
  if (!Array.isArray(argv)) {
    throw new TypeError("argv must be an array of strings.");
  }
  if (
    typeof questId === "string" &&
    questId.length > 0 &&
    argv.length >= 3 &&
    argv[0] === "docker" &&
    argv[1] === "compose" &&
    argv[2] === "run"
  ) {
    return [
      ...argv.slice(0, 3),
      "--label",
      `guild.quest=${questId}`,
      ...argv.slice(3),
    ];
  }
  return [...argv];
}

function formatSingleFailureExcerpt(item, budget) {
  if (budget <= 0) {
    return "";
  }

  const name = item?.name ?? "unknown";
  const exitVal = item?.exitCode !== undefined && item?.exitCode !== null ? item.exitCode : "null";
  const header = `[command: ${name} exit=${exitVal}]`;

  const rawBody =
    typeof item?.output === "string"
      ? item.output
      : [item?.stdoutText, item?.stderrText].filter(Boolean).join("\n");
  const normalized = rawBody.replace(/\r\n/g, "\n").replace(/\n+$/, "");

  if (!normalized) {
    return sliceHeadUtf8Bytes(header, budget);
  }

  const headerWithNl = `${header}\n`;
  const headerBytes = Buffer.byteLength(headerWithNl, "utf8");
  if (headerBytes >= budget) {
    return sliceHeadUtf8Bytes(header, budget);
  }

  const bodyBudget = budget - headerBytes;
  if (Buffer.byteLength(normalized, "utf8") <= bodyBudget) {
    return `${headerWithNl}${normalized}`;
  }

  const truncMarker = "...[truncated]\n";
  const markerBytes = Buffer.byteLength(truncMarker, "utf8");
  const useMarker = bodyBudget > markerBytes;
  const availForLines = useMarker ? bodyBudget - markerBytes : bodyBudget;
  const prefix = useMarker ? truncMarker : "";

  const lines = normalized.split("\n");
  const kept = [];
  let usedBytes = 0;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, "utf8");
    const needed = kept.length === 0 ? lineBytes : lineBytes + 1;

    if (usedBytes + needed <= availForLines) {
      kept.unshift(line);
      usedBytes += needed;
      continue;
    }

    if (kept.length === 0) {
      kept.unshift(sliceTailUtf8Bytes(line, availForLines));
    }
    break;
  }

  return `${headerWithNl}${prefix}${kept.join("\n")}`;
}

/**
 * Distills failed command outputs into a bounded excerpt allocating
 * `Math.floor(maxBytes / failedOutputs.length)` per failed command and keeping tail lines.
 */
export function distillFailureExcerpt(failedOutputs, maxBytes = DEFAULT_EXCERPT_MAX_BYTES) {
  if (!Array.isArray(failedOutputs) || failedOutputs.length === 0 || maxBytes <= 0) {
    return "";
  }

  const perCommandShare = Math.floor(maxBytes / failedOutputs.length);
  if (perCommandShare <= 0) {
    return "";
  }

  const sections = [];
  let remainingTotal = maxBytes;

  for (let i = 0; i < failedOutputs.length; i += 1) {
    const sepCost = i > 0 ? 2 : 0;
    const budget = Math.min(perCommandShare, remainingTotal - sepCost);
    if (budget <= 0) {
      break;
    }
    const section = formatSingleFailureExcerpt(failedOutputs[i], budget);
    if (section.length > 0) {
      sections.push(section);
      remainingTotal -= sepCost + Buffer.byteLength(section, "utf8");
    }
  }

  return sections.join("\n\n");
}

function lastNonEmptyLine(text) {
  if (!text) {
    return "";
  }
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

async function runCommandSafe({
  command,
  args,
  cwd,
  env,
  timeoutMs,
  secretValues,
  onVerboseLine,
  exec,
}) {
  const startMs = Date.now();
  try {
    if (typeof exec === "function") {
      return await exec({
        command,
        args,
        cwd,
        env,
        timeoutMs,
        secretValues,
        onVerboseLine,
      });
    }
    return await spawnProcess({
      command,
      args,
      cwd,
      env,
      timeoutMs,
      secretValues,
      onVerboseLine,
    });
  } catch (err) {
    const msg = err?.message || String(err);
    if (typeof onVerboseLine === "function") {
      onVerboseLine(redact(msg, secretValues), "stderr");
    }
    return {
      exitCode: null,
      durationMs: Date.now() - startMs,
      timedOut: false,
      stdoutText: "",
      stderrText: msg,
    };
  }
}

/**
 * Executes the configured Gauntlet preflight command in `repoPath`.
 */
export async function runPreflight({
  preflightCmd,
  repoPath,
  timeoutMs = DEFAULT_PREFLIGHT_TIMEOUT_MS,
  questId = null,
  logFile = null,
  secretValues = [],
  onVerboseLine = null,
  onProgress: _onProgress = null,
  env = process.env,
  exec = null,
  composeContext = null,
}) {
  if (preflightCmd === null || preflightCmd === undefined) {
    return {
      ok: true,
      exitCode: 0,
      durationMs: 0,
      timedOut: false,
      summary: "No preflight command configured",
      stdoutText: "",
      stderrText: "",
    };
  }

  if (!Array.isArray(preflightCmd) || preflightCmd.length === 0) {
    throw new TypeError("preflightCmd must be a non-empty array of strings when provided.");
  }

  const effectiveEnv = composeContext?.env ? { ...env, ...composeContext.env } : env;
  const effectiveSecrets = mergeSecrets(secretValues, effectiveEnv, composeContext?.env);
  const childEnv = sanitizeGauntletEnv(effectiveEnv);
  const argv = applyDockerComposeArgs(injectDockerQuestLabel(preflightCmd, questId), composeContext);
  const [command, ...args] = argv;
  const logStream = openSingleLogStream(logFile);

  const forwardLine = (line, stream) => {
    const safeLine = redact(line, effectiveSecrets);
    logStream?.write(`${safeLine}\n`);
    if (typeof onVerboseLine === "function") {
      onVerboseLine(safeLine, stream);
    }
  };

  try {
    logStream?.write(`=== [preflight] ${redact(argv.join(" "), effectiveSecrets)} ===\n`);

    const res = await runCommandSafe({
      command,
      args,
      cwd: repoPath,
      env: childEnv,
      timeoutMs,
      secretValues: effectiveSecrets,
      onVerboseLine: forwardLine,
      exec,
    });

    const stdoutText = redact(res.stdoutText ?? "", effectiveSecrets);
    const stderrText = redact(res.stderrText ?? "", effectiveSecrets);
    const ok = !res.timedOut && res.exitCode === 0;

    let summary;
    if (res.timedOut) {
      summary = `Preflight timed out after ${timeoutMs}ms`;
    } else if (ok) {
      summary = "Preflight passed";
    } else {
      const tail = lastNonEmptyLine(stderrText) || lastNonEmptyLine(stdoutText);
      summary = `Preflight failed (exit ${res.exitCode ?? "null"})${tail ? `: ${tail}` : ""}`;
    }

    return {
      ok,
      exitCode: res.exitCode ?? null,
      durationMs: res.durationMs ?? 0,
      timedOut: Boolean(res.timedOut),
      summary: redact(summary, effectiveSecrets),
      stdoutText,
      stderrText,
    };
  } finally {
    await closeStream(logStream);
  }
}

function writeJsonReport(reportOutPath, report) {
  if (!reportOutPath) {
    return;
  }
  fs.mkdirSync(path.dirname(reportOutPath), { recursive: true });
  fs.writeFileSync(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

/**
 * Executes the repository Gauntlet verification commands sequentially,
 * streaming redacted logs and writing a JSON report to `reportOutPath`.
 */
export async function runGauntlet({
  manifest,
  repoPath,
  questId = null,
  attempt = 1,
  logFile = null,
  reportOutPath = null,
  secretValues = [],
  onVerboseLine = null,
  onProgress = null,
  env = process.env,
  exec = null,
  composeContext = null,
}) {
  if (!manifest || typeof manifest !== "object") {
    throw new TypeError("manifest must be an object.");
  }
  if (typeof repoPath !== "string" || repoPath.trim().length === 0) {
    throw new TypeError("repoPath must be a non-empty string.");
  }

  const effectiveEnv = composeContext?.env ? { ...env, ...composeContext.env } : env;
  const effectiveSecrets = mergeSecrets(secretValues, effectiveEnv, composeContext?.env);
  const childEnv = sanitizeGauntletEnv(effectiveEnv);
  const timeoutSec = manifest.timeoutsSec?.gauntlet ?? DEFAULT_GAUNTLET_TIMEOUT_SEC;
  const timeoutMs = timeoutSec * 1000;
  const logStream = openSingleLogStream(logFile);

  const forwardLine = (line, stream) => {
    const safeLine = redact(line, effectiveSecrets);
    logStream?.write(`${safeLine}\n`);
    if (typeof onVerboseLine === "function") {
      onVerboseLine(safeLine, stream);
    }
  };

  try {
    const startupCmd = composeContext?.startupCmd;
    if (Array.isArray(startupCmd) && startupCmd.length > 0) {
      const startupArgv = applyDockerComposeArgs(
        injectDockerQuestLabel(startupCmd, questId),
        composeContext
      );
      const [startupCommand, ...startupArgs] = startupArgv;

      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "gauntlet",
          stage: "GAUNTLET",
          step: "gauntlet:startup",
          label: "Starting isolated services",
          detail: composeContext?.projectName || "startup",
          required: true,
        },
        effectiveSecrets
      );

      logStream?.write(
        `=== [startup] ${redact(startupArgv.join(" "), effectiveSecrets)} ===\n`
      );

      const startupRes = await runCommandSafe({
        command: startupCommand,
        args: startupArgs,
        cwd: repoPath,
        env: childEnv,
        timeoutMs,
        secretValues: effectiveSecrets,
        onVerboseLine: forwardLine,
        exec,
      });

      const startupStdout = redact(startupRes.stdoutText ?? "", effectiveSecrets);
      const startupStderr = redact(startupRes.stderrText ?? "", effectiveSecrets);
      const startupOk = !startupRes.timedOut && startupRes.exitCode === 0;

      if (!startupOk) {
        const startupSummary = startupRes.timedOut
          ? `Startup command timed out after ${timeoutMs}ms`
          : `Startup command failed (exit ${startupRes.exitCode ?? "null"})${
              lastNonEmptyLine(startupStderr) || lastNonEmptyLine(startupStdout)
                ? `: ${lastNonEmptyLine(startupStderr) || lastNonEmptyLine(startupStdout)}`
                : ""
            }`;

        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "gauntlet",
            stage: "GAUNTLET",
            step: "gauntlet:startup",
            label: "startup",
            passed: false,
            required: true,
            exitCode: startupRes.timedOut ? "timeout" : (startupRes.exitCode ?? null),
            durationMs: startupRes.durationMs ?? 0,
            summary: redact(startupSummary, effectiveSecrets),
          },
          effectiveSecrets
        );

        const startupOutput =
          [
            startupStdout,
            startupStderr,
            startupRes.timedOut ? `[timed out after ${timeoutMs}ms]` : "",
          ]
            .filter(Boolean)
            .join("\n") || startupSummary;
        const startupFailedOutputs = [
          {
            name: "startup",
            exitCode: startupRes.timedOut ? "timeout" : (startupRes.exitCode ?? null),
            output: redact(startupOutput, effectiveSecrets),
          },
        ];
        const excerpt = redact(distillFailureExcerpt(startupFailedOutputs), effectiveSecrets);
        const failureSummary = buildFailureSummary(startupFailedOutputs, {
          repoPath,
          secretValues: effectiveSecrets,
        });

        const report = {
          schemaVersion: 1,
          attempt,
          verdict: "FAIL",
          preflightOk: false,
          failureKind: "preflight",
          commands: [],
          excerpt,
          failureSummary,
          logPath: logFile ?? null,
        };
        writeJsonReport(reportOutPath, report);
        return report;
      }

      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "gauntlet",
          stage: "GAUNTLET",
          step: "gauntlet:startup",
          label: "startup",
          passed: true,
          required: true,
          exitCode: startupRes.exitCode ?? 0,
          durationMs: startupRes.durationMs ?? 0,
        },
        effectiveSecrets
      );
    }

    const preflightCmd = manifest.gauntlet?.preflightCmd;
    if (Array.isArray(preflightCmd) && preflightCmd.length > 0) {
      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "gauntlet",
          stage: "GAUNTLET",
          step: "gauntlet:preflight",
          label: "Running preflight",
          detail: "preflight",
          required: true,
        },
        effectiveSecrets
      );

      const preflightTimeoutMs = Math.min(DEFAULT_PREFLIGHT_TIMEOUT_MS, timeoutMs);
      const preflightResult = await runPreflight({
        preflightCmd,
        repoPath,
        timeoutMs: preflightTimeoutMs,
        questId,
        logFile: null,
        secretValues: effectiveSecrets,
        onVerboseLine: forwardLine,
        env: childEnv,
        exec,
        composeContext,
      });

      if (!preflightResult.ok) {
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "gauntlet",
            stage: "GAUNTLET",
            step: "gauntlet:preflight",
            label: "preflight",
            passed: false,
            required: true,
            exitCode: preflightResult.exitCode,
            durationMs: preflightResult.durationMs,
            summary: preflightResult.summary,
          },
          effectiveSecrets
        );

        const preflightOutput =
          [preflightResult.stdoutText, preflightResult.stderrText].filter(Boolean).join("\n") ||
          preflightResult.summary;
        const preflightFailedOutputs = [
          {
            name: "preflight",
            exitCode: preflightResult.exitCode,
            output: preflightOutput,
          },
        ];
        const excerpt = redact(
          distillFailureExcerpt(preflightFailedOutputs),
          effectiveSecrets
        );
        const failureSummary = buildFailureSummary(preflightFailedOutputs, {
          repoPath,
          secretValues: effectiveSecrets,
        });

        const report = {
          schemaVersion: 1,
          attempt,
          verdict: "FAIL",
          preflightOk: false,
          failureKind: "preflight",
          commands: [],
          excerpt,
          failureSummary,
          logPath: logFile ?? null,
        };
        writeJsonReport(reportOutPath, report);
        return report;
      }

      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "gauntlet",
          stage: "GAUNTLET",
          step: "gauntlet:preflight",
          label: "preflight",
          passed: true,
          required: true,
          exitCode: preflightResult.exitCode,
          durationMs: preflightResult.durationMs,
        },
        effectiveSecrets
      );
    }

    const commandSpecs = Array.isArray(manifest.gauntlet?.commands)
      ? manifest.gauntlet.commands
      : [];
    const commands = [];
    const failedOutputs = [];
    let requiredFailed = false;

    for (let i = 0; i < commandSpecs.length; i += 1) {
      const cmdSpec = commandSpecs[i];
      const required = cmdSpec.required !== false;
      const continueOnFail = cmdSpec.continueOnFail === true;
      const argv = applyDockerComposeArgs(
        injectDockerQuestLabel(cmdSpec.cmd, questId),
        composeContext
      );
      const [command, ...args] = argv;
      const cmdIndex = i + 1;
      const cmdTotal = commandSpecs.length;

      safeNotify(
        onProgress,
        {
          type: "step_started",
          persona: "gauntlet",
          stage: "GAUNTLET",
          step: `gauntlet:${cmdSpec.name}`,
          label: `Running ${cmdSpec.name}`,
          detail: `cmd ${cmdIndex}/${cmdTotal}: ${cmdSpec.name} (${required ? "required" : "optional"})`,
          index: cmdIndex,
          total: cmdTotal,
          required,
        },
        effectiveSecrets
      );

      logStream?.write(
        `=== [gauntlet] ${cmdSpec.name}: ${redact(argv.join(" "), effectiveSecrets)} ===\n`
      );

      const res = await runCommandSafe({
        command,
        args,
        cwd: repoPath,
        env: childEnv,
        timeoutMs,
        secretValues: effectiveSecrets,
        onVerboseLine: forwardLine,
        exec,
      });

      const passed = !res.timedOut && res.exitCode === 0;
      const exitCode = res.exitCode ?? null;
      const durationMs = res.durationMs ?? 0;

      commands.push({
        name: cmdSpec.name,
        required,
        exitCode,
        durationMs,
        passed,
        timedOut: Boolean(res.timedOut),
      });

      logStream?.write(
        `=== [gauntlet] ${cmdSpec.name} finished (exit=${exitCode}, timedOut=${Boolean(res.timedOut)}, durationMs=${durationMs}) ===\n`
      );

      if (passed) {
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "gauntlet",
            stage: "GAUNTLET",
            step: `gauntlet:${cmdSpec.name}`,
            label: cmdSpec.name,
            index: cmdIndex,
            total: cmdTotal,
            passed: true,
            required,
            exitCode,
            durationMs,
          },
          effectiveSecrets
        );
      } else {
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: "gauntlet",
            stage: "GAUNTLET",
            step: `gauntlet:${cmdSpec.name}`,
            label: cmdSpec.name,
            index: cmdIndex,
            total: cmdTotal,
            passed: false,
            required,
            exitCode: res.timedOut ? "timeout" : exitCode,
            durationMs,
          },
          effectiveSecrets
        );

        const combinedRaw = [res.stdoutText, res.stderrText].filter(Boolean).join("\n");
        const timeoutNote = res.timedOut ? `[timed out after ${timeoutMs}ms]` : "";
        const combined = redact(
          [combinedRaw, timeoutNote].filter(Boolean).join("\n"),
          effectiveSecrets
        );

        failedOutputs.push({
          name: cmdSpec.name,
          exitCode: res.timedOut ? "timeout" : exitCode,
          output: combined,
        });

        if (required) {
          requiredFailed = true;
          if (!continueOnFail) {
            break;
          }
        }
      }
    }

    const verdict = requiredFailed ? "FAIL" : "PASS";
    let failureKind = null;
    if (requiredFailed) {
      const requiredFailures = commands.filter((c) => c.required && !c.passed);
      failureKind =
        requiredFailures.length > 0 && requiredFailures.every((c) => c.timedOut === true)
          ? "timeout"
          : "command_failure";
    }
    const excerpt =
      failedOutputs.length > 0
        ? redact(distillFailureExcerpt(failedOutputs), effectiveSecrets)
        : "";
    const failureSummary =
      failedOutputs.length > 0
        ? buildFailureSummary(failedOutputs, {
            repoPath,
            secretValues: effectiveSecrets,
          })
        : null;

    const report = {
      schemaVersion: 1,
      attempt,
      verdict,
      preflightOk: true,
      ...(failureKind ? { failureKind } : {}),
      commands,
      excerpt,
      ...(failureSummary ? { failureSummary } : {}),
      logPath: logFile ?? null,
    };

    writeJsonReport(reportOutPath, report);
    return report;
  } finally {
    await closeStream(logStream);
  }
}
