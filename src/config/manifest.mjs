import fs from "node:fs";
import path from "node:path";
import {
  ALLOWED_LENSES,
  DEFAULT_ARTIFICER_PARALLEL,
  DEFAULT_ARTIFICER_SANDBOX,
  DEFAULT_GOLDFISH_CONCURRENCY,
  DEFAULT_LENSES,
  DEFAULT_WORKTREE_CONFIG,
  MAX_GOLDFISH_CONCURRENCY,
  hasPosixPathOverlap,
  isValidGoldfishConcurrency,
  validateLocalConfig,
  validateManifest,
} from "../core/validators.mjs";

const ALLOWED_LENS_SET = new Set(ALLOWED_LENSES);

/**
 * Canonicalize a filesystem path using forward slashes, lowercasing only on win32.
 */
export function canonicalizePath(p) {
  const resolved = path.resolve(p).replace(/\\/g, "/");
  const trimmed = resolved.length > 3 ? resolved.replace(/\/+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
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
 * Convert an issue title into a bounded ASCII branch-safe slug.
 */
export function slugifyTitle(title, maxLen = 40) {
  if (typeof title !== "string" || maxLen <= 0) {
    return "task";
  }
  const slug = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/^-+|-+$/g, "");
  return slug || "task";
}

/**
 * Render a branch name from a manifest template and issue snapshot, or honor a CLI override.
 */
export function resolveBranchName(template, issueSnapshot, branchOverride) {
  if (typeof branchOverride === "string" && branchOverride.trim().length > 0) {
    return branchOverride.trim();
  }
  const issueNumber = issueSnapshot?.number ?? "";
  const slug = slugifyTitle(issueSnapshot?.title ?? "");
  return String(template)
    .replace(/\{issue_number\}/g, String(issueNumber))
    .replace(/\{slug\}/g, slug);
}

function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`Unable to read ${label} at ${filePath}: ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} at ${filePath}: ${err.message}`);
  }
}

function formatSchemaErrors(errors) {
  return errors.map((e) => `${e.path}: ${e.message}`).join("; ");
}

function resolveSetting(cliVal, localVal, manifestVal, defaultVal) {
  if (cliVal !== undefined) {
    return cliVal;
  }
  if (localVal !== undefined && localVal !== null) {
    return localVal;
  }
  if (manifestVal !== undefined) {
    return manifestVal;
  }
  return defaultVal;
}

function looksLikePath(arg) {
  return (
    arg === "." ||
    arg === ".." ||
    arg.includes("/") ||
    arg.includes("\\") ||
    path.isAbsolute(arg)
  );
}

function parseLensesOverride(rawLenses) {
  const list = Array.isArray(rawLenses)
    ? rawLenses
    : typeof rawLenses === "string"
      ? rawLenses
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : null;

  if (!list || list.length === 0) {
    throw new Error("Invalid --lenses override: must specify at least one lens.");
  }
  for (const lens of list) {
    if (!ALLOWED_LENS_SET.has(lens)) {
      throw new Error(`Invalid lens '${lens}'. Allowed lenses: ${ALLOWED_LENSES.join(", ")}`);
    }
  }
  return [...list];
}

function resolveRepoEntryPath(guildRoot, entry) {
  if (!entry?.repoPath) {
    return null;
  }
  return path.resolve(guildRoot, entry.repoPath);
}

function resolveFromRepoArg(guildRoot, repoArg, localConfig) {
  if (Object.hasOwn(localConfig.repos, repoArg)) {
    return {
      repoSlug: repoArg,
      repoPath: resolveRepoEntryPath(guildRoot, localConfig.repos[repoArg]),
    };
  }

  const resolvedCandidate = path.resolve(repoArg);
  const candidateExists = fs.existsSync(resolvedCandidate);
  if (looksLikePath(repoArg) || candidateExists) {
    const canonCandidate = canonicalizePath(resolvedCandidate);
    for (const [slug, entry] of Object.entries(localConfig.repos)) {
      const entryPath = resolveRepoEntryPath(guildRoot, entry);
      if (entryPath && canonicalizePath(entryPath) === canonCandidate) {
        return {
          repoSlug: slug,
          repoPath: resolvedCandidate,
        };
      }
    }
    return {
      repoSlug: path.basename(resolvedCandidate),
      repoPath: resolvedCandidate,
    };
  }

  return {
    repoSlug: repoArg,
    repoPath: resolveRepoEntryPath(guildRoot, localConfig.repos[repoArg]),
  };
}

/**
 * @param {string} message
 * @param {string} code
 * @param {Record<string, any>} [extra]
 * @returns {import("../core/types.mjs").GuildError}
 */
function createManifestError(message, code, extra = {}) {
  const err = /** @type {import("../core/types.mjs").GuildError} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

const SANDBOX_IMAGE_CLI_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;

/**
 * Throws `SANDBOX_IMAGE_REQUIRED` when containerized Artificer sandboxing is enabled
 * without a configured non-empty Docker image reference.
 * @param {Record<string, any> | null | undefined} artificerSandbox
 */
export function assertSandboxImageConfigured(artificerSandbox) {
  if (
    artificerSandbox?.enabled === true &&
    (typeof artificerSandbox.image !== "string" || artificerSandbox.image.trim().length === 0)
  ) {
    throw createManifestError(
      "Artificer container sandboxing is enabled, but artificerSandbox.image is not configured. Set artificerSandbox.image in repos/<slug>.json or guild.local.json, or pass --sandbox-image <image>.",
      "SANDBOX_IMAGE_REQUIRED"
    );
  }
}

/**
 * Load and validate `guild.local.json` and the target repo manifest, merging effective settings
 * with precedence: non-undefined CLI > non-null guild.local.json > non-undefined manifest > defaults.
 */
export function resolveConfig({
  guildRoot,
  repoArg,
  configArg,
  cliOverrides = {},
  requireSandboxImage = false,
}) {
  if (!guildRoot) {
    throw new Error("resolveConfig requires guildRoot.");
  }

  const localConfigPath = path.join(guildRoot, "guild.local.json");
  const hasLocalFile = fs.existsSync(localConfigPath);
  const rawLocal = hasLocalFile ? readJsonFile(localConfigPath, "guild.local.json") : {};
  const localResult = validateLocalConfig(rawLocal, { fromFile: hasLocalFile });
  if (!localResult.ok) {
    throw createManifestError(
      `Invalid guild.local.json: ${formatSchemaErrors(localResult.errors)}`,
      localResult.code,
      { errors: localResult.errors }
    );
  }
  const localConfig = localResult.value;

  let repoSlug;
  let repoPath = null;
  let manifestPath;

  if (configArg) {
    manifestPath = path.resolve(configArg);
  } else if (repoArg) {
    const resolved = resolveFromRepoArg(guildRoot, repoArg, localConfig);
    repoSlug = resolved.repoSlug;
    repoPath = resolved.repoPath;
    manifestPath = path.join(guildRoot, "repos", `${repoSlug}.json`);
  } else {
    throw new Error("Missing repository selector: provide --repo or --config.");
  }

  const rawManifest = readJsonFile(manifestPath, "repository manifest");
  const manifestResult = validateManifest(rawManifest);
  if (!manifestResult.ok) {
    throw createManifestError(
      `Invalid repository manifest (${manifestPath}): ${formatSchemaErrors(manifestResult.errors)}`,
      manifestResult.code,
      { errors: manifestResult.errors }
    );
  }
  const manifest = manifestResult.value;

  if (configArg) {
    repoSlug = manifest.name;
    if (repoArg) {
      const fromArg = resolveFromRepoArg(guildRoot, repoArg, localConfig);
      repoPath = fromArg.repoPath ?? resolveRepoEntryPath(guildRoot, localConfig.repos[repoSlug]);
    } else {
      repoPath = resolveRepoEntryPath(guildRoot, localConfig.repos[repoSlug]);
    }
  }

  const cliPaladin =
    cliOverrides.paladinEnabled !== undefined
      ? cliOverrides.paladinEnabled
      : cliOverrides.withPaladin;

  const cliIllusionist =
    cliOverrides.illusionistEnabled !== undefined
      ? cliOverrides.illusionistEnabled
      : cliOverrides.withIllusionist;

  const cliLensesRaw =
    cliOverrides.lenses !== undefined
      ? cliOverrides.lenses
      : cliOverrides.defaultLenses;
  const cliLenses = cliLensesRaw !== undefined ? parseLensesOverride(cliLensesRaw) : undefined;

  let cliGoldfishConcurrency;
  if (cliOverrides.goldfishConcurrency !== undefined) {
    const rawConcurrency = cliOverrides.goldfishConcurrency;
    const isEmptyOrBool =
      typeof rawConcurrency === "boolean" ||
      (typeof rawConcurrency === "string" && rawConcurrency.trim().length === 0);
    const parsedConcurrency = isEmptyOrBool ? Number.NaN : Number(rawConcurrency);
    if (!isValidGoldfishConcurrency(parsedConcurrency)) {
      throw new Error(
        `Invalid --goldfish-concurrency override "${String(rawConcurrency)}": must be an integer between 1 and ${MAX_GOLDFISH_CONCURRENCY}.`
      );
    }
    cliGoldfishConcurrency = parsedConcurrency;
  }

  let cliMaxWorkers;
  if (cliOverrides.maxWorkers !== undefined) {
    const parsedMax = Number(cliOverrides.maxWorkers);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 8) {
      throw new Error(
        `Invalid --max-workers override "${String(cliOverrides.maxWorkers)}": must be an integer between 1 and 8.`
      );
    }
    cliMaxWorkers = parsedMax;
  }

  const cliParallelEnabled =
    cliOverrides.parallel !== undefined ? Boolean(cliOverrides.parallel) : undefined;
  const cliWorkerModel =
    cliOverrides.workerModel !== undefined ? cliOverrides.workerModel : undefined;
  const cliWorkerEffort =
    cliOverrides.workerEffort !== undefined ? cliOverrides.workerEffort : undefined;

  const adapter = resolveSetting(cliOverrides.adapter, localConfig.defaultAdapter, undefined, "agy");
  const isForeignLocalAdapter =
    typeof cliOverrides.adapter === "string" &&
    cliOverrides.adapter.length > 0 &&
    cliOverrides.adapter !== localConfig.defaultAdapter;
  const model =
    cliOverrides.model !== undefined
      ? cliOverrides.model
      : isForeignLocalAdapter
        ? null
        : (localConfig.model ?? null);
  const effort = resolveSetting(cliOverrides.effort, localConfig.effort, undefined, null);
  const cliModel = cliOverrides.model !== undefined ? cliOverrides.model : null;
  const cliEffort = cliOverrides.effort !== undefined ? cliOverrides.effort : null;
  const paladinEnabled = Boolean(
    resolveSetting(cliPaladin, localConfig.paladinEnabled, manifest.paladinEnabled, false)
  );
  const illusionistEnabled = Boolean(
    resolveSetting(cliIllusionist, undefined, manifest.illusionistEnabled, false)
  );
  const issueComments = Boolean(
    resolveSetting(cliOverrides.issueComments, undefined, manifest.issueComments, true)
  );
  const lenses = resolveSetting(cliLenses, undefined, manifest.defaultLenses, [...DEFAULT_LENSES]);
  const goldfishConcurrency = resolveSetting(
    cliGoldfishConcurrency,
    localConfig.goldfishConcurrency,
    manifest.goldfishConcurrency,
    DEFAULT_GOLDFISH_CONCURRENCY
  );
  const gitGlobalArgs = resolveSetting(
    cliOverrides.gitGlobalArgs,
    localConfig.repos[repoSlug]?.gitGlobalArgs,
    undefined,
    []
  );
  const secretEnvVars = resolveSetting(
    cliOverrides.secretEnvVars,
    localConfig.secretEnvVars,
    undefined,
    []
  );

  const localParallel = localConfig.artificerParallel ?? {};
  const manifestParallel = manifest.artificerParallel ?? DEFAULT_ARTIFICER_PARALLEL;
  const resolvedMaxWorkers = resolveSetting(
    cliMaxWorkers,
    localParallel.maxWorkers,
    manifestParallel.maxWorkers,
    DEFAULT_ARTIFICER_PARALLEL.maxWorkers
  );
  const resolvedParallelEnabled = Boolean(
    resolveSetting(
      cliParallelEnabled,
      localParallel.enabled,
      manifestParallel.enabled,
      DEFAULT_ARTIFICER_PARALLEL.enabled
    )
  );
  const artificerParallel = {
    enabled: resolvedParallelEnabled && resolvedMaxWorkers > 1,
    maxWorkers: resolvedMaxWorkers,
    maxPlanRetries: resolveSetting(
      undefined,
      undefined,
      manifestParallel.maxPlanRetries,
      DEFAULT_ARTIFICER_PARALLEL.maxPlanRetries
    ),
    plannerTimeoutSec: resolveSetting(
      undefined,
      undefined,
      manifestParallel.plannerTimeoutSec,
      DEFAULT_ARTIFICER_PARALLEL.plannerTimeoutSec
    ),
    workerTimeoutSec: resolveSetting(
      undefined,
      undefined,
      manifestParallel.workerTimeoutSec,
      DEFAULT_ARTIFICER_PARALLEL.workerTimeoutSec
    ),
    fallbackToSingle: Boolean(
      resolveSetting(
        undefined,
        undefined,
        manifestParallel.fallbackToSingle,
        DEFAULT_ARTIFICER_PARALLEL.fallbackToSingle
      )
    ),
    minFilesForWaves: resolveSetting(
      undefined,
      localParallel.minFilesForWaves,
      manifestParallel.minFilesForWaves,
      DEFAULT_ARTIFICER_PARALLEL.minFilesForWaves
    ),
    workerModel: cliWorkerModel !== undefined ? cliWorkerModel : null,
    workerEffort: cliWorkerEffort !== undefined ? cliWorkerEffort : null,
  };
  const roleOverrides = structuredClone(localConfig.roleOverrides ?? {});

  const manifestWorktree = manifest.worktree ?? DEFAULT_WORKTREE_CONFIG;
  const localGlobalWorktree = localConfig.worktree ?? {};
  const localRepoWorktree = localConfig.repos[repoSlug]?.worktree ?? {};
  const cliWorktreeEnabled =
    cliOverrides.worktree !== undefined ? Boolean(cliOverrides.worktree) : undefined;

  const pickFirstDefined = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null) {
        return v;
      }
    }
    return undefined;
  };

  const rawWorktreeRootDir = pickFirstDefined(
    localRepoWorktree.rootDir,
    localGlobalWorktree.rootDir,
    path.join(guildRoot, ".runtime", "quest-wt")
  );
  const resolvedWorktreeRootDir = path.resolve(guildRoot, rawWorktreeRootDir);
  if (repoPath) {
    const canonRepo = canonicalizeForContainment(repoPath);
    const canonRoot = canonicalizeForContainment(resolvedWorktreeRootDir);
    if (canonRoot === canonRepo || canonRoot.startsWith(`${canonRepo}/`)) {
      throw createManifestError(
        `Invalid worktree.rootDir "${resolvedWorktreeRootDir}": must not equal or reside inside target repository "${repoPath}".`,
        "INVALID_WORKTREE_ROOT"
      );
    }
  }

  const worktree = {
    enabled: Boolean(
      pickFirstDefined(
        cliWorktreeEnabled,
        localRepoWorktree.enabled,
        localGlobalWorktree.enabled,
        manifestWorktree.enabled,
        DEFAULT_WORKTREE_CONFIG.enabled
      )
    ),
    rootDir: resolvedWorktreeRootDir,
    cleanupOn: pickFirstDefined(
      localRepoWorktree.cleanupOn,
      localGlobalWorktree.cleanupOn,
      manifestWorktree.cleanupOn,
      DEFAULT_WORKTREE_CONFIG.cleanupOn
    ),
    maxSlots: pickFirstDefined(
      localRepoWorktree.maxSlots,
      localGlobalWorktree.maxSlots,
      manifestWorktree.maxSlots,
      DEFAULT_WORKTREE_CONFIG.maxSlots
    ),
    dockerCompose: structuredClone(
      manifestWorktree.dockerCompose ?? DEFAULT_WORKTREE_CONFIG.dockerCompose
    ),
  };

  const manifestSandbox = manifest.artificerSandbox ?? DEFAULT_ARTIFICER_SANDBOX;
  const localGlobalSandbox = localConfig.artificerSandbox ?? {};
  const localRepoSandbox = localConfig.repos[repoSlug]?.artificerSandbox ?? {};

  const cliSandboxEnabled =
    cliOverrides.sandbox !== undefined ? Boolean(cliOverrides.sandbox) : undefined;
  let cliSandboxImage;
  if (cliOverrides.sandboxImage !== undefined && cliOverrides.sandboxImage !== null) {
    if (typeof cliOverrides.sandboxImage !== "string") {
      throw createManifestError(
        `Invalid --sandbox-image override: expected a non-empty Docker image string.`,
        "SCHEMA_VIOLATION",
        { errors: [{ path: "$.artificerSandbox.image", message: "must be a non-empty Docker image string" }] }
      );
    }
    const trimmedImg = cliOverrides.sandboxImage.trim();
    if (
      trimmedImg.length === 0 ||
      trimmedImg.includes("\0") ||
      /\s/.test(trimmedImg) ||
      trimmedImg.startsWith("-") ||
      !SANDBOX_IMAGE_CLI_RE.test(trimmedImg)
    ) {
      throw createManifestError(
        `Invalid --sandbox-image "${cliOverrides.sandboxImage}": must be a valid Docker image reference without whitespace, NUL, or leading '-'.`,
        "SCHEMA_VIOLATION",
        {
          errors: [
            {
              path: "$.artificerSandbox.image",
              message: "must be a non-empty Docker image reference without whitespace, NUL, or leading '-'",
            },
          ],
        }
      );
    }
    cliSandboxImage = trimmedImg;
  }

  const pickFirstNotUndefined = (...vals) => {
    for (const v of vals) {
      if (v !== undefined) {
        return v;
      }
    }
    return undefined;
  };

  const sandboxEnv = {
    ...(manifestSandbox.env ?? {}),
    ...(localGlobalSandbox.env ?? {}),
    ...(localRepoSandbox.env ?? {}),
  };
  const sandboxPassthroughEnv = [
    ...new Set([
      ...(Array.isArray(localGlobalSandbox.passthroughEnv) ? localGlobalSandbox.passthroughEnv : []),
      ...(Array.isArray(localRepoSandbox.passthroughEnv) ? localRepoSandbox.passthroughEnv : []),
    ]),
  ];
  const rawSandboxMounts =
    localRepoSandbox.mounts !== undefined
      ? localRepoSandbox.mounts
      : localGlobalSandbox.mounts !== undefined
        ? localGlobalSandbox.mounts
        : [];
  const sandboxMounts = rawSandboxMounts.map((m) => ({
    source: path.resolve(guildRoot, m.source),
    target: m.target,
    readonly: m.readonly !== false,
  }));

  const artificerSandbox = {
    enabled: Boolean(
      pickFirstDefined(
        cliSandboxEnabled,
        localRepoSandbox.enabled,
        localGlobalSandbox.enabled,
        manifestSandbox.enabled,
        DEFAULT_ARTIFICER_SANDBOX.enabled
      )
    ),
    image:
      pickFirstDefined(
        cliSandboxImage,
        localRepoSandbox.image,
        localGlobalSandbox.image,
        manifestSandbox.image,
        DEFAULT_ARTIFICER_SANDBOX.image
      ) ?? null,
    containerRepoPath: pickFirstNotUndefined(
      localRepoSandbox.containerRepoPath,
      localGlobalSandbox.containerRepoPath,
      manifestSandbox.containerRepoPath,
      DEFAULT_ARTIFICER_SANDBOX.containerRepoPath
    ),
    containerPromptDir: pickFirstNotUndefined(
      localRepoSandbox.containerPromptDir,
      localGlobalSandbox.containerPromptDir,
      manifestSandbox.containerPromptDir,
      DEFAULT_ARTIFICER_SANDBOX.containerPromptDir
    ),
    network: pickFirstNotUndefined(
      localRepoSandbox.network,
      localGlobalSandbox.network,
      manifestSandbox.network,
      DEFAULT_ARTIFICER_SANDBOX.network
    ),
    user: pickFirstNotUndefined(
      localRepoSandbox.user,
      localGlobalSandbox.user,
      manifestSandbox.user,
      DEFAULT_ARTIFICER_SANDBOX.user
    ),
    cpus: pickFirstNotUndefined(
      localRepoSandbox.cpus,
      localGlobalSandbox.cpus,
      manifestSandbox.cpus,
      DEFAULT_ARTIFICER_SANDBOX.cpus
    ),
    memory: pickFirstNotUndefined(
      localRepoSandbox.memory,
      localGlobalSandbox.memory,
      manifestSandbox.memory,
      DEFAULT_ARTIFICER_SANDBOX.memory
    ),
    pidsLimit: pickFirstNotUndefined(
      localRepoSandbox.pidsLimit,
      localGlobalSandbox.pidsLimit,
      manifestSandbox.pidsLimit,
      DEFAULT_ARTIFICER_SANDBOX.pidsLimit
    ),
    readOnlyRootfs: Boolean(
      pickFirstNotUndefined(
        localRepoSandbox.readOnlyRootfs,
        localGlobalSandbox.readOnlyRootfs,
        manifestSandbox.readOnlyRootfs,
        DEFAULT_ARTIFICER_SANDBOX.readOnlyRootfs
      )
    ),
    dropCapabilities: Boolean(
      pickFirstNotUndefined(
        localRepoSandbox.dropCapabilities,
        localGlobalSandbox.dropCapabilities,
        manifestSandbox.dropCapabilities,
        DEFAULT_ARTIFICER_SANDBOX.dropCapabilities
      )
    ),
    disableAdapterInnerSandbox: Boolean(
      pickFirstNotUndefined(
        localRepoSandbox.disableAdapterInnerSandbox,
        localGlobalSandbox.disableAdapterInnerSandbox,
        manifestSandbox.disableAdapterInnerSandbox,
        DEFAULT_ARTIFICER_SANDBOX.disableAdapterInnerSandbox
      )
    ),
    env: sandboxEnv,
    passthroughEnv: sandboxPassthroughEnv,
    mounts: sandboxMounts,
  };

  // Post-merge cross-field mount/path collision validation
  const sandboxCrossErrors = [];
  if (hasPosixPathOverlap(artificerSandbox.containerRepoPath, artificerSandbox.containerPromptDir)) {
    sandboxCrossErrors.push({
      path: "$.artificerSandbox.containerPromptDir",
      message: `merged containerPromptDir ('${artificerSandbox.containerPromptDir}') overlaps containerRepoPath ('${artificerSandbox.containerRepoPath}')`,
    });
  }
  const repoGitTarget = `${artificerSandbox.containerRepoPath}/.git`;
  for (let i = 0; i < artificerSandbox.mounts.length; i += 1) {
    const target = artificerSandbox.mounts[i].target;
    if (hasPosixPathOverlap(target, artificerSandbox.containerRepoPath)) {
      sandboxCrossErrors.push({
        path: `$.artificerSandbox.mounts[${i}].target`,
        message: `mount target '${target}' overlaps containerRepoPath ('${artificerSandbox.containerRepoPath}')`,
      });
    } else if (hasPosixPathOverlap(target, repoGitTarget)) {
      sandboxCrossErrors.push({
        path: `$.artificerSandbox.mounts[${i}].target`,
        message: `mount target '${target}' overlaps protected git mount ('${repoGitTarget}')`,
      });
    } else if (hasPosixPathOverlap(target, artificerSandbox.containerPromptDir)) {
      sandboxCrossErrors.push({
        path: `$.artificerSandbox.mounts[${i}].target`,
        message: `mount target '${target}' overlaps containerPromptDir ('${artificerSandbox.containerPromptDir}')`,
      });
    }
    for (let j = 0; j < i; j += 1) {
      if (hasPosixPathOverlap(target, artificerSandbox.mounts[j].target)) {
        sandboxCrossErrors.push({
          path: `$.artificerSandbox.mounts[${i}].target`,
          message: `mount target '${target}' overlaps mounts[${j}].target ('${artificerSandbox.mounts[j].target}')`,
        });
      }
    }
  }
  if (sandboxCrossErrors.length > 0) {
    throw createManifestError(
      `Invalid merged artificerSandbox configuration: ${formatSchemaErrors(sandboxCrossErrors)}`,
      "SCHEMA_VIOLATION",
      { errors: sandboxCrossErrors }
    );
  }

  if (requireSandboxImage === true) {
    assertSandboxImageConfigured(artificerSandbox);
  }

  const effective = {
    ...manifest,
    repoSlug,
    repoPath,
    adapter,
    model,
    effort,
    cliModel,
    cliEffort,
    paladinEnabled,
    illusionistEnabled,
    issueComments,
    defaultLenses: [...lenses],
    lenses: [...lenses],
    goldfishConcurrency,
    branchOverride: cliOverrides.branch !== undefined ? cliOverrides.branch : null,
    secretEnvVars: [...secretEnvVars],
    adapters: structuredClone(localConfig.adapters),
    gitGlobalArgs: [...gitGlobalArgs],
    artificerParallel,
    artificerSandbox,
    worktree,
    roleOverrides,
  };

  return {
    repoSlug,
    repoPath,
    manifest,
    localConfig,
    effective,
  };
}

function pickFirstNonEmpty(...candidates) {
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Resolve effective model and effort for a specific role and optional profile
 * (`"default"`, `"planner"`, `"leaf"`, or `"fix"`) while preserving CLI-vs-local provenance
 * so workstation-local `localConfig.model`/`effort` never shadows `roleOverrides`.
 */
export function resolveRoleModelEffort({
  role,
  profile = "default",
  state = null,
  localConfig = null,
  cliModel = undefined,
  cliEffort = undefined,
  workerModel = undefined,
  workerEffort = undefined,
  activeAdapter = undefined,
} = {}) {
  const defaultAdapter = localConfig?.defaultAdapter ?? "agy";
  const isForeignLocalAdapter =
    typeof activeAdapter === "string" &&
    activeAdapter.length > 0 &&
    activeAdapter !== defaultAdapter;
  const isForeignStateAdapter =
    typeof activeAdapter === "string" &&
    activeAdapter.length > 0 &&
    typeof state?.adapter === "string" &&
    state.adapter.length > 0 &&
    activeAdapter !== state.adapter;

  const hasStateCliModel =
    state !== null &&
    typeof state === "object" &&
    Object.prototype.hasOwnProperty.call(state, "cliModel") &&
    state.cliModel !== undefined;
  const explicitCliModel =
    cliModel !== undefined
      ? cliModel
      : isForeignStateAdapter
        ? null
        : hasStateCliModel
          ? state.cliModel
          : state?.model && state.model !== localConfig?.model
            ? state.model
            : null;

  const hasStateCliEffort =
    state !== null &&
    typeof state === "object" &&
    Object.prototype.hasOwnProperty.call(state, "cliEffort") &&
    state.cliEffort !== undefined;
  const explicitCliEffort =
    cliEffort !== undefined
      ? cliEffort
      : hasStateCliEffort
        ? state.cliEffort
        : state?.effort && state.effort !== localConfig?.effort
          ? state.effort
          : null;

  const resolvedWorkerModel =
    workerModel !== undefined
      ? workerModel
      : isForeignStateAdapter
        ? null
        : (state?.artificerParallel?.workerModel ?? null);
  const resolvedWorkerEffort =
    workerEffort !== undefined ? workerEffort : (state?.artificerParallel?.workerEffort ?? null);

  const overrides = localConfig?.roleOverrides ?? {};
  const roleOverrideModel = (key) => (isForeignLocalAdapter ? undefined : overrides[key]?.model);
  const effectiveLocalModel = isForeignLocalAdapter ? null : (localConfig?.model ?? null);
  const effectiveStateModel = isForeignStateAdapter ? null : (state?.model ?? null);
  const baseModel = effectiveLocalModel ?? effectiveStateModel ?? null;
  const baseEffort = localConfig?.effort ?? state?.effort ?? null;

  let resolvedModel;
  let resolvedEffort;

  if (role === "artificer" && profile === "leaf") {
    resolvedModel = pickFirstNonEmpty(
      resolvedWorkerModel,
      roleOverrideModel("artificerWorker"),
      explicitCliModel,
      roleOverrideModel("artificer"),
      baseModel
    );
    resolvedEffort = pickFirstNonEmpty(
      resolvedWorkerEffort,
      overrides.artificerWorker?.effort,
      explicitCliEffort,
      overrides.artificer?.effort,
      baseEffort
    );
  } else if (role === "artificer" && profile === "planner") {
    resolvedModel = pickFirstNonEmpty(
      roleOverrideModel("artificerPlanner"),
      explicitCliModel,
      roleOverrideModel("artificer"),
      baseModel
    );
    resolvedEffort = pickFirstNonEmpty(
      overrides.artificerPlanner?.effort,
      explicitCliEffort,
      overrides.artificer?.effort,
      baseEffort
    );
  } else if (role === "artificer" && profile === "fix") {
    resolvedModel = pickFirstNonEmpty(
      explicitCliModel,
      roleOverrideModel("artificerFix"),
      roleOverrideModel("artificer"),
      baseModel
    );
    resolvedEffort = pickFirstNonEmpty(
      explicitCliEffort,
      overrides.artificerFix?.effort,
      overrides.artificer?.effort,
      baseEffort
    );
  } else {
    resolvedModel = pickFirstNonEmpty(
      explicitCliModel,
      roleOverrideModel(role),
      baseModel
    );
    resolvedEffort = pickFirstNonEmpty(
      explicitCliEffort,
      overrides[role]?.effort,
      baseEffort
    );
  }

  return {
    model: resolvedModel ?? undefined,
    effort: resolvedEffort ?? undefined,
  };
}
