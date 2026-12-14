/**
 * Schema validators, built-in defaults, and Markdown validation/checkpoint helpers
 * for The Guild control plane.
 */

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

export const DEFAULT_RETRY_LIMITS = Object.freeze({
  spec: 5,
  illusionist: 3,
  gauntlet: 3,
  paladin: 2,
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
});

export const ALLOWED_ROLE_OVERRIDE_KEYS = Object.freeze([
  "sage",
  "goldfish",
  "illusionist",
  "artificer",
  "artificerPlanner",
  "artificerWorker",
  "paladin",
  "bard",
]);

export const ALLOWED_HANDOFF_HOOK_MODES = Object.freeze([
  "prepend_after_marker",
  "append",
]);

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
const HANDOFF_HOOK_KEYS = new Set(["name", "path", "mode", "marker", "template", "createIfMissing"]);
const MANIFEST_ARTIFICER_PARALLEL_KEYS = new Set(Object.keys(DEFAULT_ARTIFICER_PARALLEL));
const LOCAL_ARTIFICER_PARALLEL_KEYS = new Set(["enabled", "maxWorkers"]);
const ROLE_OVERRIDE_ENTRY_KEYS = new Set(["model", "effort"]);
const WAVE_PLAN_TOP_KEYS = new Set(["mode", "rationale", "waves"]);
const WAVE_PLAN_MODES = new Set(["single", "waves"]);
const WAVE_OBJECT_KEYS = new Set(["index", "name", "kind", "tasks"]);
const WAVE_KINDS = new Set(["foundation", "parallel", "integration"]);
const WAVE_TASK_KEYS = new Set(["id", "title", "instructions", "ownedPaths", "workerProfile"]);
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

  const artificerParallel = { ...DEFAULT_ARTIFICER_PARALLEL };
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
      handoffHooks,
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
          continue;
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
        repos[repoKey] = normalizedRepo;
      }
    }
  }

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
const TOML_TABLE_HEADER_RE = /^(?:\[\[[^\[\]\n]+\]\]|\[[^\[\]\n]+\])[ \t]*(?:#.*)?$/;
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

          normalizedTasks.push({
            id: task.id,
            title: task.title,
            instructions: task.instructions,
            ownedPaths: normalizedOwned,
            workerProfile,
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
