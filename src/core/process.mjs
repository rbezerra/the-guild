import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { collectSecretValues, createRedactingLineTransform } from "./redactor.mjs";

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

const ALLOWED_OS_VARS = [
  "PATH",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "LOCALAPPDATA",
  "USERPROFILE",
  "APPDATA",
  "COMSPEC",
  "PATHEXT",
];

const ALLOWED_PROXY_VARS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

const ALLOWED_TLS_VARS = [
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
];

export function lookupEnv(env, name) {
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

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveWindowsBinary(command, env) {
  if (/\.(cmd|bat)$/i.test(command)) {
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
      if (isFile(candidate)) {
        if (/\.(cmd|bat)$/i.test(candidate)) {
          throw new Error(
            `Refusing to execute Windows batch shim "${candidate}" with shell: false; invoke the underlying executable directly.`
          );
        }
        return candidate;
      }
    }
    return command;
  }

  const pathVar = env ? lookupEnv(env, "PATH") : process.env.PATH;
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
      if (isFile(candidate)) {
        if (/\.(cmd|bat)$/i.test(candidate)) {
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
      if (isFile(candidate)) {
        if (/\.(cmd|bat)$/i.test(candidate)) {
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

function resolveCommand(command, env) {
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new Error("spawnProcess requires a non-empty command string.");
  }
  if (process.platform === "win32") {
    return resolveWindowsBinary(command, env);
  }
  return command;
}

function createProcessError(message, code) {
  const err = /** @type {Error & { code?: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/**
 * Ensures gitignored runtime isolation directories and empty gitconfig file exist under `<guildRoot>/.runtime/`.
 */
export function ensureRuntimeDirs(guildRoot) {
  if (!guildRoot || typeof guildRoot !== "string") {
    throw new TypeError("guildRoot must be a non-empty path string.");
  }
  const runtimeRoot = path.join(guildRoot, ".runtime");
  const emptyGhConfig = path.join(runtimeRoot, "empty-gh-config");
  const emptyGitConfigDir = path.join(runtimeRoot, "empty-gitconfig-dir");
  const emptyHooksDir = path.join(runtimeRoot, "empty-hooks");
  const emptyGitConfigFile = path.join(runtimeRoot, "empty-gitconfig");
  const emptyGitMaskDir = path.join(runtimeRoot, "empty-git-mask-dir");
  const emptyGitMaskFile = path.join(runtimeRoot, "empty-git-mask-file");
  const worktreesRoot = path.join(runtimeRoot, "wt");
  const questWorktreesRoot = path.join(runtimeRoot, "quest-wt");
  const composeRoot = path.join(runtimeRoot, "compose");

  fs.mkdirSync(emptyGhConfig, { recursive: true });
  fs.mkdirSync(emptyGitConfigDir, { recursive: true });
  fs.mkdirSync(emptyHooksDir, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });
  fs.mkdirSync(questWorktreesRoot, { recursive: true });
  fs.mkdirSync(composeRoot, { recursive: true });

  // Provision and verify persistent empty directory mask for standard .git dirs.
  // Never delete and recreate an existing directory to avoid invalidating active bind mounts.
  let maskDirStat;
  try {
    maskDirStat = fs.lstatSync(emptyGitMaskDir);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
    fs.mkdirSync(emptyGitMaskDir, { recursive: true });
    maskDirStat = fs.lstatSync(emptyGitMaskDir);
  }
  if (maskDirStat.isSymbolicLink() || !maskDirStat.isDirectory()) {
    throw createProcessError(
      `Invalid sandbox mask asset "${emptyGitMaskDir}": must be an empty real directory (not a symlink or file).`,
      "SANDBOX_INVALID_MASK_ASSET"
    );
  }
  if (fs.readdirSync(emptyGitMaskDir).length > 0) {
    throw createProcessError(
      `Invalid sandbox mask asset "${emptyGitMaskDir}": directory must be empty.`,
      "SANDBOX_INVALID_MASK_ASSET"
    );
  }

  // Provision and verify persistent 0-byte regular file mask for linked git worktree .git pointer files.
  let maskFileStat;
  try {
    maskFileStat = fs.lstatSync(emptyGitMaskFile);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
    try {
      fs.writeFileSync(emptyGitMaskFile, "", { flag: "wx", encoding: "utf8" });
    } catch (writeErr) {
      if (writeErr?.code !== "EEXIST") {
        throw writeErr;
      }
    }
    maskFileStat = fs.lstatSync(emptyGitMaskFile);
  }
  if (maskFileStat.isSymbolicLink() || !maskFileStat.isFile() || maskFileStat.size !== 0) {
    throw createProcessError(
      `Invalid sandbox mask asset "${emptyGitMaskFile}": must be a 0-byte regular file (not a symlink, directory, or non-empty file).`,
      "SANDBOX_INVALID_MASK_ASSET"
    );
  }

  let needsCreateOrTruncate = true;
  try {
    const stat = fs.statSync(emptyGitConfigFile);
    if (stat.isFile() && stat.size === 0) {
      needsCreateOrTruncate = false;
    }
  } catch {
    needsCreateOrTruncate = true;
  }
  if (needsCreateOrTruncate) {
    fs.writeFileSync(emptyGitConfigFile, "", "utf8");
  }

  return {
    emptyGhConfig,
    emptyGitConfigDir,
    emptyGitConfigFile,
    emptyHooksDir,
    emptyGitMaskDir,
    emptyGitMaskFile,
    worktreesRoot,
    questWorktreesRoot,
    composeRoot,
  };
}

const SYSTEM_CA_FLAG = "--use-system-ca";
const SYSTEM_CA_FLAG_RE = /(?:^|\s)--use-system-ca(?:\s|$)/;

/**
 * Ensures `NODE_OPTIONS` includes `--use-system-ca` when the current Node.js
 * runtime supports it, without overwriting existing flags or duplicating it.
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
export function withSystemCaNodeOptions(env = process.env) {
  if (!env || typeof env !== "object") {
    return env;
  }
  if (process.allowedNodeEnvironmentFlags?.has(SYSTEM_CA_FLAG) !== true) {
    return env;
  }
  const existing = typeof env.NODE_OPTIONS === "string" ? env.NODE_OPTIONS.trim() : "";
  if (SYSTEM_CA_FLAG_RE.test(existing)) {
    return env;
  }
  return {
    ...env,
    NODE_OPTIONS: existing ? `${existing} ${SYSTEM_CA_FLAG}` : SYSTEM_CA_FLAG,
  };
}

/**
 * Builds an allowlisted agent subprocess environment with host SCM/SSH neutralizers
 * compatible with Git >= 2.24 and Git >= 2.32, and collects secret values for redaction.
 */
export function buildAgentEnv({
  baseEnv = process.env,
  requiredEnvVars = {},
  runtimeDirs,
  secretEnvNames = [],
}) {
  if (!runtimeDirs || typeof runtimeDirs !== "object") {
    throw new TypeError("runtimeDirs is required.");
  }

  /** @type {Record<string, string>} */
  const env = {};

  for (const name of [...ALLOWED_OS_VARS, ...ALLOWED_PROXY_VARS, ...ALLOWED_TLS_VARS]) {
    const val = lookupEnv(baseEnv, name);
    if (val !== undefined) {
      env[name] = String(val);
    }
  }

  const passthrough = Array.isArray(requiredEnvVars?.passthrough)
    ? requiredEnvVars.passthrough
    : [];
  const adapterSecrets = Array.isArray(requiredEnvVars?.secret) ? requiredEnvVars.secret : [];

  for (const name of [...passthrough, ...adapterSecrets]) {
    if (typeof name !== "string" || name.length === 0) {
      continue;
    }
    const val = lookupEnv(baseEnv, name);
    if (val !== undefined) {
      env[name] = String(val);
    }
  }

  const failingSshCommand = process.platform === "win32" ? "cmd /c exit 1" : "false";

  // Inject SCM/SSH neutralizers after passthrough/secret so they cannot be overridden.
  env.GH_CONFIG_DIR = runtimeDirs.emptyGhConfig;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.XDG_CONFIG_HOME = runtimeDirs.emptyGitConfigDir;
  env.GIT_CONFIG_GLOBAL = runtimeDirs.emptyGitConfigFile;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "";
  env.SSH_AUTH_SOCK = "";
  env.GIT_SSH_COMMAND = failingSshCommand;
  env.GIT_CONFIG_COUNT = "2";
  env.GIT_CONFIG_KEY_0 = "credential.helper";
  env.GIT_CONFIG_VALUE_0 = "";
  env.GIT_CONFIG_KEY_1 = "core.sshCommand";
  env.GIT_CONFIG_VALUE_1 = failingSshCommand;

  const secretValues = collectSecretValues(baseEnv, [...adapterSecrets, ...(secretEnvNames ?? [])]);

  return { env: withSystemCaNodeOptions(env), secretValues };
}

/**
 * Terminates a process and its descendants.
 * Treats already-exited PIDs as non-fatal on both Windows and POSIX.
 */
export async function killProcessTree(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (process.platform === "win32") {
    await new Promise((resolve, reject) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const chunks = [];
      killer.stdout?.on("data", (d) => chunks.push(d));
      killer.stderr?.on("data", (d) => chunks.push(d));

      killer.on("error", (err) => {
        const errno = /** @type {NodeJS.ErrnoException} */ (err);
        if (errno.code === "ESRCH" || errno.code === "ENOENT") {
          resolve();
          return;
        }
        reject(err);
      });

      killer.on("close", (code) => {
        if (code === 0 || code === 128) {
          resolve();
          return;
        }
        const output = Buffer.concat(chunks).toString("utf8").trim();
        if (/not found|não foi encontrado|no running instance/i.test(output)) {
          resolve();
          return;
        }
        reject(new Error(`taskkill /PID ${pid} failed (exit ${code}): ${output}`));
      });
    });
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch (err) {
    if (err?.code === "ESRCH") {
      return;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch (innerErr) {
      if (innerErr?.code !== "ESRCH") {
        throw innerErr;
      }
    }
  }
}

function openLogStream(filePath) {
  if (!filePath) {
    return null;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return fs.createWriteStream(filePath, { flags: "w", encoding: "utf8" });
}

function closeWriteStream(stream) {
  if (!stream) {
    return Promise.resolve();
  }
  if (stream.writableFinished || stream.closed) {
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

/**
 * Spawns a child process with `shell: false`, optional stdin, timeout tree-kill,
 * 4 MB in-memory capture cap per stream, and redacted line streaming to log files / verbose callback.
 */
export async function spawnProcess({
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  stdinText = null,
  timeoutMs,
  stdoutFile = null,
  stderrFile = null,
  secretValues = [],
  onVerboseLine = null,
  activePids = null,
  signal = null,
}) {
  if (signal?.aborted) {
    return {
      exitCode: null,
      durationMs: 0,
      timedOut: false,
      aborted: true,
      stdoutText: "",
      stderrText: "",
    };
  }

  const resolvedCommand = resolveCommand(command, env);
  const startMs = Date.now();

  const stdoutLog = openLogStream(stdoutFile);
  const stderrLog = openLogStream(stderrFile);

  const stdoutTransform =
    stdoutLog || typeof onVerboseLine === "function"
      ? createRedactingLineTransform(secretValues, (line) => {
          stdoutLog?.write(`${line}\n`);
          if (typeof onVerboseLine === "function") {
            onVerboseLine(line, "stdout");
          }
        })
      : null;

  const stderrTransform =
    stderrLog || typeof onVerboseLine === "function"
      ? createRedactingLineTransform(secretValues, (line) => {
          stderrLog?.write(`${line}\n`);
          if (typeof onVerboseLine === "function") {
            onVerboseLine(line, "stderr");
          }
        })
      : null;

  const hasStdin = stdinText !== null && stdinText !== undefined;

  let child;
  try {
    child = spawn(resolvedCommand, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });
  } catch (err) {
    await Promise.all([closeWriteStream(stdoutLog), closeWriteStream(stderrLog)]);
    throw err;
  }

  if (child.pid && activePids && typeof activePids.add === "function") {
    activePids.add(child.pid);
  }

  return await new Promise((resolve, reject) => {
    const stdoutChunks = [];
    let stdoutBytes = 0;
    const stderrChunks = [];
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer = null;

    const onAbort = () => {
      aborted = true;
      if (child.pid) {
        killProcessTree(child.pid).catch(() => {});
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    function cleanupTracking() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (child.pid && activePids && typeof activePids.delete === "function") {
        activePids.delete(child.pid);
      }
    }

    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          killProcessTree(child.pid).catch(() => {});
        }
      }, timeoutMs);
    }

    function appendBounded(chunks, currentBytes, data) {
      if (currentBytes >= MAX_CAPTURE_BYTES || !data || data.length === 0) {
        return currentBytes;
      }
      const remaining = MAX_CAPTURE_BYTES - currentBytes;
      if (data.length <= remaining) {
        chunks.push(data);
        return currentBytes + data.length;
      }
      chunks.push(data.subarray(0, remaining));
      return MAX_CAPTURE_BYTES;
    }

    if (hasStdin && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(stdinText));
    }

    child.stdout?.on("data", (chunk) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
      stdoutTransform?.push(chunk);
    });

    child.stderr?.on("data", (chunk) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
      stderrTransform?.push(chunk);
    });

    child.on("error", async (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupTracking();
      stdoutTransform?.flush();
      stderrTransform?.flush();
      await Promise.all([closeWriteStream(stdoutLog), closeWriteStream(stderrLog)]);
      reject(err);
    });

    child.on("close", async (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupTracking();
      stdoutTransform?.flush();
      stderrTransform?.flush();
      await Promise.all([closeWriteStream(stdoutLog), closeWriteStream(stderrLog)]);

      resolve({
        exitCode: typeof code === "number" ? code : null,
        durationMs: Date.now() - startMs,
        timedOut,
        aborted,
        stdoutText: Buffer.concat(stdoutChunks).toString("utf8"),
        stderrText: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function sanitizeLogSegment(segment) {
  return String(segment).replace(/[^A-Za-z0-9._-]+/g, "-");
}

/**
 * Creates a control-plane `exec` callback passed to adapters so adapters never spawn
 * unredacted subprocesses or write unredacted log files directly.
 */
export function createAdapterExec({
  cwd,
  env,
  secretValues = [],
  logDir = null,
  logPrefix = "cmd",
  onVerboseLine = null,
  activePids = null,
  signal = null,
}) {
  let callCount = 0;

  return async function exec({
    command,
    args = [],
    stdinText = null,
    timeoutMs,
    logName = null,
    signal: callSignal = null,
  }) {
    callCount += 1;
    let stdoutFile = null;
    let stderrFile = null;

    if (logDir) {
      const prefix = sanitizeLogSegment(logPrefix || "cmd");
      const suffix = logName ? sanitizeLogSegment(logName) : String(callCount);
      const base = `${prefix}-${suffix}`;
      stdoutFile = path.join(logDir, `${base}.stdout.log`);
      stderrFile = path.join(logDir, `${base}.stderr.log`);
    }

    return await spawnProcess({
      command,
      args,
      cwd,
      env,
      stdinText,
      timeoutMs,
      stdoutFile,
      stderrFile,
      secretValues,
      onVerboseLine,
      activePids,
      signal: callSignal ?? signal,
    });
  };
}

/**
 * Best-effort cleanup of Docker containers labeled `guild.quest=<questId>`.
 */
export async function cleanupDockerContainers(
  questId,
  { exec = null, includeStopped = false } = {}
) {
  if (!questId || typeof questId !== "string") {
    return { removed: [] };
  }

  const runner =
    typeof exec === "function"
      ? exec
      : (opts) =>
          spawnProcess({
            ...opts,
            cwd: process.cwd(),
            env: process.env,
          });

  const psFlag = includeStopped ? "-aq" : "-q";
  let psResult;
  try {
    psResult = await runner({
      command: "docker",
      args: ["ps", psFlag, "--filter", `label=guild.quest=${questId}`],
      timeoutMs: 10000,
    });
  } catch {
    return { removed: [] };
  }

  if (!psResult || psResult.exitCode !== 0) {
    return { removed: [] };
  }

  const ids = psResult.stdoutText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (ids.length === 0) {
    return { removed: [] };
  }

  try {
    const rmResult = await runner({
      command: "docker",
      args: ["rm", "-f", ...ids],
      timeoutMs: 15000,
    });
    if (!rmResult || rmResult.exitCode !== 0) {
      const partial = (rmResult?.stdoutText ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      return { removed: partial };
    }
    const confirmed = rmResult.stdoutText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return { removed: confirmed.length > 0 ? confirmed : ids };
  } catch {
    return { removed: [] };
  }
}

/**
 * Best-effort force removal of a single named or ID-referenced Docker container (`docker rm -f <name>`).
 * Never throws when the container is already removed or the Docker daemon is unavailable.
 */
export async function removeDockerContainer(
  containerName,
  { exec = null, env = process.env, timeoutMs = 10000 } = {}
) {
  if (typeof containerName !== "string" || containerName.trim().length === 0) {
    return { removed: false, detail: "Missing containerName" };
  }
  const trimmed = containerName.trim();
  const runner =
    typeof exec === "function"
      ? exec
      : (opts) =>
          spawnProcess({
            ...opts,
            cwd: process.cwd(),
            env,
          });

  try {
    const res = await runner({
      command: "docker",
      args: ["rm", "-f", trimmed],
      env,
      timeoutMs,
    });
    const removed = Boolean(res && !res.timedOut && res.exitCode === 0);
    const detail = removed
      ? (res.stdoutText || trimmed).trim()
      : (res?.stderrText || res?.stdoutText || `exit ${res?.exitCode ?? "null"}`).trim();
    return { removed, detail };
  } catch (err) {
    return {
      removed: false,
      detail: err?.message || String(err),
    };
  }
}

/**
 * Best-effort teardown of an isolated Docker Compose project and its named volumes
 * (`docker compose -p <projectName> [-f ...] down -v --remove-orphans`).
 * Safely omits `-f` flags if any compose file is missing so teardown still works after
 * worktree or runtime directory deletion.
 */
export async function teardownDockerComposeProject({
  projectName,
  composeFiles = [],
  cwd = process.cwd(),
  env = process.env,
  exec = null,
} = {}) {
  if (typeof projectName !== "string" || projectName.trim().length === 0) {
    return { ok: false, exitCode: null, detail: "Missing projectName" };
  }

  const trimmedProject = projectName.trim();
  const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  const useFiles =
    Array.isArray(composeFiles) &&
    composeFiles.length > 0 &&
    composeFiles.every((f) => typeof f === "string" && f.length > 0 && fs.existsSync(f));

  const args = ["compose", "-p", trimmedProject];
  if (useFiles) {
    for (const f of composeFiles) {
      args.push("-f", f);
    }
  }
  args.push("down", "-v", "--remove-orphans");

  const runner =
    typeof exec === "function"
      ? exec
      : (opts) =>
          spawnProcess({
            ...opts,
            cwd: effectiveCwd,
            env,
          });

  try {
    const res = await runner({
      command: "docker",
      args,
      cwd: effectiveCwd,
      env,
      timeoutMs: 30000,
    });
    const ok = Boolean(res && !res.timedOut && res.exitCode === 0);
    const detail = ok
      ? `Tore down Compose project "${trimmedProject}"`
      : (res?.stderrText || res?.stdoutText || `exit ${res?.exitCode ?? "null"}`).trim();
    return {
      ok,
      exitCode: res?.exitCode ?? null,
      detail,
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: null,
      detail: err?.message || String(err),
    };
  }
}
