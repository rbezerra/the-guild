#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { removeWorktree as defaultRemoveWorktree } from "../src/core/git.mjs";
import {
  cleanupDockerContainers,
  killProcessTree,
  removeDockerContainer,
} from "../src/core/process.mjs";
import { withRepoGitLock, writeState } from "../src/core/store.mjs";
import { runBardCommand } from "../src/commands/bard.mjs";
import { runDoctorCommand } from "../src/commands/doctor.mjs";
import { runGcCommand } from "../src/commands/gc.mjs";
import { runQuestCommand } from "../src/commands/quest.mjs";

const DEFAULT_GUILD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** @type {import("node:util").ParseArgsConfig} */
export const CLI_PARSE_OPTIONS = {
  strict: true,
  allowPositionals: true,
  options: {
    "with-paladin": { type: "boolean" },
    "with-illusionist": { type: "boolean" },
    parallel: { type: "boolean" },
    "no-parallel": { type: "boolean" },
    "max-workers": { type: "string" },
    "worker-model": { type: "string" },
    "worker-effort": { type: "string" },
    worktree: { type: "boolean" },
    "no-worktree": { type: "boolean" },
    sandbox: { type: "boolean" },
    "no-sandbox": { type: "boolean" },
    "sandbox-image": { type: "string" },
    "dry-run": { type: "boolean" },
    "keep-last": { type: "string" },
    "max-age": { type: "string" },
    "logs-max-age": { type: "string" },
    "archive-max-age": { type: "string" },
    "no-worktrees": { type: "boolean" },
    json: { type: "boolean" },
    "no-comments": { type: "boolean" },
    "re-audit": { type: "boolean" },
    "allow-open-checkpoints": { type: "boolean" },
    force: { type: "boolean" },
    "to-base": { type: "boolean" },
    verbose: { type: "boolean" },
    "no-anim": { type: "boolean" },
    help: { type: "boolean", short: "h" },
    repo: { type: "string" },
    config: { type: "string" },
    issue: { type: "string" },
    lenses: { type: "string" },
    "goldfish-concurrency": { type: "string" },
    branch: { type: "string" },
    adapter: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    "grant-retries": { type: "string" },
    lang: { type: "string" },
    port: { type: "string" },
    host: { type: "string" },
    quest: { type: "string" },
    "poll-ms": { type: "string" },
    open: { type: "boolean" },
  },
};

const NEGATIVE_NUMERIC_VALUE_RE = /^-(?:\d+(?:\.\d+)?|\.\d+)$/;

function normalizeNegativeOptionValues(argv) {
  if (!Array.isArray(argv)) {
    return argv;
  }
  const normalized = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      normalized.push(...argv.slice(i));
      break;
    }
    if (
      typeof token === "string" &&
      token.startsWith("--") &&
      token.length > 2 &&
      !token.includes("=")
    ) {
      const optName = token.slice(2);
      const optSpec = Object.hasOwn(CLI_PARSE_OPTIONS.options, optName)
        ? CLI_PARSE_OPTIONS.options[optName]
        : null;
      const nextToken = argv[i + 1];
      if (
        optSpec?.type === "string" &&
        typeof nextToken === "string" &&
        NEGATIVE_NUMERIC_VALUE_RE.test(nextToken)
      ) {
        normalized.push(`${token}=${nextToken}`);
        i += 1;
        continue;
      }
    }
    normalized.push(token);
  }
  return normalized;
}

export function parseGuildCliArgs(argv) {
  return parseArgs({
    args: normalizeNegativeOptionValues(argv),
    ...CLI_PARSE_OPTIONS,
  });
}

export function formatHelpText() {
  return [
    "The Guild — Agent-Agnostic Software Factory",
    "",
    "Usage:",
    "  guild doctor [--repo <path-or-name> | --config <path>] [--adapter <name>] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--no-anim] [--verbose]",
    "  guild quest start [--repo <path-or-name> | --config <path>] [--issue <N>] [--lenses <list>] [--goldfish-concurrency <N>] [--branch <name>] [--with-illusionist] [--with-paladin] [--worktree | --no-worktree] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--no-comments] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]",
    "  guild quest revise <quest-id> [--re-audit] [--goldfish-concurrency <N>] [--no-comments] [--no-anim] [--verbose]",
    "  guild quest approve <quest-id> [--with-paladin] [--worktree | --no-worktree] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--no-comments] [--allow-open-checkpoints] [--force] [--no-anim] [--verbose]",
    "  guild quest resume <quest-id> [--adapter <alt>] [--model <name>] [--effort <level>] [--goldfish-concurrency <N>] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--grant-retries <N>] [--no-comments] [--no-anim] [--verbose]",
    "  guild quest status [<quest-id>]",
    "  guild quest abort <quest-id> [--to-base]",
    "  guild gc [--repo <slug>] [--dry-run] [--keep-last <N>] [--max-age <days>] [--logs-max-age <days>] [--archive-max-age <days>] [--no-worktrees] [--json]",
    "  guild bard <quest-id> [--lang pt-BR|en] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]",
    "  guild ui [--port <N>] [--host <addr>] [--quest <quest-id>] [--repo <name>] [--poll-ms <N>] [--open]",
    "",
    "Exit Codes:",
    "  0  Success / Checkpoint 1 or 2 pause",
    "  1  CLI usage or unrecoverable failure",
    "  2  PAUSED_QUOTA",
    "  3  BLOCKED_DM",
    "",
  ].join("\n");
}

/**
 * Creates a re-entrant-safe SIGINT/SIGTERM cleanup handler that kills active child process trees,
 * cleans up quest-labeled Docker containers, flushes active quest state, and exits with 130.
 */
export function createSignalHandler(signalContext, {
  killTree = killProcessTree,
  removeContainer = removeDockerContainer,
  cleanupDocker = cleanupDockerContainers,
  removeWorktree = defaultRemoveWorktree,
  flushState = writeState,
  exitFn = (code) => process.exit(code),
} = {}) {
  let handling = false;

  return async function handleSignal() {
    if (handling) {
      return;
    }
    handling = true;

    if (signalContext) {
      signalContext.aborted = true;
      if (signalContext.abortControllers) {
        for (const controller of signalContext.abortControllers) {
          try {
            controller.abort(new Error("Interrupted by signal"));
          } catch {
            // Best-effort abort of active wave controllers
          }
        }
      }
    }

    if (typeof signalContext?.onCleanup === "function") {
      try {
        signalContext.onCleanup();
      } catch {
        // Best-effort immediate UI/cursor cleanup on interrupt
      }
    }

    try {
      const pids = signalContext?.activePids ? [...signalContext.activePids] : [];
      if (pids.length > 0) {
        await Promise.allSettled(pids.map((pid) => killTree(pid)));
      }
      // Tear down containers BEFORE removing ephemeral worktrees so bind-mount handles are released.
      const containers = signalContext?.activeContainers
        ? [...signalContext.activeContainers]
        : [];
      if (containers.length > 0) {
        await Promise.allSettled(containers.map((name) => removeContainer(name)));
        signalContext.activeContainers.clear();
      }
      if (signalContext?.activeQuestId) {
        await cleanupDocker(signalContext.activeQuestId, { includeStopped: true }).catch(() => {});
      }
      const worktrees = signalContext?.activeWorktrees ? [...signalContext.activeWorktrees.entries()] : [];
      if (worktrees.length > 0) {
        await Promise.allSettled(
          worktrees.map(([wtPath, meta]) => {
            const doRemove = () => removeWorktree(meta.repoPath, wtPath, meta.gitOpts);
            if (meta?.guildRoot && meta?.repoSlug) {
              return withRepoGitLock(meta.guildRoot, meta.repoSlug, doRemove, { timeoutMs: 5000 }).catch(
                () => doRemove()
              );
            }
            return doRemove();
          })
        );
        signalContext.activeWorktrees.clear();
      }
      if (signalContext?.activeQuestDir && signalContext?.activeState) {
        try {
          signalContext.activeState.updatedAt = new Date().toISOString();
          flushState(signalContext.activeQuestDir, signalContext.activeState);
        } catch {
          // Best-effort state flush on interrupt
        }
      }
      if (typeof signalContext?.releaseLock === "function") {
        try {
          signalContext.releaseLock();
        } catch {
          // Best-effort lock release on interrupt
        }
      }
    } finally {
      if (typeof signalContext?.onCleanup === "function") {
        try {
          signalContext.onCleanup();
        } catch {
          // Best-effort safety-net UI/cursor cleanup
        }
      }
      exitFn(130);
    }
  };
}

export async function runGuildCli(argv = process.argv.slice(2), {
  guildRoot = DEFAULT_GUILD_ROOT,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  signalTarget = process,
  openUrlFn,
  onReady,
} = {}) {
  let parsed;
  try {
    parsed = parseGuildCliArgs(argv);
  } catch (err) {
    stderr.write(`Argument error: ${err.message}\n`);
    stderr.write(formatHelpText());
    return 1;
  }

  const { values, positionals } = parsed;
  if (values.help || positionals.length === 0 || positionals[0] === "help") {
    stdout.write(formatHelpText());
    return 0;
  }

  const command = positionals[0];

  // Route optional `guild ui` before attaching createSignalHandler so SIGINT/SIGTERM
  // cleanly awaits observer server.stop() and exits with code 0 instead of 130.
  if (command === "ui") {
    try {
      const { runObserverCommand } = await import("../src/observer/command.mjs");
      const res = await runObserverCommand({
        guildRoot,
        values,
        stdout,
        stderr,
        signalTarget,
        ...(openUrlFn ? { openUrlFn } : {}),
        ...(onReady ? { onReady } : {}),
      });
      return res.exitCode;
    } catch (err) {
      stderr.write(`Error: ${err?.message || String(err)}\n`);
      return 1;
    }
  }

  const signalContext = {
    activePids: new Set(),
    activeContainers: new Set(),
    activeWorktrees: new Map(),
    aborted: false,
    abortControllers: new Set(),
    activeQuestId: null,
    activeQuestDir: null,
    activeState: null,
    releaseLock: null,
    onCleanup: null,
  };

  const onSignal = createSignalHandler(signalContext);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    if (command === "doctor") {
      const res = await runDoctorCommand({ guildRoot, values, stdout, stderr, signalContext });
      return res.exitCode;
    }
    if (command === "quest") {
      const res = await runQuestCommand({
        guildRoot,
        positionals,
        values,
        stdin,
        stdout,
        stderr,
        signalContext,
      });
      return res.exitCode;
    }
    if (command === "bard") {
      const res = await runBardCommand({
        guildRoot,
        positionals,
        values,
        stdout,
        stderr,
        signalContext,
      });
      return res.exitCode;
    }
    if (command === "gc") {
      const res = await runGcCommand({
        guildRoot,
        values,
        stdout,
        stderr,
      });
      return res.exitCode;
    }

    stderr.write(`Unknown command "${command}". Run "guild --help" for usage.\n`);
    return 1;
  } catch (err) {
    stderr.write(`Error: ${err?.message || String(err)}\n`);
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(process.argv[1]);
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const exitCode = await runGuildCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
