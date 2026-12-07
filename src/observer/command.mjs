import { spawn } from "node:child_process";
import { isValidQuestId, isValidRepoSlug, resolveQuestDirectory } from "./reader.mjs";
import { createObserverServer, isLoopbackHost } from "./server.mjs";

export { isLoopbackHost };

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4173;
const DEFAULT_POLL_MS = 1000;
const MIN_POLL_MS = 100;
const MAX_POLL_MS = 30000;

function parseBoundedIntOption(raw, { name, defaultValue, min, max }) {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: defaultValue };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: `Invalid --${name} value "${str}": expected integer between ${min} and ${max}.` };
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return { ok: false, error: `Invalid --${name} value "${str}": expected integer between ${min} and ${max}.` };
  }
  return { ok: true, value: num };
}

/**
 * Opens an `http:` or `https:` URL in the OS default browser using `shell: false`
 * to prevent command/query-string metacharacter injection across platforms.
 */
export function openUrlInBrowser(
  rawUrl,
  { spawnFn = spawn, platform = process.platform, stderr = null } = {}
) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error(`Invalid URL for browser launch: ${String(rawUrl)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refusing to open non-HTTP(S) URL: ${parsed.protocol}`);
  }

  const safeUrl = parsed.toString();
  let command;
  let args;

  if (platform === "win32") {
    command = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", safeUrl];
  } else if (platform === "darwin") {
    command = "open";
    args = [safeUrl];
  } else {
    command = "xdg-open";
    args = [safeUrl];
  }

  const child = spawnFn(command, args, {
    detached: true,
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  });

  if (child && typeof child.on === "function") {
    child.on("error", (err) => {
      stderr?.write?.(`Warning: failed to open browser via ${command}: ${err?.message || String(err)}\n`);
    });
  }
  if (child && typeof child.unref === "function") {
    child.unref();
  }

  return { command, args, child };
}

/**
 * Runs the optional read-only `guild ui` Visual Observer command until `SIGINT`/`SIGTERM`.
 */
export async function runObserverCommand({
  guildRoot,
  values = {},
  stdout = process.stdout,
  stderr = process.stderr,
  openUrlFn = openUrlInBrowser,
  signalTarget = process,
  createServerFn = createObserverServer,
  onReady = null,
} = {}) {
  const portParsed = parseBoundedIntOption(values.port, {
    name: "port",
    defaultValue: DEFAULT_PORT,
    min: 0,
    max: 65535,
  });
  if (!portParsed.ok) {
    stderr.write(`${portParsed.error}\n`);
    return { exitCode: 1 };
  }

  const pollParsed = parseBoundedIntOption(values["poll-ms"], {
    name: "poll-ms",
    defaultValue: DEFAULT_POLL_MS,
    min: MIN_POLL_MS,
    max: MAX_POLL_MS,
  });
  if (!pollParsed.ok) {
    stderr.write(`${pollParsed.error}\n`);
    return { exitCode: 1 };
  }

  const host = typeof values.host === "string" && values.host.trim().length > 0
    ? values.host.trim()
    : DEFAULT_HOST;

  const repoFilter =
    typeof values.repo === "string" && values.repo.trim().length > 0 ? values.repo.trim() : null;
  if (repoFilter && !isValidRepoSlug(repoFilter)) {
    stderr.write(`Invalid --repo value "${repoFilter}".\n`);
    return { exitCode: 1 };
  }

  let targetQuestId = null;
  let targetRepoSlug = repoFilter;

  if (values.quest !== undefined) {
    const rawQuest = String(values.quest).trim();
    if (!isValidQuestId(rawQuest)) {
      stderr.write(`Invalid --quest value "${rawQuest}": must contain only letters, digits, '.', '_', or '-'.\n`);
      return { exitCode: 1 };
    }
    const resolved = resolveQuestDirectory(guildRoot, rawQuest, repoFilter);
    if (resolved.status === "not_found") {
      stderr.write(`Quest not found: ${rawQuest}\n`);
      return { exitCode: 1 };
    }
    if (resolved.status === "ambiguous") {
      const repos = resolved.matches.map((m) => m.repoSlug).join(", ");
      stderr.write(
        `Ambiguous quest "${rawQuest}" found in multiple repositories (${repos}). Pass --repo <repo-slug> to disambiguate.\n`
      );
      return { exitCode: 1 };
    }
    targetQuestId = rawQuest;
    targetRepoSlug = resolved.repoSlug;
  }

  if (!isLoopbackHost(host)) {
    stderr.write(
      `WARNING: Binding Guild Hall Visual Observer to non-loopback host "${host}". ` +
        `This server has NO authentication; expose it only on trusted networks.\n`
    );
  }

  const server = createServerFn({
    guildRoot,
    host,
    port: portParsed.value,
    pollIntervalMs: pollParsed.value,
  });

  let address;
  try {
    address = await server.start();
  } catch (err) {
    await server.stop().catch(() => {});
    if (err?.code === "EADDRINUSE") {
      stderr.write(
        `Error: Port ${portParsed.value} on ${host} is already in use. Retry with --port <other>.\n`
      );
      return { exitCode: 1 };
    }
    stderr.write(`Error starting Guild Hall Visual Observer: ${err?.message || String(err)}\n`);
    return { exitCode: 1 };
  }

  const queryParams = new URLSearchParams();
  if (targetQuestId) {
    queryParams.set("quest", targetQuestId);
    if (targetRepoSlug) {
      queryParams.set("repo", targetRepoSlug);
    }
  }
  const querySuffix = queryParams.toString() ? `/?${queryParams.toString()}` : "/";
  const displayUrl = `${address.url}${querySuffix}`;

  stdout.write(`The Guild Hall Visual Observer (strictly read-only)\n`);
  stdout.write(`Listening on ${displayUrl}\n`);
  stdout.write(`Press Ctrl+C to stop.\n`);

  if (values.open) {
    try {
      openUrlFn(displayUrl, { stderr });
    } catch (err) {
      stderr.write(`Warning: could not open browser: ${err?.message || String(err)}\n`);
    }
  }

  return await new Promise((resolve) => {
    let shuttingDown = false;

    const handleSignal = async () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      signalTarget.off("SIGINT", handleSignal);
      signalTarget.off("SIGTERM", handleSignal);
      try {
        await server.stop();
      } finally {
        stdout.write("Guild Hall Visual Observer stopped cleanly.\n");
        resolve({ exitCode: 0 });
      }
    };

    signalTarget.on("SIGINT", handleSignal);
    signalTarget.on("SIGTERM", handleSignal);

    if (typeof onReady === "function") {
      try {
        onReady({ address, url: displayUrl, server });
      } catch {
        // Ignore observer callback errors
      }
    }
  });
}
