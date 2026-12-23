// @ts-check
/**
 * Schema validators, built-in defaults, and Markdown validation/checkpoint helpers
 * for The Guild control plane.
 */

export const SUPPORTED_ADAPTERS = Object.freeze([
  "agy",
  "claude",
  "codex",
  "gemini",
  "mock",
]);

const SUPPORTED_ADAPTER_SET = new Set(SUPPORTED_ADAPTERS);

export const DEFAULT_PROTECTED_PATHS = Object.freeze([
  ".github/workflows/**",
  "docker-compose*.yml",
  "**/Dockerfile*",
  "Makefile",
  "scripts/**",
]);

export const DEFAULT_TEST_FILE_PATTERNS = Object.freeze([
  "test/**",
  "*_test.*",
  "*.test.*",
]);

export const DEFAULT_LENSES = Object.freeze([
  "zoom-out",
  "design",
  "readiness",
]);

export const ALLOWED_LENSES = Object.freeze([
  "zoom-out",
  "design",
  "readiness",
  "combined",
]);

export const DEFAULT_GOLDFISH_CONCURRENCY = 1;
export const MAX_GOLDFISH_CONCURRENCY = 4;

export function isValidGoldfishConcurrency(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_GOLDFISH_CONCURRENCY;
}

export const DEFAULT_RETRY_LIMITS = Object.freeze({
  spec: 5,
  illusionist: 3,
  gauntlet: 3,
  paladin: 2,
  prRework: 2,
  maxArtificerAttempts: 5,
});

export const DEFAULT_TIMEOUTS_SEC = Object.freeze({
  sage: 300,
  goldfish: 240,
  illusionist: 300,
  artificer: 600,
  paladin: 240,
  gauntlet: 300,
  bard: 240,
});

export const DEFAULT_ARTIFICER_PARALLEL = Object.freeze({
  enabled: false,
  maxWorkers: 2,
  maxPlanRetries: 2,
  plannerTimeoutSec: 180,
  workerTimeoutSec: null,
  fallbackToSingle: true,
  minFilesForWaves: null,
});

export const DEFAULT_ARTIFICER_SANDBOX = Object.freeze({
  enabled: false,
  image: null,
  containerRepoPath: "/workspace",
  containerPromptDir: "/guild-prompt",
  network: null,
  user: "auto",
  cpus: null,
  memory: null,
  pidsLimit: 256,
  readOnlyRootfs: false,
  dropCapabilities: true,
  disableAdapterInnerSandbox: false,
  env: Object.freeze({}),
  passthroughEnv: Object.freeze([]),
  mounts: Object.freeze([]),
});

export const RESERVED_SANDBOX_ENV_KEYS = Object.freeze([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_CONFIG_DIR",
  "GIT_CONFIG_NOSYSTEM",
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_TERMINAL_PROMPT",
  "GIT_ASKPASS",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_KEY_1",
  "GIT_CONFIG_VALUE_1",
  "PATH",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION",
]);

export const ALLOWED_ROLE_OVERRIDE_KEYS = Object.freeze([
  "sage",
  "goldfish",
  "illusionist",
  "artificer",
  "artificerPlanner",
  "artificerWorker",
  "artificerFix",
  "paladin",
  "bard",
]);

export const ALLOWED_HANDOFF_HOOK_MODES = Object.freeze([
  "prepend_after_marker",
  "append",
]);

export const ALLOWED_WORKTREE_CLEANUP_MODES = Object.freeze([
  "pr_opened",
  "terminal",
  "manual",
]);

export const ALLOWED_GIT_WORKTREE_MOUNT_MODES = Object.freeze([
  "auto",
  "mount",
  "off",
]);

export const ALLOWED_COMPOSE_PROJECT_PLACEHOLDERS = Object.freeze([
  "repo_slug",
  "slot",
  "issue_number",
  "quest_hash",
]);

export const ALLOWED_COMPOSE_ENV_PLACEHOLDERS = Object.freeze([
  "slot",
  "compose_project",
  "quest_id",
  "repo_slug",
]);

export const RESERVED_COMPOSE_ENV_KEYS = Object.freeze([
  "COMPOSE_PROJECT_NAME",
  "GUILD_WORKTREE_SLOT",
  "GUILD_QUEST_ID",
  "GUILD_WORKTREE_PATH",
]);

export const DEFAULT_WORKTREE_CONFIG = Object.freeze({
  enabled: false,
  cleanupOn: "pr_opened",
  maxSlots: 16,
  dockerCompose: Object.freeze({
    enabled: false,
    files: Object.freeze(["docker-compose.yml"]),
    projectNameTemplate: "{repo_slug}-q{slot}",
    portOffsetStep: 100,
    portEnvVars: Object.freeze({}),
    servicePorts: Object.freeze({}),
    env: Object.freeze({}),
    overrideFile: null,
    gitWorktreeMount: Object.freeze({
      mode: "auto",
      services: Object.freeze([]),
      containerRepoPath: "/app",
      containerGitDir: "/guild-git",
    }),
    startupCmd: null,
    teardownOnCleanup: true,
  }),
});

export const HANDOFF_PLACEHOLDER_RE = /\{\{([^}]+)\}\}/g;

export const ALLOWED_HANDOFF_TEMPLATE_VARS = Object.freeze([
  "quest_id",
  "issue_number",
  "issue_title",
  "issue_url",
  "branch_name",
  "pr_title",
  "pr_summary",
  "gauntlet_verdict",
  "gauntlet_results",
  "changed_files",
  "modified_tests",
  "date",
  "timestamp",
]);

const ALLOWED_LENS_SET = new Set(ALLOWED_LENSES);
const ALLOWED_ROLE_OVERRIDE_SET = new Set(ALLOWED_ROLE_OVERRIDE_KEYS);
const ALLOWED_HANDOFF_HOOK_MODE_SET = new Set(ALLOWED_HANDOFF_HOOK_MODES);
const ALLOWED_HANDOFF_TEMPLATE_VAR_SET = new Set(ALLOWED_HANDOFF_TEMPLATE_VARS);
const ALLOWED_WORKTREE_CLEANUP_MODE_SET = new Set(ALLOWED_WORKTREE_CLEANUP_MODES);
const ALLOWED_GIT_WORKTREE_MOUNT_MODE_SET = new Set(ALLOWED_GIT_WORKTREE_MOUNT_MODES);
const ALLOWED_COMPOSE_PROJECT_PLACEHOLDER_SET = new Set(ALLOWED_COMPOSE_PROJECT_PLACEHOLDERS);
const ALLOWED_COMPOSE_ENV_PLACEHOLDER_SET = new Set(ALLOWED_COMPOSE_ENV_PLACEHOLDERS);
const RESERVED_COMPOSE_ENV_KEY_SET = new Set(RESERVED_COMPOSE_ENV_KEYS);
const RESERVED_SANDBOX_ENV_KEY_SET = new Set(
  RESERVED_SANDBOX_ENV_KEYS.map((key) => key.toUpperCase())
);
const SANDBOX_PORTABLE_KEYS = new Set([
  "enabled",
  "image",
  "containerRepoPath",
  "containerPromptDir",
  "network",
  "user",
  "cpus",
  "memory",
  "pidsLimit",
  "readOnlyRootfs",
  "dropCapabilities",
  "disableAdapterInnerSandbox",
  "env",
]);
const SANDBOX_LOCAL_ONLY_KEYS = new Set(["passthroughEnv", "mounts"]);
const SANDBOX_MOUNT_ENTRY_KEYS = new Set(["source", "target", "readonly"]);
const SANDBOX_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const SANDBOX_NETWORK_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SANDBOX_USER_RE = /^[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.-]+)?$/;
const SANDBOX_MEMORY_RE = /^[1-9]\d*[bBkKmMgG]?$/;
const WORKTREE_MANIFEST_KEYS = new Set(["enabled", "cleanupOn", "maxSlots", "dockerCompose"]);
const WORKTREE_LOCAL_KEYS = new Set(["enabled", "rootDir", "cleanupOn", "maxSlots"]);
const DOCKER_COMPOSE_KEYS = new Set([
  "enabled",
  "files",
  "projectNameTemplate",
  "portOffsetStep",
  "portEnvVars",
  "servicePorts",
  "env",
  "overrideFile",
  "gitWorktreeMount",
  "startupCmd",
  "teardownOnCleanup",
]);
const SERVICE_PORT_ENTRY_KEYS = new Set(["baseHostPort", "containerPort", "protocol", "hostIp"]);
const GIT_WORKTREE_MOUNT_KEYS = new Set(["mode", "services", "containerRepoPath", "containerGitDir"]);
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMPOSE_SERVICE_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const HANDOFF_HOOK_KEYS = new Set(["name", "path", "mode", "marker", "template", "createIfMissing"]);
const MANIFEST_ARTIFICER_PARALLEL_KEYS = new Set(Object.keys(DEFAULT_ARTIFICER_PARALLEL));
const LOCAL_ARTIFICER_PARALLEL_KEYS = new Set(["enabled", "maxWorkers", "minFilesForWaves"]);
const ROLE_OVERRIDE_ENTRY_KEYS = new Set(["model", "effort"]);
const WAVE_PLAN_TOP_KEYS = new Set(["mode", "rationale", "waves"]);
const WAVE_PLAN_MODES = new Set(["single", "waves"]);
const WAVE_OBJECT_KEYS = new Set(["index", "name", "kind", "tasks"]);
const WAVE_KINDS = new Set(["foundation", "parallel", "integration"]);
const WAVE_TASK_KEYS = new Set(["id", "title", "instructions", "ownedPaths", "workerProfile", "specSections"]);
const WAVE_WORKER_PROFILES = new Set(["default", "leaf"]);
const WAVE_TASK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const REVIEW_VERDICTS = new Set(["APPROVE", "REQUEST_CHANGES"]);
const REVIEW_SEVERITIES = new Set(["blocker", "major", "nit"]);
const REVIEW_TOP_KEYS = new Set(["verdict", "summary", "findings"]);
const REVIEW_FINDING_KEYS = new Set(["severity", "file", "line", "issue", "fix"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonEmptyArgvString(value) {
  return typeof value === "string" && value.length > 0;
}

function normalizeComposeRelativePath(rawPath, label = "compose path") {
  if (typeof rawPath !== "string") {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (rawPath.includes("\0")) {
    throw new Error(`${label} must not contain NUL bytes`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new Error(`${label} "${rawPath}" must be repo-relative (no leading slash)`);
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`${label} "${rawPath}" must not include a Windows drive prefix`);
  }

  let posix = trimmed.replace(/\\/g, "/");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }
  if (posix.length === 0 || posix.endsWith("/")) {
    throw new Error(`${label} "${rawPath}" must target a file, not a directory`);
  }

  const segments = posix.split("/");
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new Error(`${label} "${rawPath}" must not contain empty path segments`);
    }
    if (seg === "." || seg === "..") {
      throw new Error(`${label} "${rawPath}" must not contain '.' or '..' traversal segments`);
    }
  }
  if (segments[0].toLowerCase() === ".git") {
    throw new Error(`${label} "${rawPath}" must not target .git metadata`);
  }
  return segments.join("/");
}

function isValidIpv4(ip) {
  if (typeof ip !== "string" || !/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) {
    return false;
  }
  const parts = ip.split(".");
  return parts.every((p) => {
    const n = Number(p);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isValidIpv6(ip) {
  if (typeof ip !== "string" || ip.length === 0) {
    return false;
  }
  if (/[\s[\]%]/.test(ip) || !ip.includes(":")) {
    return false;
  }
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) {
    return false;
  }
  const hasDoubleColon = doubleColonParts.length === 2;
  const parseGroupList = (part, allowTrailingIpv4) => {
    if (part === "") {
      return [];
    }
    const groups = part.split(":");
    let count = 0;
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i];
      if (g.length === 0) {
        return null;
      }
      if (allowTrailingIpv4 && i === groups.length - 1 && g.includes(".")) {
        if (!isValidIpv4(g)) {
          return null;
        }
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(g)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };

  if (hasDoubleColon) {
    const leftCount = parseGroupList(doubleColonParts[0], false);
    const rightCount = parseGroupList(doubleColonParts[1], true);
    if (leftCount === null || rightCount === null) {
      return false;
    }
    const leftNum = Array.isArray(leftCount) ? 0 : leftCount;
    const rightNum = Array.isArray(rightCount) ? 0 : rightCount;
    return leftNum + rightNum < 8;
  }

  const totalCount = parseGroupList(ip, true);
  return typeof totalCount === "number" && totalCount === 8;
}

function isValidHostIp(ip) {
  return isValidIpv4(ip) || isValidIpv6(ip);
}

export function isValidContainerPosixPath(value) {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (value.includes("\0") || value.includes("\\") || /\s/.test(value)) {
    return false;
  }
  if (!value.startsWith("/")) {
    return false;
  }
  if (value === "/") {
    return true;
  }
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = trimmed.slice(1).split("/");
  if (segments.length === 0) {
    return false;
  }
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return false;
    }
  }
  return true;
}

function normalizeContainerPosixPath(value) {
  if (value === "/") {
    return "/";
  }
  return value.replace(/\/+$/, "");
}

/**
 * Returns true if two absolute POSIX container paths are equal or one is an ancestor of the other.
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
export function hasPosixPathOverlap(pathA, pathB) {
  if (typeof pathA !== "string" || typeof pathB !== "string") {
    return false;
  }
  const normA = normalizeContainerPosixPath(pathA);
  const normB = normalizeContainerPosixPath(pathB);
  if (normA === normB || normA === "/" || normB === "/") {
    return true;
  }
  return normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

function isValidSandboxContainerPath(value) {
  if (!isValidContainerPosixPath(value)) {
    return false;
  }
  if (value === "/" || value.includes(",") || value.includes('"')) {
    return false;
  }
  return true;
}

function cloneDefaultArtificerSandbox() {
  return {
    enabled: DEFAULT_ARTIFICER_SANDBOX.enabled,
    image: DEFAULT_ARTIFICER_SANDBOX.image,
    containerRepoPath: DEFAULT_ARTIFICER_SANDBOX.containerRepoPath,
    containerPromptDir: DEFAULT_ARTIFICER_SANDBOX.containerPromptDir,
    network: DEFAULT_ARTIFICER_SANDBOX.network,
    user: DEFAULT_ARTIFICER_SANDBOX.user,
    cpus: DEFAULT_ARTIFICER_SANDBOX.cpus,
    memory: DEFAULT_ARTIFICER_SANDBOX.memory,
    pidsLimit: DEFAULT_ARTIFICER_SANDBOX.pidsLimit,
    readOnlyRootfs: DEFAULT_ARTIFICER_SANDBOX.readOnlyRootfs,
    dropCapabilities: DEFAULT_ARTIFICER_SANDBOX.dropCapabilities,
    disableAdapterInnerSandbox: DEFAULT_ARTIFICER_SANDBOX.disableAdapterInnerSandbox,
    env: {},
    passthroughEnv: [],
    mounts: [],
  };
}

function validateArtificerSandboxObject(raw, basePath, errors, { allowLocalFields = false } = {}) {
  /** @type {Record<string, any>} */
  const normalized = allowLocalFields ? {} : cloneDefaultArtificerSandbox();
  if (raw === undefined) {
    return normalized;
  }
  if (!isPlainObject(raw)) {
    errors.push({ path: basePath, message: "must be an object" });
    return normalized;
  }

  for (const key of Object.keys(raw)) {
    if (SANDBOX_PORTABLE_KEYS.has(key)) {
      continue;
    }
    if (SANDBOX_LOCAL_ONLY_KEYS.has(key)) {
      if (!allowLocalFields) {
        errors.push({
          path: `${basePath}.${key}`,
          message: `'${key}' is only allowed in workstation-local guild.local.json, not portable repository manifests`,
        });
      }
      continue;
    }
    errors.push({ path: `${basePath}.${key}`, message: `unknown property '${key}'` });
  }

  for (const boolKey of [
    "enabled",
    "readOnlyRootfs",
    "dropCapabilities",
    "disableAdapterInnerSandbox",
  ]) {
    if (raw[boolKey] !== undefined) {
      if (typeof raw[boolKey] !== "boolean") {
        errors.push({ path: `${basePath}.${boolKey}`, message: "must be a boolean" });
      } else {
        normalized[boolKey] = raw[boolKey];
      }
    }
  }

  if (raw.image !== undefined) {
    if (raw.image === null) {
      normalized.image = null;
    } else if (typeof raw.image !== "string") {
      errors.push({ path: `${basePath}.image`, message: "must be a valid Docker image reference string or null" });
    } else {
      const trimmed = raw.image.trim();
      if (
        trimmed.length === 0 ||
        trimmed.includes("\0") ||
        /\s/.test(trimmed) ||
        trimmed.startsWith("-") ||
        !SANDBOX_IMAGE_RE.test(trimmed)
      ) {
        errors.push({
          path: `${basePath}.image`,
          message: "must be a non-empty Docker image reference without whitespace, NUL, or leading '-'",
        });
      } else {
        normalized.image = trimmed;
      }
    }
  }

  if (raw.containerRepoPath !== undefined) {
    if (!isValidSandboxContainerPath(raw.containerRepoPath)) {
      errors.push({
        path: `${basePath}.containerRepoPath`,
        message: "must be a non-root absolute POSIX path without '..', backslashes, whitespace, ',', or '\"'",
      });
    } else {
      normalized.containerRepoPath = normalizeContainerPosixPath(raw.containerRepoPath);
    }
  }

  if (raw.containerPromptDir !== undefined) {
    if (!isValidSandboxContainerPath(raw.containerPromptDir)) {
      errors.push({
        path: `${basePath}.containerPromptDir`,
        message: "must be a non-root absolute POSIX path without '..', backslashes, whitespace, ',', or '\"'",
      });
    } else {
      normalized.containerPromptDir = normalizeContainerPosixPath(raw.containerPromptDir);
    }
  }

  if (
    typeof normalized.containerRepoPath === "string" &&
    typeof normalized.containerPromptDir === "string" &&
    hasPosixPathOverlap(normalized.containerRepoPath, normalized.containerPromptDir)
  ) {
    errors.push({
      path: `${basePath}.containerPromptDir`,
      message: `must not equal or overlap containerRepoPath ('${normalized.containerRepoPath}')`,
    });
  }

  if (raw.network !== undefined) {
    if (raw.network === null) {
      normalized.network = null;
    } else if (typeof raw.network !== "string" || !SANDBOX_NETWORK_RE.test(raw.network)) {
      errors.push({
        path: `${basePath}.network`,
        message: "must be null or match /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/",
      });
    } else {
      normalized.network = raw.network;
    }
  }

  if (raw.user !== undefined) {
    if (raw.user === null) {
      normalized.user = null;
    } else if (
      typeof raw.user !== "string" ||
      raw.user.startsWith("-") ||
      !SANDBOX_USER_RE.test(raw.user)
    ) {
      errors.push({
        path: `${basePath}.user`,
        message: "must be null, 'auto', or a valid Docker user spec matching /^[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.-]+)?$/",
      });
    } else {
      normalized.user = raw.user;
    }
  }

  if (raw.cpus !== undefined) {
    if (raw.cpus === null) {
      normalized.cpus = null;
    } else if (typeof raw.cpus !== "number" || !Number.isFinite(raw.cpus) || raw.cpus <= 0 || raw.cpus > 128) {
      errors.push({
        path: `${basePath}.cpus`,
        message: "must be null or a finite number > 0 and <= 128",
      });
    } else {
      normalized.cpus = raw.cpus;
    }
  }

  if (raw.memory !== undefined) {
    if (raw.memory === null) {
      normalized.memory = null;
    } else if (typeof raw.memory !== "string" || !SANDBOX_MEMORY_RE.test(raw.memory)) {
      errors.push({
        path: `${basePath}.memory`,
        message: "must be null or a Docker memory limit matching /^[1-9]\\d*[bBkKmMgG]?$/",
      });
    } else {
      normalized.memory = raw.memory;
    }
  }

  if (raw.pidsLimit !== undefined) {
    if (raw.pidsLimit === null) {
      normalized.pidsLimit = null;
    } else if (!Number.isInteger(raw.pidsLimit) || raw.pidsLimit < 16 || raw.pidsLimit > 32768) {
      errors.push({
        path: `${basePath}.pidsLimit`,
        message: "must be null or an integer between 16 and 32768",
      });
    } else {
      normalized.pidsLimit = raw.pidsLimit;
    }
  }

  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env)) {
      errors.push({ path: `${basePath}.env`, message: "must be an object" });
    } else {
      /** @type {Record<string, string>} */
      const envMap = {};
      for (const [envKey, envVal] of Object.entries(raw.env)) {
        const ePath = `${basePath}.env.${envKey}`;
        if (!ENV_VAR_NAME_RE.test(envKey) || envKey.includes("=") || envKey.includes("\0")) {
          errors.push({ path: ePath, message: "env var name must match /^[A-Za-z_][A-Za-z0-9_]*$/" });
          continue;
        }
        if (RESERVED_SANDBOX_ENV_KEY_SET.has(envKey.toUpperCase())) {
          errors.push({
            path: ePath,
            message: `reserved sandbox env key '${envKey}' cannot be configured`,
          });
          continue;
        }
        if (typeof envVal !== "string" || envVal.includes("\0")) {
          errors.push({ path: ePath, message: "must be a string without NUL bytes" });
          continue;
        }
        envMap[envKey] = envVal;
      }
      normalized.env = envMap;
    }
  }

  if (allowLocalFields && raw.passthroughEnv !== undefined) {
    if (!Array.isArray(raw.passthroughEnv)) {
      errors.push({ path: `${basePath}.passthroughEnv`, message: "must be an array of env var names" });
    } else {
      /** @type {string[]} */
      const passthrough = [];
      for (let i = 0; i < raw.passthroughEnv.length; i += 1) {
        const key = raw.passthroughEnv[i];
        const itemPath = `${basePath}.passthroughEnv[${i}]`;
        if (typeof key !== "string" || !ENV_VAR_NAME_RE.test(key)) {
          errors.push({ path: itemPath, message: "env var name must match /^[A-Za-z_][A-Za-z0-9_]*$/" });
          continue;
        }
        if (RESERVED_SANDBOX_ENV_KEY_SET.has(key.toUpperCase())) {
          errors.push({
            path: itemPath,
            message: `reserved sandbox env key '${key}' cannot be passed through`,
          });
          continue;
        }
        passthrough.push(key);
      }
      normalized.passthroughEnv = passthrough;
    }
  }

  if (allowLocalFields && raw.mounts !== undefined) {
    if (!Array.isArray(raw.mounts)) {
      errors.push({ path: `${basePath}.mounts`, message: "must be an array of mount objects" });
    } else {
      /** @type {Array<{ source: string, target: string, readonly: boolean }>} */
      const mounts = [];
      /** @type {string[]} */
      const seenTargets = [];
      for (let i = 0; i < raw.mounts.length; i += 1) {
        const entry = raw.mounts[i];
        const entryPath = `${basePath}.mounts[${i}]`;
        if (!isPlainObject(entry)) {
          errors.push({ path: entryPath, message: "must be an object" });
          continue;
        }
        for (const k of Object.keys(entry)) {
          if (!SANDBOX_MOUNT_ENTRY_KEYS.has(k)) {
            errors.push({ path: `${entryPath}.${k}`, message: `unknown property '${k}'` });
          }
        }
        let validSource = false;
        if (
          !isNonEmptyString(entry.source) ||
          entry.source.includes("\0") ||
          entry.source.includes(",") ||
          entry.source.includes('"')
        ) {
          errors.push({
            path: `${entryPath}.source`,
            message: "must be a non-empty path string without NUL, ',', or '\"'",
          });
        } else {
          validSource = true;
        }

        let normTarget = "";
        if (!isValidSandboxContainerPath(entry.target)) {
          errors.push({
            path: `${entryPath}.target`,
            message: "must be a non-root absolute POSIX path without '..', backslashes, whitespace, ',', or '\"'",
          });
        } else {
          normTarget = normalizeContainerPosixPath(entry.target);
          const overlapping = seenTargets.find((existing) => hasPosixPathOverlap(existing, normTarget));
          if (overlapping) {
            errors.push({
              path: `${entryPath}.target`,
              message: `mount target '${normTarget}' duplicates or overlaps '${overlapping}'`,
            });
          } else {
            seenTargets.push(normTarget);
          }
        }

        let readonly = true;
        if (entry.readonly !== undefined) {
          if (typeof entry.readonly !== "boolean") {
            errors.push({ path: `${entryPath}.readonly`, message: "must be a boolean" });
          } else {
            readonly = entry.readonly;
          }
        }

        if (validSource && normTarget) {
          mounts.push({
            source: entry.source.trim(),
            target: normTarget,
            readonly,
          });
        }
      }
      normalized.mounts = mounts;
    }
  }

  return normalized;
}

function validateStrictTemplatePlaceholders(template, allowedSet, allowedList) {
  const unknown = [];
  const seenUnknown = new Set();
  let i = 0;
  while (i < template.length) {
    const ch = template[i];
    if (ch === "}") {
      return "contains unmatched '}' brace";
    }
    if (ch === "{") {
      const closeIdx = template.indexOf("}", i + 1);
      if (closeIdx === -1) {
        return "contains unclosed '{' brace";
      }
      const token = template.slice(i + 1, closeIdx);
      if (token.length === 0 || token.includes("{")) {
        return "contains malformed placeholder braces";
      }
      if (!allowedSet.has(token) && !seenUnknown.has(token)) {
        seenUnknown.add(token);
        unknown.push(`{${token}}`);
      }
      i = closeIdx + 1;
      continue;
    }
    i += 1;
  }
  if (unknown.length > 0) {
    return `contains invalid placeholder(s): ${unknown.join(", ")}; allowed: ${allowedList.join(", ")}`;
  }
  return null;
}

function cloneDefaultWorktreeConfig() {
  return {
    enabled: DEFAULT_WORKTREE_CONFIG.enabled,
    cleanupOn: DEFAULT_WORKTREE_CONFIG.cleanupOn,
    maxSlots: DEFAULT_WORKTREE_CONFIG.maxSlots,
    dockerCompose: {
      enabled: DEFAULT_WORKTREE_CONFIG.dockerCompose.enabled,
      files: [...DEFAULT_WORKTREE_CONFIG.dockerCompose.files],
      projectNameTemplate: DEFAULT_WORKTREE_CONFIG.dockerCompose.projectNameTemplate,
      portOffsetStep: DEFAULT_WORKTREE_CONFIG.dockerCompose.portOffsetStep,
      portEnvVars: {},
      servicePorts: {},
      env: {},
      overrideFile: DEFAULT_WORKTREE_CONFIG.dockerCompose.overrideFile,
      gitWorktreeMount: {
        mode: DEFAULT_WORKTREE_CONFIG.dockerCompose.gitWorktreeMount.mode,
        services: [...DEFAULT_WORKTREE_CONFIG.dockerCompose.gitWorktreeMount.services],
        containerRepoPath: DEFAULT_WORKTREE_CONFIG.dockerCompose.gitWorktreeMount.containerRepoPath,
        containerGitDir: DEFAULT_WORKTREE_CONFIG.dockerCompose.gitWorktreeMount.containerGitDir,
      },
      startupCmd: DEFAULT_WORKTREE_CONFIG.dockerCompose.startupCmd,
      teardownOnCleanup: DEFAULT_WORKTREE_CONFIG.dockerCompose.teardownOnCleanup,
    },
  };
}

function validateManifestWorktree(rawWorktree, errors) {
  const normalized = cloneDefaultWorktreeConfig();
  if (rawWorktree === undefined) {
    return normalized;
  }
  if (!isPlainObject(rawWorktree)) {
    errors.push({ path: "$.worktree", message: "must be an object" });
    return normalized;
  }

  for (const key of Object.keys(rawWorktree)) {
    if (!WORKTREE_MANIFEST_KEYS.has(key)) {
      errors.push({ path: `$.worktree.${key}`, message: `unknown property '${key}'` });
    }
  }

  if (rawWorktree.enabled !== undefined) {
    if (typeof rawWorktree.enabled !== "boolean") {
      errors.push({ path: "$.worktree.enabled", message: "must be a boolean" });
    } else {
      normalized.enabled = rawWorktree.enabled;
    }
  }

  if (rawWorktree.cleanupOn !== undefined) {
    if (
      typeof rawWorktree.cleanupOn !== "string" ||
      !ALLOWED_WORKTREE_CLEANUP_MODE_SET.has(rawWorktree.cleanupOn)
    ) {
      errors.push({
        path: "$.worktree.cleanupOn",
        message: `must be one of: ${ALLOWED_WORKTREE_CLEANUP_MODES.join(", ")}`,
      });
    } else {
      normalized.cleanupOn = rawWorktree.cleanupOn;
    }
  }

  if (rawWorktree.maxSlots !== undefined) {
    if (!Number.isInteger(rawWorktree.maxSlots) || rawWorktree.maxSlots < 1 || rawWorktree.maxSlots > 64) {
      errors.push({ path: "$.worktree.maxSlots", message: "must be an integer between 1 and 64" });
    } else {
      normalized.maxSlots = rawWorktree.maxSlots;
    }
  }

  if (rawWorktree.dockerCompose !== undefined) {
    const dcRaw = rawWorktree.dockerCompose;
    const dcBase = "$.worktree.dockerCompose";
    if (!isPlainObject(dcRaw)) {
      errors.push({ path: dcBase, message: "must be an object" });
    } else {
      const dc = /** @type {Record<string, any>} */ (normalized.dockerCompose);
      for (const key of Object.keys(dcRaw)) {
        if (!DOCKER_COMPOSE_KEYS.has(key)) {
          errors.push({ path: `${dcBase}.${key}`, message: `unknown property '${key}'` });
        }
      }

      if (dcRaw.enabled !== undefined) {
        if (typeof dcRaw.enabled !== "boolean") {
          errors.push({ path: `${dcBase}.enabled`, message: "must be a boolean" });
        } else {
          dc.enabled = dcRaw.enabled;
        }
      }

      if (dcRaw.files !== undefined) {
        if (!Array.isArray(dcRaw.files) || dcRaw.files.length === 0) {
          errors.push({ path: `${dcBase}.files`, message: "must be a non-empty array of relative file paths" });
        } else {
          const normFiles = [];
          for (let i = 0; i < dcRaw.files.length; i += 1) {
            try {
              normFiles.push(normalizeComposeRelativePath(dcRaw.files[i], "compose file path"));
            } catch (err) {
              errors.push({ path: `${dcBase}.files[${i}]`, message: err.message });
            }
          }
          dc.files = normFiles;
        }
      }

      if (dcRaw.projectNameTemplate !== undefined) {
        if (!isNonEmptyString(dcRaw.projectNameTemplate)) {
          errors.push({ path: `${dcBase}.projectNameTemplate`, message: "must be a non-empty string" });
        } else {
          const tplErr = validateStrictTemplatePlaceholders(
            dcRaw.projectNameTemplate,
            ALLOWED_COMPOSE_PROJECT_PLACEHOLDER_SET,
            ALLOWED_COMPOSE_PROJECT_PLACEHOLDERS
          );
          if (tplErr) {
            errors.push({ path: `${dcBase}.projectNameTemplate`, message: tplErr });
          } else {
            dc.projectNameTemplate = dcRaw.projectNameTemplate.trim();
          }
        }
      }

      if (dcRaw.portOffsetStep !== undefined) {
        if (!Number.isInteger(dcRaw.portOffsetStep) || dcRaw.portOffsetStep < 1 || dcRaw.portOffsetStep > 1000) {
          errors.push({ path: `${dcBase}.portOffsetStep`, message: "must be an integer between 1 and 1000" });
        } else {
          dc.portOffsetStep = dcRaw.portOffsetStep;
        }
      }

      if (dcRaw.portEnvVars !== undefined) {
        if (!isPlainObject(dcRaw.portEnvVars)) {
          errors.push({ path: `${dcBase}.portEnvVars`, message: "must be an object" });
        } else {
          const portEnvVars = {};
          for (const [envKey, basePort] of Object.entries(dcRaw.portEnvVars)) {
            const pPath = `${dcBase}.portEnvVars.${envKey}`;
            if (!ENV_VAR_NAME_RE.test(envKey)) {
              errors.push({ path: pPath, message: "env var name must match /^[A-Za-z_][A-Za-z0-9_]*$/" });
              continue;
            }
            if (RESERVED_COMPOSE_ENV_KEY_SET.has(envKey)) {
              errors.push({ path: pPath, message: `reserved Guild Compose env key '${envKey}' cannot be overridden` });
              continue;
            }
            if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65535) {
              errors.push({ path: pPath, message: "must be an integer port between 1 and 65535" });
              continue;
            }
            portEnvVars[envKey] = basePort;
          }
          dc.portEnvVars = portEnvVars;
        }
      }

      if (dcRaw.servicePorts !== undefined) {
        if (!isPlainObject(dcRaw.servicePorts)) {
          errors.push({ path: `${dcBase}.servicePorts`, message: "must be an object" });
        } else {
          const servicePorts = {};
          for (const [svcName, portList] of Object.entries(dcRaw.servicePorts)) {
            const svcPath = `${dcBase}.servicePorts.${svcName}`;
            if (!COMPOSE_SERVICE_NAME_RE.test(svcName)) {
              errors.push({ path: svcPath, message: "service name must match /^[a-zA-Z0-9._-]+$/" });
              continue;
            }
            if (!Array.isArray(portList) || portList.length === 0) {
              errors.push({ path: svcPath, message: "must be a non-empty array of port mappings" });
              continue;
            }
            const normalizedList = [];
            for (let i = 0; i < portList.length; i += 1) {
              const entry = portList[i];
              const entryPath = `${svcPath}[${i}]`;
              if (!isPlainObject(entry)) {
                errors.push({ path: entryPath, message: "must be an object" });
                continue;
              }
              for (const key of Object.keys(entry)) {
                if (!SERVICE_PORT_ENTRY_KEYS.has(key)) {
                  errors.push({ path: `${entryPath}.${key}`, message: `unknown property '${key}'` });
                }
              }
              if (!Number.isInteger(entry.baseHostPort) || entry.baseHostPort < 1 || entry.baseHostPort > 65535) {
                errors.push({
                  path: `${entryPath}.baseHostPort`,
                  message: "must be an integer port between 1 and 65535",
                });
              }
              if (!Number.isInteger(entry.containerPort) || entry.containerPort < 1 || entry.containerPort > 65535) {
                errors.push({
                  path: `${entryPath}.containerPort`,
                  message: "must be an integer port between 1 and 65535",
                });
              }
              let protocol = "tcp";
              if (entry.protocol !== undefined) {
                if (entry.protocol !== "tcp" && entry.protocol !== "udp") {
                  errors.push({ path: `${entryPath}.protocol`, message: "must be 'tcp' or 'udp'" });
                } else {
                  protocol = entry.protocol;
                }
              }
              let hostIp = "127.0.0.1";
              if (entry.hostIp !== undefined) {
                if (!isValidHostIp(entry.hostIp)) {
                  errors.push({
                    path: `${entryPath}.hostIp`,
                    message: "must be a valid IPv4 or IPv6 address without brackets or port suffix",
                  });
                } else {
                  hostIp = entry.hostIp;
                }
              }
              normalizedList.push({
                baseHostPort: entry.baseHostPort,
                containerPort: entry.containerPort,
                protocol,
                hostIp,
              });
            }
            servicePorts[svcName] = normalizedList;
          }
          dc.servicePorts = servicePorts;
        }
      }

      if (dcRaw.env !== undefined) {
        if (!isPlainObject(dcRaw.env)) {
          errors.push({ path: `${dcBase}.env`, message: "must be an object" });
        } else {
          const envMap = {};
          for (const [envKey, envVal] of Object.entries(dcRaw.env)) {
            const ePath = `${dcBase}.env.${envKey}`;
            if (!ENV_VAR_NAME_RE.test(envKey)) {
              errors.push({ path: ePath, message: "env var name must match /^[A-Za-z_][A-Za-z0-9_]*$/" });
              continue;
            }
            if (RESERVED_COMPOSE_ENV_KEY_SET.has(envKey)) {
              errors.push({ path: ePath, message: `reserved Guild Compose env key '${envKey}' cannot be overridden` });
              continue;
            }
            if (Object.hasOwn(dc.portEnvVars, envKey) || (isPlainObject(dcRaw.portEnvVars) && Object.hasOwn(dcRaw.portEnvVars, envKey))) {
              errors.push({ path: ePath, message: `env key '${envKey}' collides with portEnvVars.${envKey}` });
              continue;
            }
            if (typeof envVal !== "string") {
              errors.push({ path: ePath, message: "must be a string" });
              continue;
            }
            const unknownTokens = [];
            const seenUnknown = new Set();
            for (const m of envVal.matchAll(/\{([^}]*)\}/g)) {
              const token = m[1];
              if (!ALLOWED_COMPOSE_ENV_PLACEHOLDER_SET.has(token) && !seenUnknown.has(token)) {
                seenUnknown.add(token);
                unknownTokens.push(`{${token}}`);
              }
            }
            if (unknownTokens.length > 0) {
              errors.push({
                path: ePath,
                message: `contains invalid placeholder(s): ${unknownTokens.join(", ")}; allowed: ${ALLOWED_COMPOSE_ENV_PLACEHOLDERS.join(", ")}`,
              });
              continue;
            }
            envMap[envKey] = envVal;
          }
          dc.env = envMap;
        }
      }

      if (dcRaw.overrideFile !== undefined) {
        if (dcRaw.overrideFile === null) {
          dc.overrideFile = null;
        } else {
          try {
            dc.overrideFile = normalizeComposeRelativePath(dcRaw.overrideFile, "overrideFile");
          } catch (err) {
            errors.push({ path: `${dcBase}.overrideFile`, message: err.message });
          }
        }
      }

      if (dcRaw.gitWorktreeMount !== undefined) {
        const gwmRaw = dcRaw.gitWorktreeMount;
        const gwmBase = `${dcBase}.gitWorktreeMount`;
        if (!isPlainObject(gwmRaw)) {
          errors.push({ path: gwmBase, message: "must be an object" });
        } else {
          const gwm = /** @type {Record<string, any>} */ (dc.gitWorktreeMount);
          for (const key of Object.keys(gwmRaw)) {
            if (!GIT_WORKTREE_MOUNT_KEYS.has(key)) {
              errors.push({ path: `${gwmBase}.${key}`, message: `unknown property '${key}'` });
            }
          }
          if (gwmRaw.mode !== undefined) {
            if (
              typeof gwmRaw.mode !== "string" ||
              !ALLOWED_GIT_WORKTREE_MOUNT_MODE_SET.has(gwmRaw.mode)
            ) {
              errors.push({
                path: `${gwmBase}.mode`,
                message: `must be one of: ${ALLOWED_GIT_WORKTREE_MOUNT_MODES.join(", ")}`,
              });
            } else {
              gwm.mode = gwmRaw.mode;
            }
          }
          if (gwmRaw.services !== undefined) {
            if (!Array.isArray(gwmRaw.services)) {
              errors.push({ path: `${gwmBase}.services`, message: "must be an array of service names" });
            } else {
              const svcs = [];
              for (let i = 0; i < gwmRaw.services.length; i += 1) {
                const s = gwmRaw.services[i];
                if (typeof s !== "string" || !COMPOSE_SERVICE_NAME_RE.test(s)) {
                  errors.push({
                    path: `${gwmBase}.services[${i}]`,
                    message: "service name must match /^[a-zA-Z0-9._-]+$/",
                  });
                } else {
                  svcs.push(s);
                }
              }
              gwm.services = svcs;
            }
          }
          if (gwmRaw.containerRepoPath !== undefined) {
            if (!isValidContainerPosixPath(gwmRaw.containerRepoPath)) {
              errors.push({
                path: `${gwmBase}.containerRepoPath`,
                message: "must be a valid absolute POSIX path without '..' segments, backslashes, or whitespace",
              });
            } else {
              gwm.containerRepoPath = normalizeContainerPosixPath(gwmRaw.containerRepoPath);
            }
          }
          if (gwmRaw.containerGitDir !== undefined) {
            if (!isValidContainerPosixPath(gwmRaw.containerGitDir)) {
              errors.push({
                path: `${gwmBase}.containerGitDir`,
                message: "must be a valid absolute POSIX path without '..' segments, backslashes, or whitespace",
              });
            } else {
              gwm.containerGitDir = normalizeContainerPosixPath(gwmRaw.containerGitDir);
            }
          }
          if (gwm.containerGitDir === gwm.containerRepoPath) {
            errors.push({
              path: `${gwmBase}.containerGitDir`,
              message: "must not equal containerRepoPath",
            });
          }
          if (dc.enabled === true && gwm.mode === "mount" && gwm.services.length === 0) {
            errors.push({
              path: `${gwmBase}.services`,
              message: "must be a non-empty array when dockerCompose.enabled is true and gitWorktreeMount.mode is 'mount'",
            });
          }
        }
      }

      if (dcRaw.startupCmd !== undefined) {
        if (dcRaw.startupCmd === null) {
          dc.startupCmd = null;
        } else {
          const startup = validateStringArray(dcRaw.startupCmd, `${dcBase}.startupCmd`, errors, {
            allowEmpty: false,
            itemCheck: isNonEmptyArgvString,
          });
          if (startup) {
            dc.startupCmd = startup;
          }
        }
      }

      if (dcRaw.teardownOnCleanup !== undefined) {
        if (typeof dcRaw.teardownOnCleanup !== "boolean") {
          errors.push({ path: `${dcBase}.teardownOnCleanup`, message: "must be a boolean" });
        } else {
          dc.teardownOnCleanup = dcRaw.teardownOnCleanup;
        }
      }
    }
  }

  return normalized;
}

function validateLocalWorktreeObject(raw, basePath, errors) {
  if (!isPlainObject(raw)) {
    errors.push({ path: basePath, message: "must be an object" });
    return {};
  }
  const normalized = {};
  for (const [key, val] of Object.entries(raw)) {
    const keyPath = `${basePath}.${key}`;
    if (!WORKTREE_LOCAL_KEYS.has(key)) {
      errors.push({ path: keyPath, message: `unknown property '${key}'` });
      continue;
    }
    if (key === "enabled") {
      if (typeof val !== "boolean") {
        errors.push({ path: keyPath, message: "must be a boolean" });
      } else {
        normalized.enabled = val;
      }
    } else if (key === "rootDir") {
      if (val === null) {
        normalized.rootDir = null;
      } else if (!isNonEmptyString(val) || val.includes("\0")) {
        errors.push({ path: keyPath, message: "must be a non-empty path string or null" });
      } else {
        normalized.rootDir = val.trim();
      }
    } else if (key === "cleanupOn") {
      if (typeof val !== "string" || !ALLOWED_WORKTREE_CLEANUP_MODE_SET.has(val)) {
        errors.push({
          path: keyPath,
          message: `must be one of: ${ALLOWED_WORKTREE_CLEANUP_MODES.join(", ")}`,
        });
      } else {
        normalized.cleanupOn = val;
      }
    } else if (key === "maxSlots") {
      if (!Number.isInteger(val) || val < 1 || val > 64) {
        errors.push({ path: keyPath, message: "must be an integer between 1 and 64" });
      } else {
        normalized.maxSlots = val;
      }
    }
  }
  return normalized;
}

/**
 * Returns true if `relPath` targets a forbidden secret file (`.env*` other than
 * `.env.example` / `.env.sample`, `*.pem`, or `*.key`).
 */
export function isForbiddenSecretFile(relPath) {
  const base = String(relPath ?? "").replace(/\\/g, "/").split("/").pop().toLowerCase();
  if (base === ".env.example" || base === ".env.sample") {
    return false;
  }
  if (base.startsWith(".env")) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key")) {
    return true;
  }
  return false;
}

/**
 * Validate and normalize a repo-relative file path for a declarative handoff hook.
 * Enforces exact repo-relative file semantics (no leading slash, drive prefix, traversal,
 * directory suffix, glob wildcards, `.git` metadata, or forbidden secret files).
 */
export function normalizeHandoffTargetPath(rawPath) {
  if (typeof rawPath !== "string") {
    throw new Error("handoff hook path must be a non-empty string");
  }
  if (rawPath.includes("\0")) {
    throw new Error("handoff hook path must not contain NUL bytes");
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("handoff hook path must be a non-empty string");
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new Error(`handoff hook path "${rawPath}" must be repo-relative (no leading slash)`);
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`handoff hook path "${rawPath}" must not include a Windows drive prefix`);
  }

  let posix = trimmed.replace(/\\/g, "/");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }
  if (posix.length === 0 || posix.endsWith("/")) {
    throw new Error(`handoff hook path "${rawPath}" must target a file, not a directory`);
  }
  if (hasGlobWildcard(posix)) {
    throw new Error(`handoff hook path "${rawPath}" must be an exact file path without glob wildcards`);
  }

  const segments = posix.split("/");
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new Error(`handoff hook path "${rawPath}" must not contain empty path segments`);
    }
    if (seg === "." || seg === "..") {
      throw new Error(`handoff hook path "${rawPath}" must not contain '.' or '..' traversal segments`);
    }
  }
  if (segments[0].toLowerCase() === ".git") {
    throw new Error(`handoff hook path "${rawPath}" must not target .git metadata`);
  }

  const normalized = segments.join("/");
  if (isForbiddenSecretFile(normalized)) {
    throw new Error(`handoff hook path "${rawPath}" must not target a forbidden secret file`);
  }

  return normalized;
}

function schemaFailure(errors) {
  return {
    ok: false,
    code: "SCHEMA_VIOLATION",
    errors,
  };
}

function validateStringArray(value, path, errors, { allowEmpty = true, itemCheck = isNonEmptyString } = {}) {
  if (!Array.isArray(value)) {
    errors.push({ path, message: "must be an array of strings" });
    return null;
  }
  if (!allowEmpty && value.length === 0) {
    errors.push({ path, message: "must be a non-empty array of strings" });
    return null;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!itemCheck(value[i])) {
      errors.push({ path: `${path}[${i}]`, message: "must be a non-empty string" });
    }
  }
  return [...value];
}

function validateContextExcludeDirs(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push({ path, message: "must be an array of strings" });
    return [];
  }
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    const entryPath = `${path}[${i}]`;
    if (!isNonEmptyString(entry)) {
      errors.push({ path: entryPath, message: "must be a non-empty string" });
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
      errors.push({
        path: entryPath,
        message: "must be a relative directory name or path without a leading slash",
      });
      continue;
    }
    if (/^[a-zA-Z]:/.test(trimmed)) {
      errors.push({
        path: entryPath,
        message: "must not include a Windows drive prefix",
      });
      continue;
    }
    const rawSegments = trimmed.replace(/\\/g, "/").split("/");
    if (rawSegments.some((seg) => seg === "..")) {
      errors.push({
        path: entryPath,
        message: "must not contain '..' path traversal segments",
      });
      continue;
    }
    const segments = rawSegments.filter((seg) => seg.length > 0 && seg !== ".");
    if (segments.length === 0) {
      errors.push({
        path: entryPath,
        message: "must resolve to a non-empty relative directory name or path",
      });
    }
  }
  return [...value];
}

function validateIntMap(value, defaults, path, errors, { min = 0 } = {}) {
  if (value === undefined) {
    return { ...defaults };
  }
  if (!isPlainObject(value)) {
    errors.push({ path, message: "must be an object" });
    return { ...defaults };
  }
  const result = { ...defaults };
  for (const [key, val] of Object.entries(value)) {
    if (!Object.hasOwn(defaults, key)) {
      errors.push({ path: `${path}.${key}`, message: `unknown property '${key}'` });
      continue;
    }
    if (!Number.isInteger(val) || val < min) {
      errors.push({ path: `${path}.${key}`, message: `must be an integer >= ${min}` });
      continue;
    }
    result[key] = val;
  }
  return result;
}

/**
 * Validate and normalize a portable repository manifest (`repos/<name>.json`).
 */
export function validateManifest(obj) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return schemaFailure([{ path: "$", message: "manifest must be an object" }]);
  }

  if (obj.schemaVersion !== 1) {
    errors.push({ path: "$.schemaVersion", message: "must be 1" });
  }
  if (!isNonEmptyString(obj.name)) {
    errors.push({ path: "$.name", message: "must be a non-empty string" });
  }
  if (!isNonEmptyString(obj.baseBranch)) {
    errors.push({ path: "$.baseBranch", message: "must be a non-empty string" });
  }
  if (!isNonEmptyString(obj.branchTemplate)) {
    errors.push({ path: "$.branchTemplate", message: "must be a non-empty string" });
  }
  if (obj.commitStyle !== "conventional") {
    errors.push({ path: "$.commitStyle", message: "must be 'conventional'" });
  }

  let defaultLenses = [...DEFAULT_LENSES];
  if (obj.defaultLenses !== undefined) {
    if (!Array.isArray(obj.defaultLenses) || obj.defaultLenses.length === 0) {
      errors.push({ path: "$.defaultLenses", message: "must be a non-empty array of allowed lenses" });
    } else {
      for (let i = 0; i < obj.defaultLenses.length; i += 1) {
        if (!ALLOWED_LENS_SET.has(obj.defaultLenses[i])) {
          errors.push({
            path: `$.defaultLenses[${i}]`,
            message: `must be one of: ${ALLOWED_LENSES.join(", ")}`,
          });
        }
      }
      defaultLenses = [...obj.defaultLenses];
    }
  }

  let goldfishConcurrency = DEFAULT_GOLDFISH_CONCURRENCY;
  if (obj.goldfishConcurrency !== undefined) {
    if (!isValidGoldfishConcurrency(obj.goldfishConcurrency)) {
      errors.push({
        path: "$.goldfishConcurrency",
        message: "must be an integer between 1 and 4",
      });
    } else {
      goldfishConcurrency = obj.goldfishConcurrency;
    }
  }

  let paladinEnabled = false;
  if (obj.paladinEnabled !== undefined) {
    if (typeof obj.paladinEnabled !== "boolean") {
      errors.push({ path: "$.paladinEnabled", message: "must be a boolean" });
    } else {
      paladinEnabled = obj.paladinEnabled;
    }
  }

  let illusionistEnabled = false;
  if (obj.illusionistEnabled !== undefined) {
    if (typeof obj.illusionistEnabled !== "boolean") {
      errors.push({ path: "$.illusionistEnabled", message: "must be a boolean" });
    } else {
      illusionistEnabled = obj.illusionistEnabled;
    }
  }

  let issueComments = true;
  if (obj.issueComments !== undefined) {
    if (typeof obj.issueComments !== "boolean") {
      errors.push({ path: "$.issueComments", message: "must be a boolean" });
    } else {
      issueComments = obj.issueComments;
    }
  }

  const contextFiles =
    obj.contextFiles === undefined
      ? []
      : validateStringArray(obj.contextFiles, "$.contextFiles", errors) ?? [];

  const contextExcludeDirs =
    obj.contextExcludeDirs === undefined
      ? []
      : validateContextExcludeDirs(obj.contextExcludeDirs, "$.contextExcludeDirs", errors);

  const protectedPaths =
    obj.protectedPaths === undefined
      ? [...DEFAULT_PROTECTED_PATHS]
      : validateStringArray(obj.protectedPaths, "$.protectedPaths", errors) ?? [...DEFAULT_PROTECTED_PATHS];

  const testFilePatterns =
    obj.testFilePatterns === undefined
      ? [...DEFAULT_TEST_FILE_PATTERNS]
      : validateStringArray(obj.testFilePatterns, "$.testFilePatterns", errors) ?? [...DEFAULT_TEST_FILE_PATTERNS];

  const retryLimits = validateIntMap(obj.retryLimits, DEFAULT_RETRY_LIMITS, "$.retryLimits", errors, { min: 0 });
  const timeoutsSec = validateIntMap(obj.timeoutsSec, DEFAULT_TIMEOUTS_SEC, "$.timeoutsSec", errors, { min: 1 });

  const artificerParallel = /** @type {Record<string, any>} */ ({ ...DEFAULT_ARTIFICER_PARALLEL });
  if (obj.artificerParallel !== undefined) {
    if (!isPlainObject(obj.artificerParallel)) {
      errors.push({ path: "$.artificerParallel", message: "must be an object" });
    } else {
      for (const [key, val] of Object.entries(obj.artificerParallel)) {
        const keyPath = `$.artificerParallel.${key}`;
        if (!MANIFEST_ARTIFICER_PARALLEL_KEYS.has(key)) {
          errors.push({ path: keyPath, message: `unknown property '${key}'` });
          continue;
        }
        if (key === "enabled" || key === "fallbackToSingle") {
          if (typeof val !== "boolean") {
            errors.push({ path: keyPath, message: "must be a boolean" });
          } else {
            artificerParallel[key] = val;
          }
        } else if (key === "maxWorkers") {
          if (!Number.isInteger(val) || val < 1 || val > 8) {
            errors.push({ path: keyPath, message: "must be an integer between 1 and 8" });
          } else {
            artificerParallel.maxWorkers = val;
          }
        } else if (key === "maxPlanRetries") {
          if (!Number.isInteger(val) || val < 0 || val > 5) {
            errors.push({ path: keyPath, message: "must be an integer between 0 and 5" });
          } else {
            artificerParallel.maxPlanRetries = val;
          }
        } else if (key === "plannerTimeoutSec") {
          if (!Number.isInteger(val) || val < 10) {
            errors.push({ path: keyPath, message: "must be an integer >= 10" });
          } else {
            artificerParallel.plannerTimeoutSec = val;
          }
        } else if (key === "workerTimeoutSec") {
          if (val !== null && (!Number.isInteger(val) || val < 10)) {
            errors.push({ path: keyPath, message: "must be an integer >= 10 or null" });
          } else {
            artificerParallel.workerTimeoutSec = val;
          }
        } else if (key === "minFilesForWaves") {
          if (val !== null && (!Number.isInteger(val) || val < 0)) {
            errors.push({ path: keyPath, message: "must be an integer >= 0 or null" });
          } else {
            artificerParallel.minFilesForWaves = val;
          }
        }
      }
    }
  }

  const handoffHooks = [];
  if (obj.handoffHooks !== undefined) {
    if (!Array.isArray(obj.handoffHooks)) {
      errors.push({ path: "$.handoffHooks", message: "must be an array" });
    } else {
      for (let i = 0; i < obj.handoffHooks.length; i += 1) {
        const entry = obj.handoffHooks[i];
        const entryPath = `$.handoffHooks[${i}]`;
        if (!isPlainObject(entry)) {
          errors.push({ path: entryPath, message: "must be an object" });
          continue;
        }

        for (const key of Object.keys(entry)) {
          if (!HANDOFF_HOOK_KEYS.has(key)) {
            errors.push({
              path: `${entryPath}.${key}`,
              message: `unknown property '${key}'`,
            });
          }
        }

        if (entry.name !== undefined && !isNonEmptyString(entry.name)) {
          errors.push({ path: `${entryPath}.name`, message: "must be a non-empty string" });
        }

        let normalizedPath = "";
        try {
          normalizedPath = normalizeHandoffTargetPath(entry.path);
        } catch (err) {
          errors.push({ path: `${entryPath}.path`, message: err.message });
        }

        if (typeof entry.mode !== "string" || !ALLOWED_HANDOFF_HOOK_MODE_SET.has(entry.mode)) {
          errors.push({
            path: `${entryPath}.mode`,
            message: `must be one of: ${ALLOWED_HANDOFF_HOOK_MODES.join(", ")}`,
          });
        } else if (entry.mode === "prepend_after_marker") {
          if (!isNonEmptyString(entry.marker)) {
            errors.push({
              path: `${entryPath}.marker`,
              message: "must be a non-empty string when mode is 'prepend_after_marker'",
            });
          }
        } else if (entry.mode === "append") {
          if (entry.marker !== undefined) {
            errors.push({
              path: `${entryPath}.marker`,
              message: "must not be provided when mode is 'append'",
            });
          }
        }

        if (!isNonEmptyString(entry.template)) {
          errors.push({ path: `${entryPath}.template`, message: "must be a non-empty string" });
        } else {
          const invalidPlaceholders = [];
          const seenInvalid = new Set();
          const placeholderRe = new RegExp(HANDOFF_PLACEHOLDER_RE.source, HANDOFF_PLACEHOLDER_RE.flags);
          for (const match of entry.template.matchAll(placeholderRe)) {
            const token = match[1];
            if (!ALLOWED_HANDOFF_TEMPLATE_VAR_SET.has(token) && !seenInvalid.has(token)) {
              seenInvalid.add(token);
              invalidPlaceholders.push(`{{${token}}}`);
            }
          }
          if (invalidPlaceholders.length > 0) {
            errors.push({
              path: `${entryPath}.template`,
              message: `contains invalid placeholder(s): ${invalidPlaceholders.join(", ")}; allowed: ${ALLOWED_HANDOFF_TEMPLATE_VARS.join(", ")}`,
            });
          }
        }

        let createIfMissing = false;
        if (entry.createIfMissing !== undefined) {
          if (typeof entry.createIfMissing !== "boolean") {
            errors.push({ path: `${entryPath}.createIfMissing`, message: "must be a boolean" });
          } else if (entry.createIfMissing === true && entry.mode === "prepend_after_marker") {
            errors.push({
              path: `${entryPath}.createIfMissing`,
              message: "cannot be true when mode is 'prepend_after_marker'",
            });
          } else {
            createIfMissing = entry.createIfMissing;
          }
        }

        handoffHooks.push({
          name:
            typeof entry.name === "string" && entry.name.trim().length > 0
              ? entry.name.trim()
              : normalizedPath,
          path: normalizedPath,
          mode: entry.mode,
          ...(entry.mode === "prepend_after_marker" ? { marker: entry.marker } : {}),
          template: entry.template,
          createIfMissing,
        });
      }
    }
  }

  const artificerSandbox = validateArtificerSandboxObject(
    obj.artificerSandbox,
    "$.artificerSandbox",
    errors,
    { allowLocalFields: false }
  );

  const worktree = validateManifestWorktree(obj.worktree, errors);

  /** @type {{ commands: any[], preflightCmd?: string[] }} */
  const normalizedGauntlet = { commands: [] };
  if (!isPlainObject(obj.gauntlet)) {
    errors.push({ path: "$.gauntlet", message: "must be an object" });
  } else {
    if (obj.gauntlet.preflightCmd !== undefined) {
      const preflight = validateStringArray(obj.gauntlet.preflightCmd, "$.gauntlet.preflightCmd", errors, {
        allowEmpty: false,
        itemCheck: isNonEmptyArgvString,
      });
      if (preflight) {
        normalizedGauntlet.preflightCmd = preflight;
      }
    }

    if (!Array.isArray(obj.gauntlet.commands) || obj.gauntlet.commands.length === 0) {
      errors.push({ path: "$.gauntlet.commands", message: "must be a non-empty array" });
    } else {
      for (let i = 0; i < obj.gauntlet.commands.length; i += 1) {
        const entry = obj.gauntlet.commands[i];
        const entryPath = `$.gauntlet.commands[${i}]`;
        if (!isPlainObject(entry)) {
          errors.push({ path: entryPath, message: "must be an object" });
          continue;
        }
        if (!isNonEmptyString(entry.name)) {
          errors.push({ path: `${entryPath}.name`, message: "must be a non-empty string" });
        }
        const cmd = validateStringArray(entry.cmd, `${entryPath}.cmd`, errors, {
          allowEmpty: false,
          itemCheck: isNonEmptyArgvString,
        });
        let required = true;
        if (entry.required !== undefined) {
          if (typeof entry.required !== "boolean") {
            errors.push({ path: `${entryPath}.required`, message: "must be a boolean" });
          } else {
            required = entry.required;
          }
        }
        let continueOnFail = false;
        if (entry.continueOnFail !== undefined) {
          if (typeof entry.continueOnFail !== "boolean") {
            errors.push({ path: `${entryPath}.continueOnFail`, message: "must be a boolean" });
          } else {
            continueOnFail = entry.continueOnFail;
          }
        }
        normalizedGauntlet.commands.push({
          name: entry.name,
          cmd: cmd ?? [],
          required,
          continueOnFail,
        });
      }
    }
  }

  if (errors.length > 0) {
    return schemaFailure(errors);
  }

  return {
    ok: true,
    value: {
      schemaVersion: 1,
      name: obj.name,
      baseBranch: obj.baseBranch,
      branchTemplate: obj.branchTemplate,
      commitStyle: "conventional",
      defaultLenses,
      goldfishConcurrency,
      paladinEnabled,
      illusionistEnabled,
      issueComments,
      contextFiles,
      contextExcludeDirs,
      protectedPaths,
      testFilePatterns,
      retryLimits,
      timeoutsSec,
      artificerParallel,
      artificerSandbox,
      handoffHooks,
      worktree,
      gauntlet: normalizedGauntlet,
    },
  };
}

/**
 * Validate and normalize workstation-local configuration (`guild.local.json`).
 */
export function validateLocalConfig(obj, { fromFile = true } = {}) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return schemaFailure([{ path: "$", message: "local config must be an object" }]);
  }

  let schemaVersion = 1;
  if (fromFile) {
    if (obj.schemaVersion !== 1) {
      errors.push({ path: "$.schemaVersion", message: "must be 1" });
    }
  } else if (obj.schemaVersion !== undefined) {
    if (obj.schemaVersion !== 1) {
      errors.push({ path: "$.schemaVersion", message: "must be 1" });
    }
  }

  let defaultAdapter = "agy";
  if (obj.defaultAdapter !== undefined) {
    if (!isNonEmptyString(obj.defaultAdapter)) {
      errors.push({ path: "$.defaultAdapter", message: "must be a non-empty string" });
    } else if (!SUPPORTED_ADAPTER_SET.has(obj.defaultAdapter)) {
      errors.push({
        path: "$.defaultAdapter",
        message: `must be one of: ${SUPPORTED_ADAPTERS.join(", ")}`,
      });
    } else {
      defaultAdapter = obj.defaultAdapter;
    }
  }

  let model = null;
  if (obj.model !== undefined && obj.model !== null) {
    if (!isNonEmptyString(obj.model)) {
      errors.push({ path: "$.model", message: "must be a non-empty string or null" });
    } else {
      model = obj.model;
    }
  }

  let effort = null;
  if (obj.effort !== undefined && obj.effort !== null) {
    if (!isNonEmptyString(obj.effort)) {
      errors.push({ path: "$.effort", message: "must be a non-empty string or null" });
    } else {
      effort = obj.effort;
    }
  }

  let localGoldfishConcurrency;
  if (obj.goldfishConcurrency !== undefined) {
    if (obj.goldfishConcurrency === null) {
      localGoldfishConcurrency = null;
    } else if (!isValidGoldfishConcurrency(obj.goldfishConcurrency)) {
      errors.push({
        path: "$.goldfishConcurrency",
        message: "must be an integer between 1 and 4 or null",
      });
    } else {
      localGoldfishConcurrency = obj.goldfishConcurrency;
    }
  }

  const secretEnvVars =
    obj.secretEnvVars === undefined
      ? []
      : validateStringArray(obj.secretEnvVars, "$.secretEnvVars", errors) ?? [];

  const adapters = {};
  if (obj.adapters !== undefined) {
    if (!isPlainObject(obj.adapters)) {
      errors.push({ path: "$.adapters", message: "must be an object" });
    } else {
      for (const [adapterName, adapterCfg] of Object.entries(obj.adapters)) {
        const adapterPath = `$.adapters.${adapterName}`;
        if (!isPlainObject(adapterCfg)) {
          errors.push({ path: adapterPath, message: "must be an object" });
          continue;
        }
        if (adapterCfg.binaryPath !== undefined && adapterCfg.binaryPath !== null && !isNonEmptyString(adapterCfg.binaryPath)) {
          errors.push({ path: `${adapterPath}.binaryPath`, message: "must be a non-empty string or null" });
        }
        if (adapterCfg.containerBinaryPath !== undefined && adapterCfg.containerBinaryPath !== null) {
          const cbp = adapterCfg.containerBinaryPath;
          if (
            !isNonEmptyString(cbp) ||
            cbp.includes("\0") ||
            /\s/.test(cbp) ||
            cbp.includes("\\") ||
            /^[A-Za-z]:/.test(cbp)
          ) {
            errors.push({
              path: `${adapterPath}.containerBinaryPath`,
              message: "must be null or a non-empty POSIX binary name/path without whitespace, backslashes, NUL, or Windows drive prefix",
            });
          }
        }
        adapters[adapterName] = { ...adapterCfg };
      }
    }
  }

  const repos = {};
  if (obj.repos !== undefined) {
    if (!isPlainObject(obj.repos)) {
      errors.push({ path: "$.repos", message: "must be an object" });
    } else {
      for (const [repoKey, repoCfg] of Object.entries(obj.repos)) {
        const repoPathKey = `$.repos.${repoKey}`;
        if (!isPlainObject(repoCfg)) {
          errors.push({ path: repoPathKey, message: "must be an object" });
          continue;
        }
        const normalizedRepo = {};
        if (repoCfg.repoPath !== undefined) {
          if (!isNonEmptyString(repoCfg.repoPath)) {
            errors.push({ path: `${repoPathKey}.repoPath`, message: "must be a non-empty string" });
          } else {
            normalizedRepo.repoPath = repoCfg.repoPath;
          }
        }
        if (repoCfg.gitGlobalArgs !== undefined) {
          const args = validateStringArray(repoCfg.gitGlobalArgs, `${repoPathKey}.gitGlobalArgs`, errors, {
            allowEmpty: true,
            itemCheck: isNonEmptyArgvString,
          });
          if (args) {
            normalizedRepo.gitGlobalArgs = args;
          }
        }
        if (repoCfg.worktree !== undefined) {
          normalizedRepo.worktree = validateLocalWorktreeObject(
            repoCfg.worktree,
            `${repoPathKey}.worktree`,
            errors
          );
        }
        if (repoCfg.artificerSandbox !== undefined) {
          normalizedRepo.artificerSandbox = validateArtificerSandboxObject(
            repoCfg.artificerSandbox,
            `${repoPathKey}.artificerSandbox`,
            errors,
            { allowLocalFields: true }
          );
        }
        repos[repoKey] = normalizedRepo;
      }
    }
  }

  let localWorktree;
  if (obj.worktree !== undefined) {
    localWorktree = validateLocalWorktreeObject(obj.worktree, "$.worktree", errors);
  }

  let localArtificerSandbox;
  if (obj.artificerSandbox !== undefined) {
    localArtificerSandbox = validateArtificerSandboxObject(
      obj.artificerSandbox,
      "$.artificerSandbox",
      errors,
      { allowLocalFields: true }
    );
  }

  /** @type {Record<string, any> | undefined} */
  let localArtificerParallel;
  if (obj.artificerParallel !== undefined) {
    if (!isPlainObject(obj.artificerParallel)) {
      errors.push({ path: "$.artificerParallel", message: "must be an object" });
    } else {
      localArtificerParallel = {};
      for (const [key, val] of Object.entries(obj.artificerParallel)) {
        const keyPath = `$.artificerParallel.${key}`;
        if (!LOCAL_ARTIFICER_PARALLEL_KEYS.has(key)) {
          errors.push({ path: keyPath, message: `unknown property '${key}'` });
          continue;
        }
        if (key === "enabled") {
          if (typeof val !== "boolean") {
            errors.push({ path: keyPath, message: "must be a boolean" });
          } else {
            localArtificerParallel.enabled = val;
          }
        } else if (key === "maxWorkers") {
          if (!Number.isInteger(val) || val < 1 || val > 8) {
            errors.push({ path: keyPath, message: "must be an integer between 1 and 8" });
          } else {
            localArtificerParallel.maxWorkers = val;
          }
        } else if (key === "minFilesForWaves") {
          if (val !== null && (!Number.isInteger(val) || val < 0)) {
            errors.push({ path: keyPath, message: "must be an integer >= 0 or null" });
          } else {
            localArtificerParallel.minFilesForWaves = val;
          }
        }
      }
    }
  }

  let roleOverrides;
  if (obj.roleOverrides !== undefined) {
    if (!isPlainObject(obj.roleOverrides)) {
      errors.push({ path: "$.roleOverrides", message: "must be an object" });
    } else {
      roleOverrides = {};
      for (const [roleKey, roleCfg] of Object.entries(obj.roleOverrides)) {
        const rolePath = `$.roleOverrides.${roleKey}`;
        if (!ALLOWED_ROLE_OVERRIDE_SET.has(roleKey)) {
          errors.push({
            path: rolePath,
            message: `unknown role override '${roleKey}'; allowed: ${ALLOWED_ROLE_OVERRIDE_KEYS.join(", ")}`,
          });
          continue;
        }
        if (!isPlainObject(roleCfg)) {
          errors.push({ path: rolePath, message: "must be an object" });
          continue;
        }
        const normalizedEntry = {};
        for (const [propKey, propVal] of Object.entries(roleCfg)) {
          const propPath = `${rolePath}.${propKey}`;
          if (!ROLE_OVERRIDE_ENTRY_KEYS.has(propKey)) {
            errors.push({ path: propPath, message: `unknown property '${propKey}'` });
            continue;
          }
          if (propVal !== undefined && propVal !== null && !isNonEmptyString(propVal)) {
            errors.push({ path: propPath, message: "must be a non-empty string or null" });
            continue;
          }
          normalizedEntry[propKey] = propVal ?? null;
        }
        roleOverrides[roleKey] = normalizedEntry;
      }
    }
  }

  if (errors.length > 0) {
    return schemaFailure(errors);
  }

  return {
    ok: true,
    value: {
      schemaVersion,
      defaultAdapter,
      model,
      effort,
      secretEnvVars,
      adapters,
      repos,
      ...(obj.goldfishConcurrency !== undefined ? { goldfishConcurrency: localGoldfishConcurrency } : {}),
      ...(obj.worktree !== undefined ? { worktree: localWorktree } : {}),
      ...(obj.artificerSandbox !== undefined ? { artificerSandbox: localArtificerSandbox } : {}),
      ...(obj.artificerParallel !== undefined ? { artificerParallel: localArtificerParallel } : {}),
      ...(obj.roleOverrides !== undefined ? { roleOverrides } : {}),
    },
  };
}

/**
 * Validate a Paladin review report with exact parity to `schemas/review-report.schema.json`.
 */
export function validateReviewReport(obj) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return schemaFailure([{ path: "$", message: "review report must be an object" }]);
  }

  for (const key of Object.keys(obj)) {
    if (!REVIEW_TOP_KEYS.has(key)) {
      errors.push({ path: `$.${key}`, message: `additional property '${key}' is not allowed` });
    }
  }

  if (typeof obj.verdict !== "string" || !REVIEW_VERDICTS.has(obj.verdict)) {
    errors.push({ path: "$.verdict", message: "must be 'APPROVE' or 'REQUEST_CHANGES'" });
  }

  if (!isNonEmptyString(obj.summary)) {
    errors.push({ path: "$.summary", message: "must be a non-empty string" });
  }

  const normalizedFindings = [];
  if (!Array.isArray(obj.findings)) {
    errors.push({ path: "$.findings", message: "must be an array" });
  } else {
    for (let i = 0; i < obj.findings.length; i += 1) {
      const finding = obj.findings[i];
      const fPath = `$.findings[${i}]`;
      if (!isPlainObject(finding)) {
        errors.push({ path: fPath, message: "must be an object" });
        continue;
      }
      for (const key of Object.keys(finding)) {
        if (!REVIEW_FINDING_KEYS.has(key)) {
          errors.push({ path: `${fPath}.${key}`, message: `additional property '${key}' is not allowed` });
        }
      }
      if (typeof finding.severity !== "string" || !REVIEW_SEVERITIES.has(finding.severity)) {
        errors.push({ path: `${fPath}.severity`, message: "must be 'blocker', 'major', or 'nit'" });
      }
      if (!isNonEmptyString(finding.file)) {
        errors.push({ path: `${fPath}.file`, message: "must be a non-empty string" });
      }
      if (finding.line !== undefined) {
        if (!Number.isInteger(finding.line) || finding.line < 1) {
          errors.push({ path: `${fPath}.line`, message: "must be an integer >= 1" });
        }
      }
      if (!isNonEmptyString(finding.issue)) {
        errors.push({ path: `${fPath}.issue`, message: "must be a non-empty string" });
      }
      if (!isNonEmptyString(finding.fix)) {
        errors.push({ path: `${fPath}.fix`, message: "must be a non-empty string" });
      }

      const normalized = {
        severity: finding.severity,
        file: finding.file,
        ...(finding.line !== undefined ? { line: finding.line } : {}),
        issue: finding.issue,
        fix: finding.fix,
      };
      normalizedFindings.push(normalized);
    }
  }

  if (errors.length > 0) {
    return schemaFailure(errors);
  }

  return {
    ok: true,
    value: {
      verdict: obj.verdict,
      summary: obj.summary,
      findings: normalizedFindings,
    },
  };
}

const H1_HEADING_RE = /^#[ \t]+\S+/;
const BLANK_LINE_RE = /^[ \t]*$/;
const COMMENT_LINE_RE = /^[ \t]*#/;
const INDENTED_CONTINUATION_RE = /^[ \t]+\S/;
const FLOW_CLOSER_RE = /^[\]}],?[ \t]*(?:#.*)?$/;

const YAML_OPEN_RE = /^---[ \t]*$/;
const YAML_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const YAML_KEY_VALUE_RE =
  /^(?:[A-Za-z0-9_.-]+|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')[ \t]*:(?:[ \t]|$)/;
const YAML_SEQ_ITEM_RE = /^-[ \t]+\S/;

const TOML_OPEN_RE = /^\+\+\+[ \t]*$/;
const TOML_CLOSE_RE = /^\+\+\+[ \t]*$/;
const TOML_KEY_VALUE_RE =
  /^(?:[A-Za-z0-9_-]+|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')(?:[ \t]*\.[ \t]*(?:[A-Za-z0-9_-]+|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*'))*[ \t]*=/;
const TOML_TABLE_HEADER_RE = /^(?:\[\[[^[\]\n]+\]\]|\[[^[\]\n]+\])[ \t]*(?:#.*)?$/;
const TOML_MULTILINE_TERM_RE = /^(?:"""|''')[ \t]*(?:#.*)?$/;

function matchFenceOpen(line) {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) {
    return null;
  }
  const marker = m[1];
  const info = m[2];
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (marker[0] === "`" && info.includes("`")) {
    return null;
  }
  return {
    char: marker[0],
    length: marker.length,
    info: info.trim(),
  };
}

function isFenceClose(line, fenceChar, fenceLen) {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*$/);
  return Boolean(m && m[1][0] === fenceChar && m[1].length >= fenceLen);
}

function updateHtmlCommentState(line, inComment) {
  let state = inComment;
  let pos = 0;
  while (pos < line.length) {
    if (state) {
      const closeIdx = line.indexOf("-->", pos);
      if (closeIdx === -1) {
        return true;
      }
      state = false;
      pos = closeIdx + 3;
    } else {
      const openIdx = line.indexOf("<!--", pos);
      if (openIdx === -1) {
        return false;
      }
      state = true;
      pos = openIdx + 4;
    }
  }
  return state;
}

function matchFrontmatterAt(lines, startIdx) {
  const openLine = lines[startIdx];
  let kind = null;
  if (YAML_OPEN_RE.test(openLine)) {
    kind = "yaml";
  } else if (TOML_OPEN_RE.test(openLine)) {
    kind = "toml";
  } else {
    return null;
  }

  let hasKeyOrTable = false;

  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const line = lines[j];
    if (kind === "yaml" ? YAML_CLOSE_RE.test(line) : TOML_CLOSE_RE.test(line)) {
      return hasKeyOrTable ? { start: startIdx, end: j } : null;
    }

    if (matchFenceOpen(line)) {
      return null;
    }

    if (BLANK_LINE_RE.test(line) || COMMENT_LINE_RE.test(line)) {
      continue;
    }

    if (kind === "yaml") {
      if (YAML_KEY_VALUE_RE.test(line)) {
        hasKeyOrTable = true;
        continue;
      }
      if (hasKeyOrTable && YAML_SEQ_ITEM_RE.test(line)) {
        continue;
      }
    } else {
      if (TOML_KEY_VALUE_RE.test(line) || TOML_TABLE_HEADER_RE.test(line)) {
        hasKeyOrTable = true;
        continue;
      }
      if (hasKeyOrTable && TOML_MULTILINE_TERM_RE.test(line)) {
        continue;
      }
    }

    if (hasKeyOrTable && (INDENTED_CONTINUATION_RE.test(line) || FLOW_CLOSER_RE.test(line))) {
      continue;
    }

    return null;
  }

  return null;
}

function isOnlyHtmlCommentsAndBlanks(lines, endExclusive) {
  let inComment = false;
  let firstCommentIdx = -1;

  for (let k = 0; k < endExclusive; k += 1) {
    const line = lines[k];
    let pos = 0;
    while (pos < line.length) {
      if (inComment) {
        const closeIdx = line.indexOf("-->", pos);
        if (closeIdx === -1) {
          break;
        }
        inComment = false;
        pos = closeIdx + 3;
      } else {
        while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
          pos += 1;
        }
        if (pos >= line.length) {
          break;
        }
        if (line.startsWith("<!--", pos)) {
          if (firstCommentIdx === -1) {
            firstCommentIdx = k;
          }
          inComment = true;
          pos += 4;
        } else {
          return { ok: false, firstContentIndex: -1 };
        }
      }
    }
  }

  if (inComment) {
    return { ok: false, firstContentIndex: -1 };
  }

  return {
    ok: true,
    firstContentIndex: firstCommentIdx === -1 ? endExclusive : firstCommentIdx,
  };
}

function hasUnfencedH1(lines, startIdx) {
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inHtmlComment = false;

  for (let k = startIdx; k < lines.length; k += 1) {
    const line = lines[k];
    if (inFence) {
      if (isFenceClose(line, fenceChar, fenceLen)) {
        inFence = false;
      }
      continue;
    }
    if (inHtmlComment) {
      inHtmlComment = updateHtmlCommentState(line, true);
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      inFence = true;
      fenceChar = fence.char;
      fenceLen = fence.length;
      continue;
    }

    if (H1_HEADING_RE.test(line)) {
      return true;
    }

    inHtmlComment = updateHtmlCommentState(line, false);
  }

  return false;
}

function stripOuterMarkdownFence(normalized) {
  const trimmed = normalized.trim();
  const lines = trimmed.split("\n");
  if (lines.length < 2) {
    return normalized;
  }

  let openIdx = -1;
  let fenceLen = 0;

  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i];
    if (matchFrontmatterAt(lines, i) || H1_HEADING_RE.test(line)) {
      openIdx = -1;
      break;
    }
    const fence = matchFenceOpen(line);
    if (fence) {
      if (fence.char === "`" && /^(?:markdown|md)$/i.test(fence.info)) {
        openIdx = i;
        fenceLen = fence.length;
      } else {
        openIdx = -1;
      }
      break;
    }
  }

  if (openIdx === -1) {
    return normalized;
  }

  if (!isFenceClose(lines[lines.length - 1], "`", fenceLen)) {
    return normalized;
  }

  // Ensure the outer fence wraps the entire document (not closed early before another block).
  let inInnerFence = false;
  let innerChar = "";
  let innerLen = 0;

  for (let i = openIdx + 1; i < lines.length - 1; i += 1) {
    const line = lines[i];
    if (!inInnerFence) {
      const inner = matchFenceOpen(line);
      if (inner) {
        if (inner.info.length === 0 && inner.char === "`" && inner.length >= fenceLen) {
          // Bare backtick fence >= outer fenceLen closes the outer fence early.
          return normalized;
        }
        inInnerFence = true;
        innerChar = inner.char;
        innerLen = inner.length;
      }
    } else if (isFenceClose(line, innerChar, innerLen)) {
      inInnerFence = false;
    }
  }

  if (inInnerFence) {
    return normalized;
  }

  return lines.slice(openIdx + 1, -1).join("\n");
}

function stripLeadingPreamble(markdown) {
  const lines = markdown.split("\n");
  const firstNonBlank = lines.findIndex((line) => !BLANK_LINE_RE.test(line));
  if (firstNonBlank === -1) {
    return markdown;
  }

  if (matchFrontmatterAt(lines, firstNonBlank)) {
    return lines.slice(firstNonBlank).join("\n");
  }

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inHtmlComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (inFence) {
      if (isFenceClose(line, fenceChar, fenceLen)) {
        inFence = false;
      }
      continue;
    }
    if (inHtmlComment) {
      inHtmlComment = updateHtmlCommentState(line, true);
      continue;
    }

    const fm = matchFrontmatterAt(lines, i);
    if (fm) {
      if (hasUnfencedH1(lines, fm.end + 1)) {
        return lines.slice(i).join("\n");
      }
      i = fm.end;
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      inFence = true;
      fenceChar = fence.char;
      fenceLen = fence.length;
      continue;
    }

    if (H1_HEADING_RE.test(line)) {
      if (i === 0) {
        return markdown;
      }
      const prefix = isOnlyHtmlCommentsAndBlanks(lines, i);
      if (prefix.ok) {
        return lines.slice(prefix.firstContentIndex).join("\n");
      }
      return lines.slice(i).join("\n");
    }

    inHtmlComment = updateHtmlCommentState(line, false);
  }

  return markdown;
}

function hasValidH1Heading(markdown) {
  const lines = markdown.split("\n");
  let inHtmlComment = false;

  for (let k = 0; k < lines.length; k += 1) {
    const line = lines[k];
    if (inHtmlComment) {
      inHtmlComment = updateHtmlCommentState(line, true);
      continue;
    }

    const fm = matchFrontmatterAt(lines, k);
    if (fm) {
      k = fm.end;
      continue;
    }

    if (H1_HEADING_RE.test(line)) {
      return true;
    }

    inHtmlComment = updateHtmlCommentState(line, false);
  }

  return false;
}

/**
 * Extract the text of the first unfenced, uncommented top-level `# <title>` H1 heading,
 * skipping YAML/TOML frontmatter, HTML comments, and fenced code blocks.
 * Returns `""` if none is found or if input is not a string.
 */
export function extractFirstH1Heading(markdown) {
  if (typeof markdown !== "string") {
    return "";
  }

  const normalized = markdown
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/^\uFEFF/, "");
  const lines = normalized.split("\n");

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inHtmlComment = false;

  for (let k = 0; k < lines.length; k += 1) {
    const line = lines[k];

    if (inFence) {
      if (isFenceClose(line, fenceChar, fenceLen)) {
        inFence = false;
      }
      continue;
    }

    if (inHtmlComment) {
      inHtmlComment = updateHtmlCommentState(line, true);
      continue;
    }

    const fm = matchFrontmatterAt(lines, k);
    if (fm) {
      k = fm.end;
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      inFence = true;
      fenceChar = fence.char;
      fenceLen = fence.length;
      continue;
    }

    if (H1_HEADING_RE.test(line)) {
      return line
        .replace(/^#[ \t]+/, "")
        .replace(/[ \t]+#+[ \t]*$/, "")
        .trim();
    }

    inHtmlComment = updateHtmlCommentState(line, false);
  }

  return "";
}

/**
 * Normalize line endings, strip a leading UTF-8 BOM, unwrap a single outer
 * markdown/md code fence (with optional leading conversational preamble),
 * and strip conversational preamble before the first top-level H1 heading
 * while preserving legitimate YAML/TOML frontmatter and leading HTML comments.
 */
export function sanitizeMarkdownArtifact(text) {
  if (typeof text !== "string") {
    return "";
  }

  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/^\uFEFF/, "");
  const unfenced = stripOuterMarkdownFence(normalized);
  return stripLeadingPreamble(unfenced);
}

/**
 * Validate a Markdown artifact returned by an agent role.
 */
export function validateMarkdownArtifact(text) {
  if (typeof text !== "string") {
    return { ok: false, errors: ["Markdown artifact must be a string."] };
  }

  const markdown = sanitizeMarkdownArtifact(text);
  const errors = [];

  const nonWhitespaceCount = markdown.replace(/\s+/g, "").length;
  if (nonWhitespaceCount < 40) {
    errors.push("Markdown artifact must contain at least 40 non-whitespace characters.");
  }

  if (!hasValidH1Heading(markdown)) {
    errors.push("Markdown artifact must contain at least one top-level '# ' heading.");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, markdown };
}

/**
 * Scan spec Markdown for unresolved '🛑' checkpoint markers outside fenced code blocks
 * and outside Post-PR / DM Checklist sections.
 */
export function findUnresolvedCheckpoints(specMarkdown) {
  if (typeof specMarkdown !== "string") {
    return [];
  }

  const lines = specMarkdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const matches = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inExcludedSection = false;

  for (const line of lines) {
    if (!inFence) {
      const fence = matchFenceOpen(line);
      if (fence) {
        inFence = true;
        fenceChar = fence.char;
        fenceLen = fence.length;
        continue;
      }
    } else {
      if (isFenceClose(line, fenceChar, fenceLen)) {
        inFence = false;
      }
      continue;
    }

    if (/^##\s+(Post-PR|DM Checklist)\b/i.test(line)) {
      inExcludedSection = true;
      continue;
    }

    if (/^#{1,2}\s+/.test(line)) {
      inExcludedSection = false;
    }

    if (!inExcludedSection && line.includes("🛑")) {
      matches.push(line.trim());
    }
  }

  return matches;
}

const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

const ESTIMATOR_EXCLUDED_HEADINGS = new Set([
  "live codebase audit",
  "out of scope",
  "explicitly out of scope",
  "non-goals",
  "explicit non-goals",
  "post-pr dm checklist",
  "dm checklist",
  "open human decisions",
  "open questions",
  "alternatives considered",
]);

const ESTIMATOR_EXCLUDED_TOP_DIRS = new Set([
  ".git",
  "quests",
  "logs",
  "artifacts",
  "drafts",
]);

const ESTIMATOR_EXCLUDED_BARE_FILES = new Set([
  "spec.md",
  "spec.draft.md",
  "spec.baseline.md",
  "design.md",
  "design.draft.md",
  "context-pack.md",
  "state.json",
  "events.jsonl",
  "guild.local.json",
]);

const KNOWN_ROOT_FILE_EXTENSIONS = new Set([
  "mjs",
  "cjs",
  "js",
  "jsx",
  "ts",
  "tsx",
  "mts",
  "cts",
  "json",
  "jsonc",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "md",
  "mdx",
  "txt",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "svg",
  "xml",
  "sql",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "bat",
  "cmd",
  "py",
  "rb",
  "ex",
  "exs",
  "go",
  "rs",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "php",
  "swift",
  "dart",
  "vue",
  "svelte",
  "ini",
  "cfg",
  "conf",
  "lock",
  "example",
  "sample",
  "csv",
  "tsv",
  "graphql",
  "gql",
  "proto",
  "prisma",
  "tf",
  "hcl",
  "nix",
  "mk",
  "gradle",
  "properties",
]);

function stripHtmlCommentsFromLine(line, inComment) {
  let state = inComment;
  let pos = 0;
  let out = "";
  while (pos < line.length) {
    if (state) {
      const closeIdx = line.indexOf("-->", pos);
      if (closeIdx === -1) {
        return { text: out, inComment: true };
      }
      state = false;
      pos = closeIdx + 3;
    } else {
      const openIdx = line.indexOf("<!--", pos);
      if (openIdx === -1) {
        out += line.slice(pos);
        return { text: out, inComment: false };
      }
      out += line.slice(pos, openIdx);
      state = true;
      pos = openIdx + 4;
    }
  }
  return { text: out, inComment: state };
}

function scanMarkdownStructure(markdown) {
  const normalized =
    typeof markdown === "string"
      ? markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\uFEFF/, "")
      : "";
  const lines = normalized.length > 0 ? normalized.split("\n") : [];
  const activeMask = new Array(lines.length).fill(false);
  const activeLines = new Array(lines.length).fill("");
  const headings = [];

  if (lines.length === 0) {
    return { normalized, lines, activeMask, activeLines, headings };
  }

  const firstNonBlank = lines.findIndex((line) => !BLANK_LINE_RE.test(line));
  let startIdx = 0;
  if (firstNonBlank !== -1) {
    const fm = matchFrontmatterAt(lines, firstNonBlank);
    if (fm) {
      startIdx = fm.end + 1;
    }
  }

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inHtmlComment = false;

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];

    if (inFence) {
      if (isFenceClose(line, fenceChar, fenceLen)) {
        inFence = false;
      }
      continue;
    }

    if (inHtmlComment) {
      const stripped = stripHtmlCommentsFromLine(line, true);
      inHtmlComment = stripped.inComment;
      if (stripped.text.trim().length === 0) {
        continue;
      }
      const effectiveLine = stripped.text;
      activeMask[i] = true;
      activeLines[i] = effectiveLine;
      const hm = ATX_HEADING_RE.exec(effectiveLine);
      if (hm) {
        headings.push({
          level: hm[1].length,
          title: hm[2].trim(),
          line: i + 1,
          startLine: i,
          endLine: lines.length,
        });
      }
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      inFence = true;
      fenceChar = fence.char;
      fenceLen = fence.length;
      continue;
    }

    let effectiveLine = line;
    if (line.includes("<!--")) {
      const stripped = stripHtmlCommentsFromLine(line, false);
      inHtmlComment = stripped.inComment;
      effectiveLine = stripped.text;
      if (effectiveLine.trim().length === 0) {
        continue;
      }
    }

    activeMask[i] = true;
    activeLines[i] = effectiveLine;
    const hm = ATX_HEADING_RE.exec(effectiveLine);
    if (hm) {
      headings.push({
        level: hm[1].length,
        title: hm[2].trim(),
        line: i + 1,
        startLine: i,
        endLine: lines.length,
      });
    }
  }

  for (let h = 0; h < headings.length; h += 1) {
    const current = headings[h];
    let endLine = lines.length;
    for (let next = h + 1; next < headings.length; next += 1) {
      if (headings[next].level <= current.level) {
        endLine = headings[next].startLine;
        break;
      }
    }
    current.endLine = endLine;
  }

  return { normalized, lines, activeMask, activeLines, headings };
}

function normalizeHeadingKey(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^#{1,6}[ \t]+/, "")
    .replace(/[ \t]+#+[ \t]*$/, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function stripLeadingSectionNumber(key) {
  return key.replace(/^\d+(?:\.\d+)*\.?\s+/, "").trim();
}

/**
 * Extract requested Markdown heading sections from `specMarkdown`, handling preamble
 * frontmatter, code fences, HTML comments, duplicate headings, overlapping parent/child
 * spans, and safe full-spec fallback when omitted, empty, or completely unmatched.
 */
export function extractSpecSections(specMarkdown, requestedHeadings) {
  const { normalized, lines, headings } = scanMarkdownStructure(specMarkdown);
  const allHeadings = headings.map((h) => ({
    level: h.level,
    title: h.title,
    line: h.line,
  }));

  if (!Array.isArray(requestedHeadings) || requestedHeadings.length === 0) {
    return {
      text: normalized,
      matched: [],
      unmatched: [],
      fallbackToFull: true,
      allHeadings,
    };
  }

  const matched = [];
  const unmatched = [];
  const selectedSpans = [];

  for (const rawReq of requestedHeadings) {
    const reqStr = String(rawReq ?? "").trim();
    const reqKey = normalizeHeadingKey(reqStr);
    if (!reqKey) {
      unmatched.push(reqStr);
      continue;
    }

    let hits = headings.filter((h) => normalizeHeadingKey(h.title) === reqKey);
    if (hits.length === 0) {
      const strippedReqKey = stripLeadingSectionNumber(reqKey);
      if (strippedReqKey.length > 0) {
        hits = headings.filter(
          (h) => stripLeadingSectionNumber(normalizeHeadingKey(h.title)) === strippedReqKey
        );
      }
    }

    if (hits.length > 0) {
      matched.push(reqStr);
      for (const h of hits) {
        selectedSpans.push({ startLine: h.startLine, endLine: h.endLine });
      }
    } else {
      unmatched.push(reqStr);
    }
  }

  if (matched.length === 0) {
    return {
      text: normalized,
      matched: [],
      unmatched,
      fallbackToFull: true,
      allHeadings,
    };
  }

  selectedSpans.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  const mergedSpans = [];
  for (const span of selectedSpans) {
    const prev = mergedSpans[mergedSpans.length - 1];
    if (!prev || span.startLine > prev.endLine) {
      mergedSpans.push({ startLine: span.startLine, endLine: span.endLine });
    } else if (span.endLine > prev.endLine) {
      prev.endLine = span.endLine;
    }
  }

  const firstH1 = headings.find((h) => h.level === 1) ?? null;
  const h1Covered =
    firstH1 !== null &&
    mergedSpans.some((s) => firstH1.startLine >= s.startLine && firstH1.startLine < s.endLine);

  const chunks = [];
  if (firstH1 && !h1Covered) {
    chunks.push(lines[firstH1.startLine].trimEnd());
  }
  for (const span of mergedSpans) {
    const block = lines.slice(span.startLine, span.endLine).join("\n").trimEnd();
    if (block.length > 0) {
      chunks.push(block);
    }
  }

  const renderedText = chunks.length > 0 ? `${chunks.join("\n\n")}\n` : "";
  return {
    text: renderedText,
    matched,
    unmatched,
    fallbackToFull: false,
    allHeadings,
  };
}

function normalizeCandidateSpecFile(rawToken, { allowBareRootFile = false } = {}) {
  if (typeof rawToken !== "string") {
    return null;
  }
  let token = rawToken.trim();
  if (!token) {
    return null;
  }

  // Strip balanced Markdown emphasis wrappers without disturbing glob wildcards.
  if (
    (token.startsWith("**") && token.endsWith("**") && token.length > 4) ||
    (token.startsWith("__") && token.endsWith("__") && token.length > 4)
  ) {
    token = token.slice(2, -2).trim();
  }

  token = token.replace(/^["'(:;,!]+/, "").replace(/["'):;,!.]+$/, "");
  if (!token) {
    return null;
  }

  if (
    token.includes("://") ||
    /^mailto:/i.test(token) ||
    /[<>*?{}[\]]/.test(token) ||
    token.startsWith("/") ||
    token.startsWith("\\") ||
    /^[A-Za-z]:/.test(token)
  ) {
    return null;
  }

  let posix = token.replace(/\\/g, "/");
  posix = posix.replace(/(?::\d+(?:[:-]\d+)?|#L\d+(?:-L\d+)?)$/i, "");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }
  if (!posix || posix.endsWith("/")) {
    return null;
  }

  const segments = posix.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return null;
    }
  }

  const fileRe = /^(?:\.?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\.([A-Za-z][A-Za-z0-9]{0,9})$/;

  if (segments.length === 1) {
    if (!allowBareRootFile) {
      return null;
    }
    const base = segments[0];
    if (ESTIMATOR_EXCLUDED_BARE_FILES.has(base.toLowerCase())) {
      return null;
    }
    const m = fileRe.exec(base);
    if (!m || !KNOWN_ROOT_FILE_EXTENSIONS.has(m[1].toLowerCase())) {
      return null;
    }
    return base;
  }

  if (ESTIMATOR_EXCLUDED_TOP_DIRS.has(segments[0].toLowerCase())) {
    return null;
  }

  const dirSegRe = /^[A-Za-z0-9._@-]+$/;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (!dirSegRe.test(segments[i])) {
      return null;
    }
  }

  const last = segments[segments.length - 1];
  if (!fileRe.test(last)) {
    return null;
  }

  return segments.join("/");
}

/**
 * Deterministically estimate unique repo-relative target file paths referenced in `specMarkdown`,
 * scanning non-excluded active lines (ignoring preamble frontmatter, fenced code blocks,
 * HTML comments, audit/out-of-scope/checklist/decision sections, URLs, globs, and quest artifacts).
 */
export function estimateSpecTargetFiles(specMarkdown) {
  const { activeMask, activeLines, headings } = scanMarkdownStructure(specMarkdown);
  if (activeMask.length === 0) {
    return [];
  }

  const excludedLines = new Array(activeMask.length).fill(false);
  for (const h of headings) {
    const key = stripLeadingSectionNumber(normalizeHeadingKey(h.title));
    if (ESTIMATOR_EXCLUDED_HEADINGS.has(key)) {
      for (let lineIdx = h.startLine; lineIdx < h.endLine; lineIdx += 1) {
        excludedLines[lineIdx] = true;
      }
    }
  }

  const found = new Set();
  const urlRe = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s)\]>'"`]+|mailto:[^\s)\]>'"`]+/gi;
  const backtickRe = /`([^`\r\n]+)`/g;
  const mdLinkRe = /\[([^\]\r\n]+)\]\(([^)\r\n]+)\)/g;

  for (let i = 0; i < activeMask.length; i += 1) {
    if (!activeMask[i] || excludedLines[i]) {
      continue;
    }
    const lineWithoutUrls = activeLines[i].replace(urlRe, " ");

    // 1. Inspect backtick-quoted spans (allows both directory-qualified paths and root files).
    const plainLine = lineWithoutUrls.replace(backtickRe, (_full, inner) => {
      const trimmed = inner.trim();
      if (!trimmed) {
        return " ";
      }
      if (!/\s/.test(trimmed)) {
        const candidate = normalizeCandidateSpecFile(trimmed, { allowBareRootFile: true });
        if (candidate) {
          found.add(candidate);
        }
      } else {
        for (const sub of trimmed.split(/[\s,;()]+/)) {
          const candidate = normalizeCandidateSpecFile(sub, { allowBareRootFile: false });
          if (candidate) {
            found.add(candidate);
          }
        }
      }
      return " ";
    });

    // 2. Inspect remaining plain text and Markdown link targets for directory-qualified paths.
    const unwrapped = plainLine.replace(mdLinkRe, " $1 $2 ");
    for (const rawTok of unwrapped.split(/[\s,;()]+/)) {
      if (!rawTok || (!rawTok.includes("/") && !rawTok.includes("\\"))) {
        continue;
      }
      const candidate = normalizeCandidateSpecFile(rawTok, { allowBareRootFile: false });
      if (candidate) {
        found.add(candidate);
      }
    }
  }

  return [...found].sort();
}

function hasGlobWildcard(str) {
  return /[*?]/.test(str);
}

function escapeRegExpChar(ch) {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function normalizePatternForGlob(pattern) {
  let normalized = String(pattern ?? "").trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized.endsWith("/")) {
    normalized = normalized.replace(/\/+$/, "");
    if (normalized.length > 0) {
      normalized = `${normalized}/**`;
    }
  }
  return normalized;
}

/**
 * Validate and normalize a repo-relative owned path or glob pattern.
 * Converts `\` -> `/`, strips leading `./`, converts trailing `/` (`dir/`) to `dir/**`,
 * and rejects empty strings, NUL bytes, absolute paths, Windows drive prefixes, `..`,
 * `.git`, and `.git/**`.
 */
export function normalizeOwnedPattern(pattern) {
  if (typeof pattern !== "string") {
    throw new Error("owned path pattern must be a non-empty string");
  }
  if (pattern.includes("\0")) {
    throw new Error("owned path pattern must not contain NUL bytes");
  }
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    throw new Error("owned path pattern must be a non-empty string");
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new Error(`owned path pattern "${pattern}" must be repo-relative (no leading slash)`);
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`owned path pattern "${pattern}" must not include a Windows drive prefix`);
  }

  let posix = trimmed.replace(/\\/g, "/");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }
  if (posix.endsWith("/")) {
    const withoutTrailing = posix.replace(/\/+$/, "");
    if (withoutTrailing.length === 0) {
      throw new Error(`owned path pattern "${pattern}" must resolve to a non-empty relative path`);
    }
    posix = `${withoutTrailing}/**`;
  }

  const segments = posix.split("/");
  if (segments.length === 0) {
    throw new Error(`owned path pattern "${pattern}" must resolve to a non-empty relative path`);
  }
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new Error(`owned path pattern "${pattern}" must not contain empty path segments`);
    }
    if (seg === "." || seg === "..") {
      throw new Error(`owned path pattern "${pattern}" must not contain '.' or '..' traversal segments`);
    }
  }
  if (segments[0].toLowerCase() === ".git") {
    throw new Error(`owned path pattern "${pattern}" must not target .git metadata`);
  }

  return segments.join("/");
}

/**
 * Compile a normalized glob pattern (`*`, `**`, `?`) into a case-insensitive anchored RegExp
 * aligned with Git `:(glob,icase)` and Windows NTFS semantics.
 */
export function compileGlobMatcher(pattern) {
  const normalized = normalizePatternForGlob(pattern);
  let source = "";
  let i = 0;

  while (i < normalized.length) {
    if (normalized.slice(i, i + 3) === "**/") {
      source += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (i + 3 === normalized.length && normalized.slice(i) === "/**") {
      source += "/.*";
      i += 3;
      continue;
    }
    if (normalized.slice(i, i + 2) === "**") {
      source += ".*";
      i += 2;
      continue;
    }
    const ch = normalized[i];
    if (ch === "*") {
      source += "[^/]*";
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExpChar(ch);
    }
    i += 1;
  }

  return new RegExp(`^${source}$`, "i");
}

/**
 * Returns true iff `relPath` matches any pattern in `patterns`.
 */
export function matchesAnyOwnedPattern(relPath, patterns) {
  if (typeof relPath !== "string" || relPath.length === 0 || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  let normalized = relPath.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  for (const pat of patterns) {
    if (typeof pat !== "string" || pat.trim().length === 0) {
      continue;
    }
    if (compileGlobMatcher(pat).test(normalized)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a new array containing `manifest?.protectedPaths ?? []` followed by any
 * normalized `hook.path` from `manifest?.handoffHooks ?? []` not already matched
 * by an existing entry, without mutating `manifest.protectedPaths`.
 */
export function getEffectiveProtectedPaths(manifest) {
  const baseProtected = Array.isArray(manifest?.protectedPaths) ? manifest.protectedPaths : [];
  const effective = [...baseProtected];
  const hooks = Array.isArray(manifest?.handoffHooks) ? manifest.handoffHooks : [];
  for (const hook of hooks) {
    if (typeof hook?.path !== "string" || hook.path.trim().length === 0) {
      continue;
    }
    let hookPath;
    try {
      hookPath = normalizeHandoffTargetPath(hook.path);
    } catch {
      let fallback = hook.path.trim().replace(/\\/g, "/");
      while (fallback.startsWith("./")) {
        fallback = fallback.slice(2);
      }
      hookPath = fallback;
    }
    if (hookPath.length === 0) {
      continue;
    }
    if (!matchesAnyOwnedPattern(hookPath, effective)) {
      effective.push(hookPath);
    }
  }

  const dockerCompose = manifest?.worktree?.dockerCompose;
  const composeCandidates = [];
  if (typeof dockerCompose?.overrideFile === "string" && dockerCompose.overrideFile.trim().length > 0) {
    composeCandidates.push(dockerCompose.overrideFile);
  }
  if (dockerCompose?.enabled === true && Array.isArray(dockerCompose.files)) {
    for (const f of dockerCompose.files) {
      if (typeof f === "string" && f.trim().length > 0) {
        composeCandidates.push(f);
      }
    }
  }
  for (const rawCandidate of composeCandidates) {
    let composePath;
    try {
      composePath = normalizeComposeRelativePath(rawCandidate, "compose file");
    } catch {
      let fallback = rawCandidate.trim().replace(/\\/g, "/");
      while (fallback.startsWith("./")) {
        fallback = fallback.slice(2);
      }
      composePath = fallback;
    }
    if (composePath.length > 0 && !matchesAnyOwnedPattern(composePath, effective)) {
      effective.push(composePath);
    }
  }

  return effective;
}

function leadingLiteralCount(segs) {
  let count = 0;
  for (const seg of segs) {
    if (hasGlobWildcard(seg)) {
      break;
    }
    count += 1;
  }
  return count;
}

function minRequiredSegments(segs) {
  if (!segs.some((s) => s.includes("**"))) {
    return segs.length;
  }
  let count = 0;
  for (const seg of segs) {
    if (seg !== "**") {
      count += 1;
    }
  }
  if (segs.length > 1 && segs[segs.length - 1] === "**") {
    count += 1;
  }
  return count;
}

function singleSegmentsCanOverlap(segA, segB) {
  const wildA = hasGlobWildcard(segA);
  const wildB = hasGlobWildcard(segB);
  if (!wildA && !wildB) {
    return segA === segB;
  }
  if (!wildA && wildB) {
    return compileGlobMatcher(segB).test(segA);
  }
  if (wildA && !wildB) {
    return compileGlobMatcher(segA).test(segB);
  }

  const firstWildA = segA.search(/[*?]/);
  const firstWildB = segB.search(/[*?]/);
  const preA = firstWildA === -1 ? segA : segA.slice(0, firstWildA);
  const preB = firstWildB === -1 ? segB : segB.slice(0, firstWildB);
  const minPre = Math.min(preA.length, preB.length);
  if (minPre > 0 && preA.slice(0, minPre) !== preB.slice(0, minPre)) {
    return false;
  }

  const lastWildA = Math.max(segA.lastIndexOf("*"), segA.lastIndexOf("?"));
  const lastWildB = Math.max(segB.lastIndexOf("*"), segB.lastIndexOf("?"));
  const sufA = lastWildA === -1 ? segA : segA.slice(lastWildA + 1);
  const sufB = lastWildB === -1 ? segB : segB.slice(lastWildB + 1);
  const minSuf = Math.min(sufA.length, sufB.length);
  if (minSuf > 0 && sufA.slice(-minSuf) !== sufB.slice(-minSuf)) {
    return false;
  }

  return true;
}

/**
 * Conservative sibling-overlap check for two normalized path/glob patterns.
 * Returns `false` when the patterns are provably disjoint and `true` when they may overlap.
 */
export function patternsMayOverlap(patternA, patternB) {
  const a = normalizePatternForGlob(patternA).toLowerCase();
  const b = normalizePatternForGlob(patternB).toLowerCase();
  if (!a || !b) {
    return false;
  }

  const globA = hasGlobWildcard(a);
  const globB = hasGlobWildcard(b);

  if (!globA && !globB) {
    return a === b;
  }
  if (!globA && globB) {
    return compileGlobMatcher(b).test(a);
  }
  if (globA && !globB) {
    return compileGlobMatcher(a).test(b);
  }

  const segsA = a.split("/");
  const segsB = b.split("/");
  const hasDoubleStarA = a.includes("**");
  const hasDoubleStarB = b.includes("**");

  if (!hasDoubleStarA && !hasDoubleStarB && segsA.length !== segsB.length) {
    return false;
  }

  const minLen = Math.min(segsA.length, segsB.length);
  for (let i = 0; i < minLen; i += 1) {
    if (hasGlobWildcard(segsA[i]) || hasGlobWildcard(segsB[i])) {
      break;
    }
    if (segsA[i] !== segsB[i]) {
      return false;
    }
  }

  const leadA = leadingLiteralCount(segsA);
  const leadB = leadingLiteralCount(segsB);
  const minSegsA = minRequiredSegments(segsA);
  const minSegsB = minRequiredSegments(segsB);

  if (!hasDoubleStarA && (segsA.length < leadB || segsA.length < minSegsB)) {
    return false;
  }
  if (!hasDoubleStarB && (segsB.length < leadA || segsB.length < minSegsA)) {
    return false;
  }

  if (!hasDoubleStarA && !hasDoubleStarB && segsA.length === segsB.length) {
    for (let i = 0; i < segsA.length; i += 1) {
      if (!singleSegmentsCanOverlap(segsA[i], segsB[i])) {
        return false;
      }
    }
  }

  return true;
}

// Static check whether an owned path/glob pattern explicitly targets a protected path pattern.
// Separated from sibling overlap so global filename patterns like `**/Dockerfile*` do not
// falsely reject valid subtree globs like `src/observer/**` or `test/**` (which remain
// unconditionally enforced at runtime by `auditWriteChanges`).
export function isOwnedPatternTargetingProtected(ownedPattern, protectedPattern) {
  const owned = normalizePatternForGlob(ownedPattern).toLowerCase();
  const prot = normalizePatternForGlob(protectedPattern).toLowerCase();
  if (!owned || !prot) {
    return false;
  }

  if (!hasGlobWildcard(owned)) {
    return compileGlobMatcher(prot).test(owned);
  }

  if (owned === "**" || owned === "*") {
    return true;
  }

  if (prot.startsWith("**/")) {
    const protTail = prot.slice(3);
    if (owned === prot) {
      return true;
    }
    if (owned.endsWith("/**")) {
      return false;
    }
    const ownedLeaf = owned.split("/").pop() ?? "";
    if (!hasGlobWildcard(ownedLeaf)) {
      return compileGlobMatcher(protTail).test(ownedLeaf);
    }
    const protStem = protTail.replace(/[*?]+/g, "");
    return protStem.length > 0 && ownedLeaf.includes(protStem);
  }

  return patternsMayOverlap(owned, prot);
}

/**
 * Validate a wave-decomposition plan with exact parity to `schemas/wave-plan.schema.json`,
 * plus sequential wave indices, unique task IDs, owned-path normalization, protected-path
 * static rejection, and sibling disjointness enforcement within `parallel` waves.
 */
export function validateWavePlan(obj, { protectedPaths = [] } = {}) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return schemaFailure([{ path: "$", message: "wave plan must be an object" }]);
  }

  for (const key of Object.keys(obj)) {
    if (!WAVE_PLAN_TOP_KEYS.has(key)) {
      errors.push({ path: `$.${key}`, message: `additional property '${key}' is not allowed` });
    }
  }

  if (typeof obj.mode !== "string" || !WAVE_PLAN_MODES.has(obj.mode)) {
    errors.push({ path: "$.mode", message: "must be 'single' or 'waves'" });
  }

  if (!isNonEmptyString(obj.rationale)) {
    errors.push({ path: "$.rationale", message: "must be a non-empty string" });
  }

  const normalizedWaves = [];
  const seenTaskIds = new Set();
  const safeProtected = Array.isArray(protectedPaths) ? protectedPaths : [];

  if (!Array.isArray(obj.waves)) {
    errors.push({ path: "$.waves", message: "must be an array" });
  } else {
    if (obj.mode === "single" && obj.waves.length > 0) {
      errors.push({ path: "$.waves", message: "must be empty when mode is 'single'" });
    }
    if (obj.mode === "waves" && obj.waves.length === 0) {
      errors.push({ path: "$.waves", message: "must be a non-empty array when mode is 'waves'" });
    }

    for (let i = 0; i < obj.waves.length; i += 1) {
      const wave = obj.waves[i];
      const wPath = `$.waves[${i}]`;
      if (!isPlainObject(wave)) {
        errors.push({ path: wPath, message: "must be an object" });
        continue;
      }

      for (const key of Object.keys(wave)) {
        if (!WAVE_OBJECT_KEYS.has(key)) {
          errors.push({ path: `${wPath}.${key}`, message: `additional property '${key}' is not allowed` });
        }
      }

      if (!Number.isInteger(wave.index) || wave.index < 1) {
        errors.push({ path: `${wPath}.index`, message: "must be an integer >= 1" });
      } else if (wave.index !== i + 1) {
        errors.push({
          path: `${wPath}.index`,
          message: `must be sequential (expected ${i + 1}, got ${wave.index})`,
        });
      }

      if (!isNonEmptyString(wave.name)) {
        errors.push({ path: `${wPath}.name`, message: "must be a non-empty string" });
      }

      if (typeof wave.kind !== "string" || !WAVE_KINDS.has(wave.kind)) {
        errors.push({ path: `${wPath}.kind`, message: "must be 'foundation', 'parallel', or 'integration'" });
      }

      const normalizedTasks = [];
      if (!Array.isArray(wave.tasks) || wave.tasks.length === 0) {
        errors.push({ path: `${wPath}.tasks`, message: "must be a non-empty array" });
      } else {
        if ((wave.kind === "foundation" || wave.kind === "integration") && wave.tasks.length !== 1) {
          errors.push({
            path: `${wPath}.tasks`,
            message: `${wave.kind} wave must contain exactly 1 task (got ${wave.tasks.length})`,
          });
        }

        for (let t = 0; t < wave.tasks.length; t += 1) {
          const task = wave.tasks[t];
          const tPath = `${wPath}.tasks[${t}]`;
          if (!isPlainObject(task)) {
            errors.push({ path: tPath, message: "must be an object" });
            continue;
          }

          for (const key of Object.keys(task)) {
            if (!WAVE_TASK_KEYS.has(key)) {
              errors.push({ path: `${tPath}.${key}`, message: `additional property '${key}' is not allowed` });
            }
          }

          if (typeof task.id !== "string" || !WAVE_TASK_ID_RE.test(task.id)) {
            errors.push({
              path: `${tPath}.id`,
              message: "must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/",
            });
          } else if (seenTaskIds.has(task.id)) {
            errors.push({
              path: `${tPath}.id`,
              message: `duplicate task id '${task.id}' across wave plan`,
            });
          } else {
            seenTaskIds.add(task.id);
          }

          if (!isNonEmptyString(task.title)) {
            errors.push({ path: `${tPath}.title`, message: "must be a non-empty string" });
          }

          if (!isNonEmptyString(task.instructions)) {
            errors.push({ path: `${tPath}.instructions`, message: "must be a non-empty string" });
          }

          let workerProfile = wave.kind === "parallel" ? "leaf" : "default";
          if (task.workerProfile !== undefined) {
            if (typeof task.workerProfile !== "string" || !WAVE_WORKER_PROFILES.has(task.workerProfile)) {
              errors.push({
                path: `${tPath}.workerProfile`,
                message: "must be 'default' or 'leaf'",
              });
            } else {
              workerProfile = task.workerProfile;
            }
          }

          const normalizedOwned = [];
          if (!Array.isArray(task.ownedPaths) || task.ownedPaths.length === 0) {
            errors.push({ path: `${tPath}.ownedPaths`, message: "must be a non-empty array of strings" });
          } else {
            for (let p = 0; p < task.ownedPaths.length; p += 1) {
              const rawPat = task.ownedPaths[p];
              const pPath = `${tPath}.ownedPaths[${p}]`;
              let normPat;
              try {
                normPat = normalizeOwnedPattern(rawPat);
              } catch (err) {
                errors.push({ path: pPath, message: err.message });
                continue;
              }

              let blockedByProt = null;
              for (const prot of safeProtected) {
                if (isOwnedPatternTargetingProtected(normPat, prot)) {
                  blockedByProt = prot;
                  break;
                }
              }
              if (blockedByProt !== null) {
                errors.push({
                  path: pPath,
                  message: `owned path '${normPat}' targets protected path pattern '${blockedByProt}'`,
                });
                continue;
              }
              normalizedOwned.push(normPat);
            }
          }

          let specSections;
          if (task.specSections !== undefined) {
            if (!Array.isArray(task.specSections)) {
              errors.push({
                path: `${tPath}.specSections`,
                message: "must be an array of strings",
              });
            } else {
              specSections = [];
              const seenSections = new Set();
              for (let s = 0; s < task.specSections.length; s += 1) {
                const rawSec = task.specSections[s];
                if (!isNonEmptyString(rawSec)) {
                  errors.push({
                    path: `${tPath}.specSections[${s}]`,
                    message: "must be a non-empty string",
                  });
                  continue;
                }
                const trimmedSec = rawSec.trim();
                const dedupKey = trimmedSec.toLowerCase();
                if (!seenSections.has(dedupKey)) {
                  seenSections.add(dedupKey);
                  specSections.push(trimmedSec);
                }
              }
            }
          }

          normalizedTasks.push({
            id: task.id,
            title: task.title,
            instructions: task.instructions,
            ownedPaths: normalizedOwned,
            workerProfile,
            ...(specSections !== undefined ? { specSections } : {}),
          });
        }

        // Enforce pairwise disjoint ownership between sibling tasks within a parallel wave
        if (wave.kind === "parallel" && normalizedTasks.length > 1) {
          for (let a = 0; a < normalizedTasks.length; a += 1) {
            for (let b = a + 1; b < normalizedTasks.length; b += 1) {
              const taskA = normalizedTasks[a];
              const taskB = normalizedTasks[b];
              for (const patA of taskA.ownedPaths) {
                for (const patB of taskB.ownedPaths) {
                  if (patternsMayOverlap(patA, patB)) {
                    errors.push({
                      path: `${wPath}.tasks[${b}].ownedPaths`,
                      message: `overlapping ownedPaths between sibling tasks '${taskA.id}' ('${patA}') and '${taskB.id}' ('${patB}')`,
                    });
                  }
                }
              }
            }
          }
        }
      }

      normalizedWaves.push({
        index: wave.index,
        name: wave.name,
        kind: wave.kind,
        tasks: normalizedTasks,
      });
    }
  }

  if (errors.length > 0) {
    return schemaFailure(errors);
  }

  return {
    ok: true,
    value: {
      mode: obj.mode,
      rationale: obj.rationale,
      waves: normalizedWaves,
    },
  };
}
