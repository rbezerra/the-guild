import fs from "node:fs";
import path from "node:path";
import { resolveWorktreeGitDirs } from "./git.mjs";
import { computeStringSha256 } from "./store.mjs";

const COMPOSE_SUBCOMMANDS = new Set([
  "run",
  "exec",
  "up",
  "down",
  "ps",
  "logs",
  "build",
  "start",
  "stop",
  "restart",
  "config",
]);

/**
 * @param {string} message
 * @param {string} code
 * @param {Record<string, any>} [extra]
 * @returns {import("./types.mjs").GuildError}
 */
function createComposeError(message, code, extra = {}) {
  const err = /** @type {import("./types.mjs").GuildError} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function toPosixPath(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

function canonicalizeForContainment(targetPath) {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    suffix.unshift(path.basename(current));
    current = parent;
  }
  let realBase = current;
  try {
    realBase = fs.realpathSync(current);
  } catch {
    realBase = current;
  }
  const joined = suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
  const posix = joined.replace(/\\/g, "/");
  const trimmed = posix.length > 3 ? posix.replace(/\/+$/, "") : posix;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Renders and sanitizes a Docker Compose project name from `template` and quest metadata.
 * Output always satisfies Docker Compose's `/^[a-z0-9][a-z0-9_-]*$/` syntax (max 63 chars).
 */
export function renderComposeProjectName(
  template = "{repo_slug}-q{slot}",
  { repoSlug = "guild", slot = 1, issueNumber = 0, questId = "" } = {}
) {
  const questHash = computeStringSha256(String(questId ?? "")).slice(0, 8);
  const vars = {
    repo_slug: String(repoSlug ?? ""),
    slot: String(slot ?? 1),
    issue_number: String(issueNumber ?? 0),
    quest_hash: questHash,
  };

  const rendered = String(template || "{repo_slug}-q{slot}").replace(
    /\{(repo_slug|slot|issue_number|quest_hash)\}/g,
    (_full, key) => vars[key] ?? ""
  );

  let sanitized = rendered
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 63);

  if (!sanitized || !/^[a-z0-9]/.test(sanitized)) {
    const safeSlot = String(slot ?? 1).replace(/[^a-z0-9]/gi, "") || "1";
    sanitized = `guild-q${safeSlot}`;
  }
  return sanitized;
}

/**
 * Computes slot-offset host port env vars (`basePort + slot * portOffsetStep`).
 * Throws `PORT_OUT_OF_RANGE` if any computed port is outside `1..65535`.
 */
export function computeSlotPortEnv(portEnvVars = {}, slot = 1, portOffsetStep = 100) {
  const result = {};
  if (!portEnvVars || typeof portEnvVars !== "object") {
    return result;
  }
  for (const [envKey, basePort] of Object.entries(portEnvVars)) {
    const port = basePort + slot * portOffsetStep;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw createComposeError(
        `Computed port ${port} for ${envKey} (base=${basePort}, slot=${slot}, step=${portOffsetStep}) is outside 1..65535.`,
        "PORT_OUT_OF_RANGE",
        { envKey, basePort, slot, portOffsetStep, port }
      );
    }
    result[envKey] = String(port);
  }
  return result;
}

/**
 * Pure identity helper computing `{ projectName, portEnv }` for a worktree slot without
 * requiring `<worktreePath>/.git` to exist on disk yet. Returns `null` if disabled.
 */
export function computeWorktreeComposeIdentity({
  repoSlug,
  issueNumber,
  questId,
  slot,
  dockerComposeConfig,
} = {}) {
  if (!dockerComposeConfig?.enabled) {
    return null;
  }
  const projectName = renderComposeProjectName(
    dockerComposeConfig.projectNameTemplate || "{repo_slug}-q{slot}",
    { repoSlug, slot, issueNumber, questId }
  );
  const portEnv = computeSlotPortEnv(
    dockerComposeConfig.portEnvVars ?? {},
    slot,
    dockerComposeConfig.portOffsetStep ?? 100
  );
  return { projectName, portEnv };
}

/**
 * Pure YAML 1.2 generator for ephemeral Compose overrides (`ports: !override` and long-syntax
 * read-only bind mounts for linked worktree `.git` resolution inside Linux containers).
 * Returns `null` when no override directives are needed.
 */
export function buildComposeOverrideYaml({
  servicePorts = {},
  slot = 1,
  portOffsetStep = 100,
  gitMount = null,
} = {}) {
  const portServices =
    servicePorts && typeof servicePorts === "object"
      ? Object.entries(servicePorts).filter(([, list]) => Array.isArray(list) && list.length > 0)
      : [];
  const gitMountEnabled = Boolean(
    gitMount?.enabled &&
      Array.isArray(gitMount.services) &&
      gitMount.services.length > 0 &&
      gitMount.commonGitDir &&
      gitMount.containerGitFilePath
  );
  const gitMountServices = gitMountEnabled ? new Set(gitMount.services) : new Set();

  const orderedServices = [];
  const seen = new Set();
  for (const [svc] of portServices) {
    if (!seen.has(svc)) {
      seen.add(svc);
      orderedServices.push(svc);
    }
  }
  if (gitMountEnabled) {
    for (const svc of gitMount.services) {
      if (!seen.has(svc)) {
        seen.add(svc);
        orderedServices.push(svc);
      }
    }
  }

  if (orderedServices.length === 0) {
    return null;
  }

  const lines = ["services:"];
  const containerRepoPath = String(gitMount?.containerRepoPath || "/app").replace(/\/+$/, "");
  const containerDotGitTarget = `${containerRepoPath}/.git`;
  const containerGitDir = String(gitMount?.containerGitDir || "/guild-git").replace(/\/+$/, "") || "/guild-git";
  const commonGitSource = gitMountEnabled ? toPosixPath(gitMount.commonGitDir) : "";
  const gitFileSource = gitMountEnabled ? toPosixPath(gitMount.containerGitFilePath) : "";

  const formatServiceKey = (svc) =>
    /^[a-zA-Z][a-zA-Z0-9._-]*$/.test(svc) && !/^(true|false|null|yes|no|on|off)$/i.test(svc)
      ? svc
      : JSON.stringify(svc);

  for (const svc of orderedServices) {
    lines.push(`  ${formatServiceKey(svc)}:`);
    const mappings = Array.isArray(servicePorts?.[svc]) ? servicePorts[svc] : [];
    if (mappings.length > 0) {
      lines.push("    ports: !override");
      for (const mapping of mappings) {
        const hostPort = mapping.baseHostPort + slot * portOffsetStep;
        if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
          throw createComposeError(
            `Computed service port ${hostPort} for "${svc}" (base=${mapping.baseHostPort}, slot=${slot}, step=${portOffsetStep}) is outside 1..65535.`,
            "PORT_OUT_OF_RANGE",
            { service: svc, baseHostPort: mapping.baseHostPort, slot, portOffsetStep, hostPort }
          );
        }
        const hostIp = mapping.hostIp ?? "127.0.0.1";
        const formattedIp = hostIp.includes(":") ? `[${hostIp}]` : hostIp;
        const protocol = mapping.protocol ?? "tcp";
        const portSpec = `${formattedIp}:${hostPort}:${mapping.containerPort}/${protocol}`;
        lines.push(`      - ${JSON.stringify(portSpec)}`);
      }
    }

    if (gitMountServices.has(svc)) {
      lines.push("    volumes:");
      lines.push('      - type: "bind"');
      lines.push(`        source: ${JSON.stringify(commonGitSource)}`);
      lines.push(`        target: ${JSON.stringify(containerGitDir)}`);
      lines.push("        read_only: true");
      lines.push('      - type: "bind"');
      lines.push(`        source: ${JSON.stringify(gitFileSource)}`);
      lines.push(`        target: ${JSON.stringify(containerDotGitTarget)}`);
      lines.push("        read_only: true");
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Prepares ephemeral Compose runtime artifacts (`container-gitfile`, generated override YAML),
 * ordered `-f` files, and deterministic env vars for a worktree quest.
 * Must be called after `worktreePath` exists on disk. Returns `null` if disabled.
 */
export function prepareWorktreeComposeContext({
  guildRoot,
  worktreePath,
  questId,
  repoSlug,
  issueNumber,
  slot,
  dockerComposeConfig,
  platform = process.platform,
} = {}) {
  if (!dockerComposeConfig?.enabled) {
    return null;
  }

  const identity = computeWorktreeComposeIdentity({
    repoSlug,
    issueNumber,
    questId,
    slot,
    dockerComposeConfig,
  });
  const { projectName, portEnv } = identity;

  const envVars = {
    slot: String(slot),
    compose_project: projectName,
    quest_id: String(questId ?? ""),
    repo_slug: String(repoSlug ?? ""),
  };
  const renderedCustomEnv = {};
  for (const [k, rawVal] of Object.entries(dockerComposeConfig.env ?? {})) {
    renderedCustomEnv[k] = String(rawVal).replace(
      /\{(slot|compose_project|quest_id|repo_slug)\}/g,
      (_full, token) => envVars[token] ?? ""
    );
  }

  const env = {
    ...renderedCustomEnv,
    ...portEnv,
    COMPOSE_PROJECT_NAME: projectName,
    GUILD_WORKTREE_SLOT: String(slot),
    GUILD_QUEST_ID: String(questId ?? ""),
    GUILD_WORKTREE_PATH: worktreePath,
  };

  const questHash8 = computeStringSha256(String(questId ?? "")).slice(0, 8);
  const generatedDir = path.join(guildRoot, ".runtime", "compose", questHash8);

  const gwm = dockerComposeConfig.gitWorktreeMount ?? {};
  const gwmMode = gwm.mode ?? "auto";
  const gwmServices = Array.isArray(gwm.services) ? gwm.services : [];
  const containerRepoPath = String(gwm.containerRepoPath || "/app").replace(/\/+$/, "");
  const containerGitDir = String(gwm.containerGitDir || "/guild-git").replace(/\/+$/, "") || "/guild-git";

  let containerGitFilePath = null;
  let gitMountSpec = null;

  if (gwmServices.length > 0 && gwmMode !== "off") {
    const gitDirs = resolveWorktreeGitDirs(worktreePath);
    const shouldMount =
      gitDirs.isLinkedWorktree &&
      (gwmMode === "mount" ||
        (gwmMode === "auto" && (platform === "win32" || gitDirs.hasWindowsHostPath)));
    if (shouldMount) {
      fs.mkdirSync(generatedDir, { recursive: true });
      containerGitFilePath = path.join(generatedDir, "container-gitfile");
      fs.writeFileSync(
        containerGitFilePath,
        `gitdir: ${containerGitDir}/worktrees/${gitDirs.worktreeName}\n`,
        "utf8"
      );
      gitMountSpec = {
        enabled: true,
        services: gwmServices,
        commonGitDir: gitDirs.commonGitDir,
        containerGitFilePath,
        containerRepoPath,
        containerGitDir,
      };
    }
  }

  const overrideYaml = buildComposeOverrideYaml({
    servicePorts: dockerComposeConfig.servicePorts ?? {},
    slot,
    portOffsetStep: dockerComposeConfig.portOffsetStep ?? 100,
    gitMount: gitMountSpec,
  });

  let generatedOverridePath = null;
  if (overrideYaml !== null) {
    fs.mkdirSync(generatedDir, { recursive: true });
    generatedOverridePath = path.join(generatedDir, "docker-compose.guild.override.yml");
    fs.writeFileSync(generatedOverridePath, overrideYaml, "utf8");
  }

  const baseFiles = Array.isArray(dockerComposeConfig.files) && dockerComposeConfig.files.length > 0
    ? dockerComposeConfig.files
    : ["docker-compose.yml"];
  const composeFiles = [
    ...baseFiles.map((f) => path.resolve(worktreePath, f)),
    ...(dockerComposeConfig.overrideFile
      ? [path.resolve(worktreePath, dockerComposeConfig.overrideFile)]
      : []),
    ...(generatedOverridePath ? [generatedOverridePath] : []),
  ];

  return {
    projectName,
    portEnv,
    composeFiles,
    generatedDir,
    generatedOverridePath,
    containerGitFilePath,
    env,
    startupCmd: Array.isArray(dockerComposeConfig.startupCmd)
      ? [...dockerComposeConfig.startupCmd]
      : null,
    teardownOnCleanup: dockerComposeConfig.teardownOnCleanup !== false,
  };
}

/**
 * Pure, non-mutating argv transformer that injects `-p <projectName>` and `-f <file>...`
 * into `docker compose ...` invocations when not already explicitly scoped with `-p`/`--project-name`.
 */
export function applyDockerComposeArgs(argv, composeContext) {
  if (!Array.isArray(argv)) {
    throw new TypeError("argv must be an array of strings.");
  }
  if (
    !composeContext ||
    typeof composeContext.projectName !== "string" ||
    composeContext.projectName.length === 0 ||
    argv.length < 2 ||
    argv[0] !== "docker" ||
    argv[1] !== "compose"
  ) {
    return [...argv];
  }

  for (let i = 2; i < argv.length; i += 1) {
    const tok = argv[i];
    if (COMPOSE_SUBCOMMANDS.has(tok)) {
      break;
    }
    if (
      tok === "-p" ||
      tok === "--project-name" ||
      tok.startsWith("--project-name=") ||
      tok.startsWith("-p=")
    ) {
      return [...argv];
    }
  }

  const fileFlags = [];
  if (Array.isArray(composeContext.composeFiles)) {
    for (const f of composeContext.composeFiles) {
      if (typeof f === "string" && f.length > 0) {
        fileFlags.push("-f", f);
      }
    }
  }

  return [
    argv[0],
    argv[1],
    "-p",
    composeContext.projectName,
    ...fileFlags,
    ...argv.slice(2),
  ];
}

/**
 * Safely removes `<guildRoot>/.runtime/compose/<questHash8>/` after verifying realpath containment.
 */
export function cleanupComposeRuntimeDir(guildRoot, questId) {
  if (!guildRoot || !questId) {
    return { removed: false };
  }
  const composeRoot = path.join(guildRoot, ".runtime", "compose");
  const questHash8 = computeStringSha256(String(questId)).slice(0, 8);
  const targetDir = path.join(composeRoot, questHash8);
  if (!fs.existsSync(targetDir)) {
    return { removed: false };
  }

  const canonRoot = canonicalizeForContainment(composeRoot);
  const canonTarget = canonicalizeForContainment(targetDir);
  if (canonTarget === canonRoot || !canonTarget.startsWith(`${canonRoot}/`)) {
    throw createComposeError(
      `Refusing to remove Compose runtime directory outside "${composeRoot}": "${targetDir}".`,
      "CONTAINMENT_VIOLATION"
    );
  }

  try {
    const lstat = fs.lstatSync(targetDir);
    if (lstat.isSymbolicLink()) {
      throw createComposeError(
        `Refusing to traverse symlinked Compose runtime directory: "${targetDir}".`,
        "CONTAINMENT_VIOLATION"
      );
    }
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { removed: false };
    }
    throw err;
  }

  fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return { removed: true, path: targetDir };
}
