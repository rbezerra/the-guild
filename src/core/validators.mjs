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
  gauntlet: 3,
  paladin: 2,
  maxArtificerAttempts: 5,
});

export const DEFAULT_TIMEOUTS_SEC = Object.freeze({
  sage: 300,
  goldfish: 240,
  artificer: 600,
  paladin: 240,
  gauntlet: 300,
  bard: 240,
});

const ALLOWED_LENS_SET = new Set(ALLOWED_LENSES);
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

  const contextFiles =
    obj.contextFiles === undefined
      ? []
      : validateStringArray(obj.contextFiles, "$.contextFiles", errors) ?? [];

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
      contextFiles,
      protectedPaths,
      testFilePatterns,
      retryLimits,
      timeoutsSec,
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

function stripOuterMarkdownFence(normalized) {
  const trimmed = normalized.trim();
  const lines = trimmed.split("\n");
  if (lines.length < 2) {
    return normalized;
  }
  const openMatch = lines[0].match(/^(`{3,})(?:markdown|md)[ \t]*$/i);
  if (!openMatch) {
    return normalized;
  }
  const fenceLen = openMatch[1].length;
  const closeRegex = new RegExp(`^\`{${fenceLen},}[ \\t]*$`);
  if (!closeRegex.test(lines[lines.length - 1])) {
    return normalized;
  }

  // Ensure the outer fence wraps the entire document (not closed early before another block).
  let inInnerFence = false;
  let innerChar = "";
  let innerLen = 0;

  for (let i = 1; i < lines.length - 1; i += 1) {
    const line = lines[i];
    if (!inInnerFence) {
      const innerOpen = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (innerOpen) {
        const marker = innerOpen[1];
        const info = innerOpen[2].trim();
        if (info.length > 0 || marker[0] !== "`" || marker.length < fenceLen) {
          inInnerFence = true;
          innerChar = marker[0];
          innerLen = marker.length;
          continue;
        }
        // Bare backtick fence >= outer fenceLen closes the outer fence early.
        return normalized;
      }
    } else {
      const innerCloseMatch = line.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        innerCloseMatch &&
        innerCloseMatch[1][0] === innerChar &&
        innerCloseMatch[1].length >= innerLen
      ) {
        inInnerFence = false;
      }
    }
  }

  if (inInnerFence) {
    return normalized;
  }

  return lines.slice(1, -1).join("\n");
}

/**
 * Validate a Markdown artifact returned by an agent role.
 */
export function validateMarkdownArtifact(text) {
  if (typeof text !== "string") {
    return { ok: false, errors: ["Markdown artifact must be a string."] };
  }

  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const markdown = stripOuterMarkdownFence(normalized);
  const errors = [];

  const nonWhitespaceCount = markdown.replace(/\s+/g, "").length;
  if (nonWhitespaceCount < 40) {
    errors.push("Markdown artifact must contain at least 40 non-whitespace characters.");
  }

  if (!/^#\s+\S+/m.test(markdown)) {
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
      const openFence = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (openFence) {
        const marker = openFence[1];
        const info = openFence[2];
        // CommonMark: backtick fence info strings cannot contain backticks.
        if (!(marker[0] === "`" && info.includes("`"))) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          continue;
        }
      }
    } else {
      const closeFence = line.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeFence &&
        closeFence[1][0] === fenceChar &&
        closeFence[1].length >= fenceLen
      ) {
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
