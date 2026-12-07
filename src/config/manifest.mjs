import fs from "node:fs";
import path from "node:path";
import {
  ALLOWED_LENSES,
  DEFAULT_LENSES,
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
 * Load and validate `guild.local.json` and the target repo manifest, merging effective settings
 * with precedence: non-undefined CLI > non-null guild.local.json > non-undefined manifest > defaults.
 */
export function resolveConfig({ guildRoot, repoArg, configArg, cliOverrides = {} }) {
  if (!guildRoot) {
    throw new Error("resolveConfig requires guildRoot.");
  }

  const localConfigPath = path.join(guildRoot, "guild.local.json");
  const hasLocalFile = fs.existsSync(localConfigPath);
  const rawLocal = hasLocalFile ? readJsonFile(localConfigPath, "guild.local.json") : {};
  const localResult = validateLocalConfig(rawLocal, { fromFile: hasLocalFile });
  if (!localResult.ok) {
    const err = new Error(`Invalid guild.local.json: ${formatSchemaErrors(localResult.errors)}`);
    err.code = localResult.code;
    err.errors = localResult.errors;
    throw err;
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
    const err = new Error(`Invalid repository manifest (${manifestPath}): ${formatSchemaErrors(manifestResult.errors)}`);
    err.code = manifestResult.code;
    err.errors = manifestResult.errors;
    throw err;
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

  const adapter = resolveSetting(cliOverrides.adapter, localConfig.defaultAdapter, undefined, "agy");
  const model = resolveSetting(cliOverrides.model, localConfig.model, undefined, null);
  const effort = resolveSetting(cliOverrides.effort, localConfig.effort, undefined, null);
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

  const effective = {
    ...manifest,
    repoSlug,
    repoPath,
    adapter,
    model,
    effort,
    paladinEnabled,
    illusionistEnabled,
    issueComments,
    defaultLenses: [...lenses],
    lenses: [...lenses],
    branchOverride: cliOverrides.branch !== undefined ? cliOverrides.branch : null,
    secretEnvVars: [...secretEnvVars],
    adapters: structuredClone(localConfig.adapters),
    gitGlobalArgs: [...gitGlobalArgs],
  };

  return {
    repoSlug,
    repoPath,
    manifest,
    localConfig,
    effective,
  };
}
