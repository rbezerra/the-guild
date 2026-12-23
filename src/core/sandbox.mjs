// @ts-check
/**
 * Docker-backed containerized execution backend for `workspace_write` Artificer turns.
 * Enforces host-filesystem isolation, read-only `.git` masking (for both standard checkouts
 * and linked `git worktree` checkouts), allowlisted container env forwarding with zero
 * secret-value argv exposure, streaming redaction, and deterministic container teardown.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertSandboxImageConfigured } from "../config/manifest.mjs";
import { lookupEnv, removeDockerContainer, spawnProcess } from "./process.mjs";
import { collectSecretValues, redact } from "./redactor.mjs";
import {
  DEFAULT_ARTIFICER_SANDBOX,
  RESERVED_SANDBOX_ENV_KEYS,
  hasPosixPathOverlap,
  isValidContainerPosixPath,
} from "./validators.mjs";

const SANDBOX_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const RESERVED_SANDBOX_ENV_UPPER = new Set(
  RESERVED_SANDBOX_ENV_KEYS.map((key) => key.toUpperCase())
);

const DOCKER_CLIENT_ALLOWLIST_VARS = Object.freeze([
  "PATH",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
]);

const CONTAINER_PROXY_VARS = Object.freeze([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);

const LINUX_SCM_NEUTRALIZER_ENTRIES = Object.freeze([
  ["GH_CONFIG_DIR", "/guild-empty/gh"],
  ["GIT_CONFIG_NOSYSTEM", "1"],
  ["XDG_CONFIG_HOME", "/guild-empty/xdg"],
  ["GIT_CONFIG_GLOBAL", "/dev/null"],
  ["GIT_TERMINAL_PROMPT", "0"],
  ["GIT_ASKPASS", ""],
  ["SSH_AUTH_SOCK", ""],
  ["GIT_SSH_COMMAND", "false"],
  ["GIT_CONFIG_COUNT", "2"],
  ["GIT_CONFIG_KEY_0", "credential.helper"],
  ["GIT_CONFIG_VALUE_0", ""],
  ["GIT_CONFIG_KEY_1", "core.sshCommand"],
  ["GIT_CONFIG_VALUE_1", "false"],
]);

/**
 * @param {string} message
 * @param {string} code
 * @param {Record<string, any>} [extra]
 * @returns {import("./types.mjs").GuildError}
 */
function createSandboxError(message, code, extra = {}) {
  const err = /** @type {import("./types.mjs").GuildError} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Shared CLI parser for `--sandbox`, `--no-sandbox`, and `--sandbox-image`.
 * @param {Record<string, any>} values
 * @param {{ write: (chunk: string) => any }} stderr
 * @returns {{ ok: true, sandbox: boolean | undefined, sandboxImage: string | undefined } | { ok: false }}
 */
export function parseSandboxCliFlags(values = {}, stderr = process.stderr) {
  if (values.sandbox && values["no-sandbox"]) {
    stderr.write("Cannot pass both --sandbox and --no-sandbox.\n");
    return { ok: false };
  }
  const sandbox = values.sandbox ? true : values["no-sandbox"] ? false : undefined;

  /** @type {string | undefined} */
  let sandboxImage;
  if (values["sandbox-image"] !== undefined) {
    const raw = values["sandbox-image"];
    if (typeof raw !== "string") {
      stderr.write("Invalid --sandbox-image: expected a non-empty Docker image string.\n");
      return { ok: false };
    }
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.includes("\0") ||
      /\s/.test(trimmed) ||
      trimmed.startsWith("-") ||
      !SANDBOX_IMAGE_RE.test(trimmed)
    ) {
      stderr.write(
        `Invalid --sandbox-image "${raw}": expected a non-empty Docker image reference without whitespace, NUL, or leading '-'.\n`
      );
      return { ok: false };
    }
    sandboxImage = trimmed;
  }

  return { ok: true, sandbox, sandboxImage };
}

/**
 * Normalizes a host path for Docker `--mount type=bind,source=...,target=...` CSV syntax,
 * rejecting characters that break or inject Docker mount options (`,`, `"`, `\0`).
 * @param {string} hostPath
 * @returns {string}
 */
export function toDockerPosixPath(hostPath) {
  if (typeof hostPath !== "string" || hostPath.trim().length === 0) {
    throw createSandboxError(
      "Mount host path must be a non-empty string.",
      "SANDBOX_INVALID_MOUNT_PATH"
    );
  }
  if (hostPath.includes("\0") || hostPath.includes(",") || hostPath.includes('"')) {
    throw createSandboxError(
      `Invalid Docker bind-mount host path "${hostPath}": must not contain NUL, ',', or '"'.`,
      "SANDBOX_INVALID_MOUNT_PATH"
    );
  }
  return hostPath.replace(/\\/g, "/");
}

/**
 * Generates a unique, Docker-legal container name matching `/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/`.
 * @param {string} questId
 * @param {string} [stepLabel]
 * @returns {string}
 */
export function buildSandboxContainerName(questId, stepLabel = "artificer") {
  const questHash8 = crypto
    .createHash("sha256")
    .update(String(questId || "quest"), "utf8")
    .digest("hex")
    .slice(0, 8);
  const sanitizedStep =
    String(stepLabel || "artificer")
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[-._]+|[-._]+$/g, "")
      .slice(0, 24) || "artificer";
  const rand6 = crypto.randomBytes(3).toString("hex");
  return `guild-sbx-${questHash8}-${sanitizedStep}-${rand6}`;
}

/**
 * Inspects `<workspacePath>/.git` on the host to decide how to shadow it read-only
 * inside the container. Fails closed on symlinks or unsupported special file types.
 * @param {string} workspacePath
 * @returns {{ kind: "directory" | "file" | "none" }}
 */
export function inspectGitMaskMode(workspacePath) {
  const dotGitPath = path.join(workspacePath, ".git");
  let stat;
  try {
    stat = fs.lstatSync(dotGitPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { kind: "none" };
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    throw createSandboxError(
      `Refusing to sandbox workspace "${workspacePath}": "${dotGitPath}" is a symlink.`,
      "SANDBOX_GIT_SYMLINK"
    );
  }
  if (stat.isDirectory()) {
    return { kind: "directory" };
  }
  if (stat.isFile()) {
    return { kind: "file" };
  }

  throw createSandboxError(
    `Refusing to sandbox workspace "${workspacePath}": "${dotGitPath}" is neither a regular file nor a directory.`,
    "SANDBOX_INVALID_GIT_ENTRY"
  );
}

/**
 * Resolves `--user` spec for Docker invocation.
 * Defaults to `"<uid>:<gid>"` on Linux when `user === "auto"`, and `null` on Windows/macOS.
 * @param {Record<string, any> | null | undefined} sandboxConfig
 * @param {{
 *   platform?: NodeJS.Platform | string,
 *   getuid?: (() => number) | undefined,
 *   getgid?: (() => number) | undefined,
 * }} [options]
 * @returns {string | null}
 */
export function resolveContainerUser(
  sandboxConfig,
  { platform = process.platform, getuid = process.getuid, getgid = process.getgid } = {}
) {
  const raw = sandboxConfig?.user;
  if (raw === null || raw === undefined) {
    return null;
  }
  if (raw === "auto") {
    if (platform === "linux" && typeof getuid === "function" && typeof getgid === "function") {
      return `${getuid()}:${getgid()}`;
    }
    return null;
  }
  return String(raw);
}

/**
 * Builds the `docker` client environment, container `-e` flags (passing host/secret vars by
 * name only so secret values never appear in `argv`), and secret values for redaction.
 * @param {{
 *   baseEnv?: Record<string, string | undefined>,
 *   requiredEnvVars?: { passthrough?: string[], secret?: string[] },
 *   sandboxConfig?: Record<string, any>,
 *   resolvedUser?: string | null,
 *   secretEnvNames?: string[],
 *   extraSecretValues?: string[],
 * }} [params]
 * @returns {{
 *   dockerClientEnv: Record<string, string>,
 *   envFlags: string[],
 *   secretValues: string[],
 * }}
 */
export function buildContainerEnv({
  baseEnv = process.env,
  requiredEnvVars = {},
  sandboxConfig = {},
  resolvedUser = null,
  secretEnvNames = [],
  extraSecretValues = [],
} = {}) {
  /** @type {Record<string, string>} */
  const dockerClientEnv = {};

  for (const name of DOCKER_CLIENT_ALLOWLIST_VARS) {
    const val = lookupEnv(baseEnv, name);
    if (val !== undefined) {
      dockerClientEnv[name] = String(val);
    }
  }

  /** @type {string[]} */
  const envFlags = [];
  /** @type {Set<string>} */
  const seenForwarded = new Set();

  const adapterPassthrough = Array.isArray(requiredEnvVars?.passthrough)
    ? requiredEnvVars.passthrough
    : [];
  const adapterSecrets = Array.isArray(requiredEnvVars?.secret) ? requiredEnvVars.secret : [];
  const localPassthrough = Array.isArray(sandboxConfig?.passthroughEnv)
    ? sandboxConfig.passthroughEnv
    : [];

  /** @param {string} name */
  const forwardHostVarByName = (name) => {
    if (typeof name !== "string" || name.length === 0) {
      return;
    }
    const upper = name.toUpperCase();
    if (RESERVED_SANDBOX_ENV_UPPER.has(upper) || seenForwarded.has(name)) {
      return;
    }
    const val = lookupEnv(baseEnv, name);
    if (val === undefined) {
      return;
    }
    seenForwarded.add(name);
    dockerClientEnv[name] = String(val);
    envFlags.push("-e", name);
  };

  for (const name of CONTAINER_PROXY_VARS) {
    forwardHostVarByName(name);
  }
  for (const name of [...adapterPassthrough, ...adapterSecrets, ...localPassthrough]) {
    forwardHostVarByName(name);
  }

  const staticEnv =
    sandboxConfig?.env && typeof sandboxConfig.env === "object" && !Array.isArray(sandboxConfig.env)
      ? sandboxConfig.env
      : {};
  const hasExplicitHome = Object.keys(staticEnv).some((k) => k.toUpperCase() === "HOME");

  if (resolvedUser && !hasExplicitHome) {
    envFlags.push("-e", "HOME=/tmp");
  }

  for (const [key, val] of Object.entries(staticEnv)) {
    if (typeof key !== "string" || key.length === 0) {
      continue;
    }
    if (RESERVED_SANDBOX_ENV_UPPER.has(key.toUpperCase())) {
      continue;
    }
    envFlags.push("-e", `${key}=${String(val)}`);
  }

  // Append Linux SCM/SSH neutralizers last so static/passthrough env can never override them.
  for (const [key, val] of LINUX_SCM_NEUTRALIZER_ENTRIES) {
    envFlags.push("-e", `${key}=${val}`);
  }

  const collectedSecrets = collectSecretValues(baseEnv, [
    ...adapterSecrets,
    ...localPassthrough,
    ...(Array.isArray(secretEnvNames) ? secretEnvNames : []),
  ]);
  const secretValues = [
    ...new Set([
      ...collectedSecrets,
      ...(Array.isArray(extraSecretValues)
        ? extraSecretValues.filter((s) => typeof s === "string" && s.length > 0)
        : []),
    ]),
  ];

  return {
    dockerClientEnv,
    envFlags,
    secretValues,
  };
}

/**
 * @param {string} targetPath
 * @returns {boolean}
 */
function isValidNonRootMountTarget(targetPath) {
  if (!isValidContainerPosixPath(targetPath)) {
    return false;
  }
  if (targetPath === "/" || targetPath.includes(",") || targetPath.includes('"')) {
    return false;
  }
  return true;
}

/**
 * @param {string} p
 * @returns {string}
 */
function normalizePosixTarget(p) {
  return p === "/" ? "/" : p.replace(/\/+$/, "");
}

/**
 * Validates that every bind-mount host source exists on disk and that no container
 * mount targets collide or overlap (bidirectionally) with workspace, `.git`, prompt dir,
 * or each other.
 * @param {{
 *   containerRepoPath?: string,
 *   containerPromptDir?: string,
 *   promptMounts?: Array<{ hostPath: string, containerPath: string }>,
 *   extraMounts?: Array<{ source: string, target: string, readonly?: boolean }>,
 * }} params
 * @returns {{
 *   promptMounts: Array<{ hostPath: string, containerPath: string }>,
 *   extraMounts: Array<{ source: string, target: string, readonly: boolean }>,
 * }}
 */
export function validateContainerMounts({
  containerRepoPath = DEFAULT_ARTIFICER_SANDBOX.containerRepoPath,
  containerPromptDir = DEFAULT_ARTIFICER_SANDBOX.containerPromptDir,
  promptMounts = [],
  extraMounts = [],
}) {
  if (!isValidNonRootMountTarget(containerRepoPath)) {
    throw createSandboxError(
      `Invalid containerRepoPath "${containerRepoPath}".`,
      "SANDBOX_INVALID_MOUNT_PATH"
    );
  }
  if (!isValidNonRootMountTarget(containerPromptDir)) {
    throw createSandboxError(
      `Invalid containerPromptDir "${containerPromptDir}".`,
      "SANDBOX_INVALID_MOUNT_PATH"
    );
  }
  const normRepo = normalizePosixTarget(containerRepoPath);
  const normGit = `${normRepo}/.git`;
  const normPromptDir = normalizePosixTarget(containerPromptDir);

  if (hasPosixPathOverlap(normRepo, normPromptDir)) {
    throw createSandboxError(
      `containerPromptDir "${normPromptDir}" overlaps containerRepoPath "${normRepo}".`,
      "SANDBOX_MOUNT_CONFLICT"
    );
  }

  /** @type {Array<{ hostPath: string, containerPath: string }>} */
  const validatedPrompts = [];
  /** @type {Set<string>} */
  const seenPromptTargets = new Set();

  for (const entry of Array.isArray(promptMounts) ? promptMounts : []) {
    toDockerPosixPath(entry.hostPath);
    if (!fs.existsSync(entry.hostPath)) {
      throw createSandboxError(
        `Sandbox prompt mount source does not exist: "${entry.hostPath}".`,
        "SANDBOX_MOUNT_SOURCE_MISSING",
        { source: entry.hostPath }
      );
    }
    if (!isValidNonRootMountTarget(entry.containerPath)) {
      throw createSandboxError(
        `Invalid prompt mount target "${entry.containerPath}".`,
        "SANDBOX_INVALID_MOUNT_PATH"
      );
    }
    const normTarget = normalizePosixTarget(entry.containerPath);
    if (seenPromptTargets.has(normTarget)) {
      throw createSandboxError(
        `Duplicate sandbox prompt mount target "${normTarget}".`,
        "SANDBOX_MOUNT_CONFLICT"
      );
    }
    if (hasPosixPathOverlap(normTarget, normRepo) || hasPosixPathOverlap(normTarget, normGit)) {
      throw createSandboxError(
        `Prompt mount target "${normTarget}" overlaps containerRepoPath "${normRepo}".`,
        "SANDBOX_MOUNT_CONFLICT"
      );
    }
    seenPromptTargets.add(normTarget);
    validatedPrompts.push({
      hostPath: entry.hostPath,
      containerPath: normTarget,
    });
  }

  /** @type {Array<{ source: string, target: string, readonly: boolean }>} */
  const validatedExtra = [];
  /** @type {string[]} */
  const seenExtraTargets = [];

  for (const entry of Array.isArray(extraMounts) ? extraMounts : []) {
    toDockerPosixPath(entry.source);
    if (!fs.existsSync(entry.source)) {
      throw createSandboxError(
        `Sandbox extra mount source does not exist on host: "${entry.source}".`,
        "SANDBOX_MOUNT_SOURCE_MISSING",
        { source: entry.source }
      );
    }
    if (!isValidNonRootMountTarget(entry.target)) {
      throw createSandboxError(
        `Invalid extra mount target "${entry.target}".`,
        "SANDBOX_INVALID_MOUNT_PATH"
      );
    }
    const normTarget = normalizePosixTarget(entry.target);
    if (
      hasPosixPathOverlap(normTarget, normRepo) ||
      hasPosixPathOverlap(normTarget, normGit) ||
      hasPosixPathOverlap(normTarget, normPromptDir)
    ) {
      throw createSandboxError(
        `Extra mount target "${normTarget}" overlaps reserved container path ("${normRepo}" or "${normPromptDir}").`,
        "SANDBOX_MOUNT_CONFLICT"
      );
    }
    for (const pTarget of seenPromptTargets) {
      if (hasPosixPathOverlap(normTarget, pTarget)) {
        throw createSandboxError(
          `Extra mount target "${normTarget}" overlaps prompt mount "${pTarget}".`,
          "SANDBOX_MOUNT_CONFLICT"
        );
      }
    }
    const prevOverlap = seenExtraTargets.find((existing) =>
      hasPosixPathOverlap(normTarget, existing)
    );
    if (prevOverlap) {
      throw createSandboxError(
        `Extra mount target "${normTarget}" duplicates or overlaps "${prevOverlap}".`,
        "SANDBOX_MOUNT_CONFLICT"
      );
    }
    seenExtraTargets.push(normTarget);
    validatedExtra.push({
      source: entry.source,
      target: normTarget,
      readonly: entry.readonly !== false,
    });
  }

  return {
    promptMounts: validatedPrompts,
    extraMounts: validatedExtra,
  };
}

/**
 * Pure builder producing the exact `docker` CLI argument vector for an ephemeral Artificer sandbox.
 * @param {{
 *   image: string,
 *   containerName: string,
 *   questId: string,
 *   step?: string | null,
 *   workspacePath: string,
 *   gitMaskMode?: { kind: "directory" | "file" | "none" },
 *   runtimeDirs: { emptyGitMaskDir: string, emptyGitMaskFile: string },
 *   promptMounts?: Array<{ hostPath: string, containerPath: string }>,
 *   extraMounts?: Array<{ source: string, target: string, readonly?: boolean }>,
 *   sandboxConfig?: Record<string, any>,
 *   resolvedUser?: string | null,
 *   envFlags?: string[],
 *   containerCommand: string,
 *   containerArgs?: string[],
 *   hasStdin?: boolean,
 * }} params
 * @returns {string[]}
 */
export function buildDockerRunArgs({
  image,
  containerName,
  questId,
  step = null,
  workspacePath,
  gitMaskMode = { kind: "none" },
  runtimeDirs,
  promptMounts = [],
  extraMounts = [],
  sandboxConfig = {},
  resolvedUser = null,
  envFlags = [],
  containerCommand,
  containerArgs = [],
  hasStdin = false,
}) {
  const containerRepoPath = normalizePosixTarget(
    sandboxConfig?.containerRepoPath || DEFAULT_ARTIFICER_SANDBOX.containerRepoPath
  );

  /** @type {string[]} */
  const args = ["run", "--rm", "--init"];
  if (hasStdin) {
    args.push("-i");
  }

  args.push("--name", containerName);
  args.push("--label", `guild.quest=${questId}`);
  args.push("--label", "guild.role=artificer");
  args.push("--label", "guild.sandbox=artificer");
  if (typeof step === "string" && step.trim().length > 0) {
    args.push("--label", `guild.step=${step.trim()}`);
  }

  args.push("--workdir", containerRepoPath);

  if (sandboxConfig?.dropCapabilities !== false) {
    args.push("--cap-drop=ALL", "--security-opt=no-new-privileges:true");
  }
  if (sandboxConfig?.readOnlyRootfs === true) {
    args.push("--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m,mode=1777");
  }
  if (typeof sandboxConfig?.network === "string" && sandboxConfig.network.length > 0) {
    args.push("--network", sandboxConfig.network);
  }
  if (typeof resolvedUser === "string" && resolvedUser.length > 0) {
    args.push("--user", resolvedUser);
  }
  if (typeof sandboxConfig?.cpus === "number" && Number.isFinite(sandboxConfig.cpus)) {
    args.push("--cpus", String(sandboxConfig.cpus));
  }
  if (typeof sandboxConfig?.memory === "string" && sandboxConfig.memory.length > 0) {
    args.push("--memory", sandboxConfig.memory);
  }
  if (Number.isInteger(sandboxConfig?.pidsLimit)) {
    args.push("--pids-limit", String(sandboxConfig.pidsLimit));
  }

  // Mount target repository/worktree first.
  args.push(
    "--mount",
    `type=bind,source=${toDockerPosixPath(workspacePath)},target=${containerRepoPath}`
  );

  // Shadow `<containerRepoPath>/.git` read-only immediately after workspace mount.
  if (gitMaskMode?.kind === "directory") {
    args.push(
      "--mount",
      `type=bind,source=${toDockerPosixPath(runtimeDirs.emptyGitMaskDir)},target=${containerRepoPath}/.git,readonly`
    );
  } else if (gitMaskMode?.kind === "file") {
    args.push(
      "--mount",
      `type=bind,source=${toDockerPosixPath(runtimeDirs.emptyGitMaskFile)},target=${containerRepoPath}/.git,readonly`
    );
  }

  for (const pm of promptMounts) {
    args.push(
      "--mount",
      `type=bind,source=${toDockerPosixPath(pm.hostPath)},target=${pm.containerPath},readonly`
    );
  }

  for (const em of extraMounts) {
    const roSuffix = em.readonly !== false ? ",readonly" : "";
    args.push(
      "--mount",
      `type=bind,source=${toDockerPosixPath(em.source)},target=${em.target}${roSuffix}`
    );
  }

  if (Array.isArray(envFlags) && envFlags.length > 0) {
    args.push(...envFlags);
  }

  args.push(image, containerCommand, ...(Array.isArray(containerArgs) ? containerArgs : []));
  return args;
}

/**
 * Defensive guard ensuring a container command is a Linux/POSIX executable name or path,
 * never a Windows host path or batch shim.
 * @param {string} command
 */
function assertSafeContainerBinary(command) {
  if (
    typeof command !== "string" ||
    command.trim().length === 0 ||
    command.includes("\0") ||
    command.includes("\\") ||
    /^[A-Za-z]:/.test(command) ||
    /\.(?:exe|cmd|bat)$/i.test(command.trim())
  ) {
    throw createSandboxError(
      `Invalid container adapter binary "${String(command)}": expected a Linux executable name or POSIX path inside the container (not a Windows host path or .exe/.cmd/.bat).`,
      "SANDBOX_INVALID_CONTAINER_BINARY"
    );
  }
}

/**
 * @param {string} segment
 * @returns {string}
 */
function sanitizeLogSegment(segment) {
  return String(segment).replace(/[^A-Za-z0-9._-]+/g, "-");
}

/**
 * Creates a control-plane `exec` callback that runs adapter commands inside ephemeral
 * Docker containers with per-call unique `--name`s, streaming secret redaction, and
 * guaranteed `docker rm -f` cleanup on timeout, abort, or spawn error.
 * @param {{
 *   questId: string,
 *   step?: string | null,
 *   workspacePath: string,
 *   runtimeDirs: { emptyGitMaskDir: string, emptyGitMaskFile: string },
 *   promptMounts?: Array<{ hostPath: string, containerPath: string }>,
 *   sandboxConfig: Record<string, any>,
 *   baseEnv?: Record<string, string | undefined>,
 *   requiredEnvVars?: { passthrough?: string[], secret?: string[] },
 *   secretEnvNames?: string[],
 *   extraSecretValues?: string[],
 *   logDir?: string | null,
 *   logPrefix?: string,
 *   onVerboseLine?: ((line: string, stream: string) => void) | null,
 *   activePids?: Set<number> | null,
 *   activeContainers?: Set<string> | null,
 *   signal?: AbortSignal | null,
 *   spawnFn?: typeof spawnProcess,
 *   removeContainerFn?: typeof removeDockerContainer,
 * }} options
 */
export function createContainerizedAdapterExec({
  questId,
  step = null,
  workspacePath,
  runtimeDirs,
  promptMounts = [],
  sandboxConfig,
  baseEnv = process.env,
  requiredEnvVars = {},
  secretEnvNames = [],
  extraSecretValues = [],
  logDir = null,
  logPrefix = "artificer",
  onVerboseLine = null,
  activePids = null,
  activeContainers = null,
  signal = null,
  spawnFn = spawnProcess,
  removeContainerFn = removeDockerContainer,
}) {
  let callCount = 0;

  /**
   * @param {{
   *   command: string,
   *   args?: string[],
   *   stdinText?: string | null,
   *   timeoutMs?: number,
   *   logName?: string | null,
   *   signal?: AbortSignal | null,
   * }} callOpts
   */
  return async function exec({
    command,
    args = [],
    stdinText = null,
    timeoutMs,
    logName = null,
    signal: callSignal = null,
  }) {
    const effectiveSignal = callSignal ?? signal;
    if (effectiveSignal?.aborted) {
      return {
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        aborted: true,
        stdoutText: "",
        stderrText: "",
      };
    }

    assertSandboxImageConfigured(sandboxConfig);
    assertSafeContainerBinary(command);

    if (typeof workspacePath !== "string" || !fs.existsSync(workspacePath)) {
      throw createSandboxError(
        `Sandbox workspace path does not exist on host: "${String(workspacePath)}".`,
        "SANDBOX_MOUNT_SOURCE_MISSING",
        { source: workspacePath }
      );
    }

    const gitMaskMode = inspectGitMaskMode(workspacePath);
    const containerRepoPath =
      sandboxConfig?.containerRepoPath || DEFAULT_ARTIFICER_SANDBOX.containerRepoPath;
    const containerPromptDir =
      sandboxConfig?.containerPromptDir || DEFAULT_ARTIFICER_SANDBOX.containerPromptDir;

    const validatedMounts = validateContainerMounts({
      containerRepoPath,
      containerPromptDir,
      promptMounts,
      extraMounts: Array.isArray(sandboxConfig?.mounts) ? sandboxConfig.mounts : [],
    });

    const resolvedUser = resolveContainerUser(sandboxConfig);
    const { dockerClientEnv, envFlags, secretValues } = buildContainerEnv({
      baseEnv,
      requiredEnvVars,
      sandboxConfig,
      resolvedUser,
      secretEnvNames,
      extraSecretValues,
    });

    callCount += 1;
    let stdoutFile = null;
    let stderrFile = null;
    if (logDir) {
      const prefix = sanitizeLogSegment(logPrefix || "artificer");
      const suffix = logName ? sanitizeLogSegment(logName) : String(callCount);
      const base = `${prefix}-${suffix}`;
      stdoutFile = path.join(logDir, `${base}.stdout.log`);
      stderrFile = path.join(logDir, `${base}.stderr.log`);
    }

    // Mint a fresh unique container name per exec() call so rate-limit retries never collide.
    const effectiveStep = step || logName || "artificer";
    const containerName = buildSandboxContainerName(questId, effectiveStep);
    const hasStdin = stdinText !== null && stdinText !== undefined;
    const dockerArgs = buildDockerRunArgs({
      image: sandboxConfig.image,
      containerName,
      questId,
      step: effectiveStep,
      workspacePath,
      gitMaskMode,
      runtimeDirs,
      promptMounts: validatedMounts.promptMounts,
      extraMounts: validatedMounts.extraMounts,
      sandboxConfig,
      resolvedUser,
      envFlags,
      containerCommand: command,
      containerArgs: args,
      hasStdin,
    });

    if (activeContainers && typeof activeContainers.add === "function") {
      activeContainers.add(containerName);
    }

    try {
      const result = await spawnFn({
        command: "docker",
        args: dockerArgs,
        cwd: workspacePath,
        env: dockerClientEnv,
        stdinText,
        timeoutMs,
        stdoutFile,
        stderrFile,
        secretValues,
        onVerboseLine,
        activePids,
        signal: effectiveSignal,
      });

      if (result?.timedOut || result?.aborted || effectiveSignal?.aborted) {
        await removeContainerFn(containerName, { env: dockerClientEnv }).catch(() => {});
      }

      return result;
    } catch (err) {
      await removeContainerFn(containerName, { env: dockerClientEnv }).catch(() => {});
      throw err;
    } finally {
      if (activeContainers && typeof activeContainers.delete === "function") {
        activeContainers.delete(containerName);
      }
    }
  };
}

/**
 * Probes Docker sandbox prerequisites for `guild doctor` without duplicating `docker info`.
 * @param {{
 *   sandboxConfig: Record<string, any>,
 *   adapterName: string,
 *   containerBinary: string,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   secretValues?: string[],
 *   checkDaemon?: boolean,
 *   daemonOk?: boolean,
 *   spawnFn?: typeof spawnProcess,
 *   onCheckEvent?: ((ev: { phase: "started" | "done", step: string, label: string, detail?: string, ok?: boolean, durationMs?: number }) => void) | null,
 * }} params
 * @returns {Promise<Array<{ name: string, ok: boolean, details: string }>>}
 */
export async function probeSandboxPrerequisites({
  sandboxConfig,
  adapterName,
  containerBinary,
  cwd = process.cwd(),
  env = process.env,
  secretValues = [],
  checkDaemon = true,
  daemonOk = true,
  spawnFn = spawnProcess,
  onCheckEvent = null,
}) {
  /** @type {Array<{ name: string, ok: boolean, details: string }>} */
  const checks = [];
  let effectiveDaemonOk = Boolean(daemonOk);

  if (checkDaemon) {
    const start = Date.now();
    onCheckEvent?.({
      phase: "started",
      step: "docker",
      label: "Checking docker",
      detail: "docker info",
    });
    try {
      const res = await spawnFn({
        command: "docker",
        args: ["info", "--format", "{{.ServerVersion}}"],
        cwd,
        env,
        timeoutMs: 15000,
      });
      effectiveDaemonOk = Boolean(!res.timedOut && res.exitCode === 0);
      checks.push({
        name: "docker",
        ok: effectiveDaemonOk,
        details: effectiveDaemonOk
          ? `Docker server ${res.stdoutText.trim() || "ready"}`
          : redact(
              (res.stderrText || res.stdoutText || `exit ${res.exitCode}`).trim(),
              secretValues
            ),
      });
    } catch (err) {
      effectiveDaemonOk = false;
      checks.push({
        name: "docker",
        ok: false,
        details: redact(err?.message || String(err), secretValues),
      });
    }
    onCheckEvent?.({
      phase: "done",
      step: "docker",
      label: "docker",
      ok: effectiveDaemonOk,
      durationMs: Date.now() - start,
    });
  }

  // 1) Sandbox image check
  const imageStart = Date.now();
  const image =
    typeof sandboxConfig?.image === "string" && sandboxConfig.image.trim().length > 0
      ? sandboxConfig.image.trim()
      : null;

  onCheckEvent?.({
    phase: "started",
    step: "sandbox_image",
    label: "Checking sandbox image",
    detail: image ?? "<unconfigured>",
  });

  let imageOk = false;
  if (!effectiveDaemonOk) {
    checks.push({
      name: "sandbox image",
      ok: false,
      details: "Skipped (Docker daemon unavailable)",
    });
  } else if (!image) {
    checks.push({
      name: "sandbox image",
      ok: false,
      details: "SANDBOX_IMAGE_REQUIRED: artificerSandbox.image is not configured",
    });
  } else {
    try {
      const imgRes = await spawnFn({
        command: "docker",
        args: ["image", "inspect", image, "--format", "{{.Id}}"],
        cwd,
        env,
        timeoutMs: 15000,
      });
      imageOk = Boolean(!imgRes.timedOut && imgRes.exitCode === 0);
      checks.push({
        name: "sandbox image",
        ok: imageOk,
        details: imageOk
          ? `${image} (${imgRes.stdoutText.trim().slice(0, 19) || "present"})`
          : redact(
              (imgRes.stderrText || imgRes.stdoutText || `image not found: ${image}`).trim(),
              secretValues
            ),
      });
    } catch (err) {
      imageOk = false;
      checks.push({
        name: "sandbox image",
        ok: false,
        details: redact(err?.message || String(err), secretValues),
      });
    }
  }
  onCheckEvent?.({
    phase: "done",
    step: "sandbox_image",
    label: "sandbox image",
    ok: imageOk,
    durationMs: Date.now() - imageStart,
  });

  // 2) Sandbox adapter CLI availability inside container
  const adapterCheckName = `sandbox adapter (${adapterName})`;
  const adapterStart = Date.now();
  onCheckEvent?.({
    phase: "started",
    step: `sandbox_adapter:${adapterName}`,
    label: `Checking ${adapterCheckName}`,
    detail: containerBinary,
  });

  let adapterOk = false;
  if (!effectiveDaemonOk) {
    checks.push({
      name: adapterCheckName,
      ok: false,
      details: "Skipped (Docker daemon unavailable)",
    });
  } else if (!imageOk || !image) {
    checks.push({
      name: adapterCheckName,
      ok: false,
      details: "Skipped (sandbox image unavailable)",
    });
  } else {
    try {
      const probeRes = await spawnFn({
        command: "docker",
        args: [
          "run",
          "--rm",
          "--label",
          "guild.sandbox=doctor-probe",
          "--network",
          "none",
          image,
          containerBinary,
          "--version",
        ],
        cwd,
        env,
        timeoutMs: 20000,
      });
      adapterOk = Boolean(!probeRes.timedOut && probeRes.exitCode === 0);
      const versionLine =
        String(probeRes.stdoutText || "")
          .trim()
          .split(/\r?\n/)[0]
          ?.trim() || "ready";
      checks.push({
        name: adapterCheckName,
        ok: adapterOk,
        details: adapterOk
          ? redact(`${containerBinary} (${versionLine})`, secretValues)
          : redact(
              (probeRes.stderrText || probeRes.stdoutText || `exit ${probeRes.exitCode}`).trim(),
              secretValues
            ),
      });
    } catch (err) {
      adapterOk = false;
      checks.push({
        name: adapterCheckName,
        ok: false,
        details: redact(err?.message || String(err), secretValues),
      });
    }
  }
  onCheckEvent?.({
    phase: "done",
    step: `sandbox_adapter:${adapterName}`,
    label: adapterCheckName,
    ok: adapterOk,
    durationMs: Date.now() - adapterStart,
  });

  return checks;
}
