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
