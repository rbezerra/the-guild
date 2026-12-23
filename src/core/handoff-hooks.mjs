/**
 * Deterministic, zero-dependency control-plane handoff-hooks engine for The Guild.
 *
 * Handles spec overview extraction, template context construction, single-pass
 * placeholder substitution with secret redaction, pure content transforms
 * (`prepend_after_marker`, `append`), separator-bounded symlink/path containment
 * verification, and transactional two-phase execution.
 */

import fs from "node:fs";
import path from "node:path";

import { redact } from "./redactor.mjs";
import { HANDOFF_PLACEHOLDER_RE, normalizeHandoffTargetPath } from "./validators.mjs";

const SUMMARY_MAX_CHARS = 1500;
const TRUNCATION_SUFFIX = "\n...[truncated]";

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [details]
 * @returns {import("./types.mjs").GuildError}
 */
function createHandoffError(code, message, details = {}) {
  const err = /** @type {import("./types.mjs").GuildError} */ (new Error(message));
  err.code = code;
  Object.assign(err, details);
  return err;
}

function tryLstatSync(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

function canonicalizeForContainment(filePath, platform = process.platform) {
  let posix = String(filePath).replace(/\\/g, "/");
  while (posix.length > 1 && posix.endsWith("/") && !/^[a-zA-Z]:\/$/.test(posix)) {
    posix = posix.slice(0, -1);
  }
  if (platform === "win32") {
    posix = posix.toLowerCase();
  }
  return posix;
}

function isInsideRoot(candidateReal, rootReal, platform = process.platform) {
  const canonCandidate = canonicalizeForContainment(candidateReal, platform);
  const canonRoot = canonicalizeForContainment(rootReal, platform);
  if (canonCandidate === canonRoot) {
    return true;
  }
  const prefix = canonRoot.endsWith("/") ? canonRoot : `${canonRoot}/`;
  return canonCandidate.startsWith(prefix);
}

function bufferKey(relPath, platform = process.platform) {
  return platform === "win32" ? relPath.toLowerCase() : relPath;
}

function formatPathList(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return "- _None_";
  }
  return files.map((file) => `- \`${String(file)}\``).join("\n");
}

function truncateSummary(text) {
  return text.length > SUMMARY_MAX_CHARS
    ? `${text.slice(0, SUMMARY_MAX_CHARS)}${TRUNCATION_SUFFIX}`
    : text;
}

function readRegularFileUtf8(filePath) {
  const lstat = tryLstatSync(filePath);
  if (!lstat) {
    return null;
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function validateAndNormalizeRuntimePath(rawPath, hookName) {
  try {
    return normalizeHandoffTargetPath(rawPath);
  } catch (err) {
    throw createHandoffError(
      "HANDOFF_PATH_ESCAPE",
      `Handoff hook "${hookName || String(rawPath ?? "")}" has unsafe target path "${rawPath}": ${err.message}`,
      { hookName, targetPath: String(rawPath ?? "") }
    );
  }
}

function assertContainedParents(repoRootReal, segments, hookName, targetPath) {
  let current = repoRootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = path.join(current, segments[i]);
    const lstat = tryLstatSync(current);
    if (!lstat) {
      break;
    }

    if (lstat.isSymbolicLink()) {
      let realPrefix;
      let followedStat;
      try {
        realPrefix = fs.realpathSync(current);
        followedStat = fs.statSync(current);
      } catch {
        throw createHandoffError(
          "HANDOFF_PATH_ESCAPE",
          `Handoff hook "${hookName}" parent "${targetPath}" traverses a broken or unreadable symlink`,
          { hookName, targetPath }
        );
      }
      if (!followedStat.isDirectory() || !isInsideRoot(realPrefix, repoRootReal)) {
        throw createHandoffError(
          "HANDOFF_PATH_ESCAPE",
          `Handoff hook "${hookName}" parent directory for "${targetPath}" escapes repository root`,
          { hookName, targetPath }
        );
      }
      continue;
    }

    if (!lstat.isDirectory()) {
      throw createHandoffError(
        "HANDOFF_PATH_ESCAPE",
        `Handoff hook "${hookName}" parent component for "${targetPath}" is not a directory`,
        { hookName, targetPath }
      );
    }

    let realPrefix;
    try {
      realPrefix = fs.realpathSync(current);
    } catch {
      throw createHandoffError(
        "HANDOFF_PATH_ESCAPE",
        `Handoff hook "${hookName}" parent directory for "${targetPath}" cannot be resolved`,
        { hookName, targetPath }
      );
    }
    if (!isInsideRoot(realPrefix, repoRootReal)) {
      throw createHandoffError(
        "HANDOFF_PATH_ESCAPE",
        `Handoff hook "${hookName}" parent directory for "${targetPath}" escapes repository root`,
        { hookName, targetPath }
      );
    }
  }
}

function assertContainedTargetPath(repoRootReal, relPath, hookName) {
  const segments = relPath.split("/");
  assertContainedParents(repoRootReal, segments, hookName, relPath);

  const absPath = path.join(repoRootReal, ...segments);
  if (!isInsideRoot(absPath, repoRootReal)) {
    throw createHandoffError(
      "HANDOFF_PATH_ESCAPE",
      `Handoff hook "${hookName}" target path "${relPath}" escapes repository root`,
      { hookName, targetPath: relPath }
    );
  }

  const targetLstat = tryLstatSync(absPath);
  if (targetLstat !== null) {
    if (targetLstat.isSymbolicLink()) {
      throw createHandoffError(
        "HANDOFF_PATH_ESCAPE",
        `Handoff hook "${hookName}" target "${relPath}" must not be a symbolic link`,
        { hookName, targetPath: relPath }
      );
    }
    if (!targetLstat.isFile()) {
      throw createHandoffError(
        "HANDOFF_TARGET_NOT_FILE",
        `Handoff hook "${hookName}" target "${relPath}" is not a regular file`,
        { hookName, targetPath: relPath }
      );
    }

    let targetReal;
    try {
      targetReal = fs.realpathSync(absPath);
    } catch {
      throw createHandoffError(
        "HANDOFF_PATH_ESCAPE",
        `Handoff hook "${hookName}" target "${relPath}" cannot be resolved inside repository root`,
        { hookName, targetPath: relPath }
      );
    }
    if (!isInsideRoot(targetReal, repoRootReal)) {
      throw createHandoffError(
        "HANDOFF_PATH_ESCAPE",
        `Handoff hook "${hookName}" target "${relPath}" resolves outside repository root`,
        { hookName, targetPath: relPath }
      );
    }
  }

  return { absPath, targetLstat };
}

/**
 * Extract a concise overview from approved spec Markdown:
 * LF-normalize, drop blank/whitespace-only lines, slice first 20 lines,
 * and cap at 1500 chars with `\n...[truncated]`.
 */
export function extractSpecOverview(specContent) {
  const lines = String(specContent || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  const excerpt = lines.slice(0, 20).join("\n");
  return truncateSummary(excerpt);
}

/**
 * Deterministically build the frozen 13-key template variable context for handoff hooks.
 */
export function buildHandoffTemplateContext({
  questDir,
  state,
  gauntletReport,
  changedFiles,
  modifiedTests,
  now = new Date(),
} = {}) {
  const issueNumber = String(state?.issueSnapshot?.number ?? "");
  const issueTitle = String(state?.issueSnapshot?.title ?? "");
  const issueUrl = String(state?.issueSnapshot?.url ?? "");
  const prTitle = `[Issue #${issueNumber}] ${issueTitle}`;

  let prSummary = "";
  const attempt = state?.retryCounts?.artificerAttempts ?? 0;
  if (questDir && Number.isInteger(attempt) && attempt > 0) {
    const attemptPath = path.join(questDir, "artifacts", `artificer-attempt-${attempt}.md`);
    const rawAttempt = readRegularFileUtf8(attemptPath);
    if (rawAttempt !== null) {
      const trimmedAttempt = rawAttempt.replace(/\r\n/g, "\n").trim();
      if (trimmedAttempt.length > 0) {
        prSummary = truncateSummary(trimmedAttempt);
      }
    }
  }

  if (!prSummary && questDir) {
    const specContent = readRegularFileUtf8(path.join(questDir, "spec.md"));
    if (specContent !== null) {
      const overview = extractSpecOverview(specContent);
      if (overview.length > 0) {
        prSummary = overview;
      }
    }
  }

  if (!prSummary) {
    prSummary = issueTitle;
  }

  const gauntletVerdict = String(gauntletReport?.verdict || "UNKNOWN");
  let gauntletResults;
  if (
    gauntletReport &&
    Array.isArray(gauntletReport.commands) &&
    gauntletReport.commands.length > 0
  ) {
    gauntletResults = gauntletReport.commands
      .map((cmd) => {
        const statusLabel = cmd.passed ? "PASS" : "FAIL";
        const reqLabel = cmd.required ? "required" : "optional";
        return `- \`${cmd.name}\` (${reqLabel}): **${statusLabel}** (exit ${cmd.exitCode}, ${cmd.durationMs}ms)`;
      })
      .join("\n");
  } else {
    gauntletResults = `- **Verdict:** ${gauntletReport?.verdict || "PASS"}`;
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const timestamp = nowDate.toISOString();
  const date = timestamp.slice(0, 10);

  return Object.freeze({
    quest_id: String(state?.questId ?? ""),
    issue_number: issueNumber,
    issue_title: issueTitle,
    issue_url: issueUrl,
    branch_name: String(state?.branchName ?? ""),
    pr_title: prTitle,
    pr_summary: prSummary,
    gauntlet_verdict: gauntletVerdict,
    gauntlet_results: gauntletResults,
    changed_files: formatPathList(changedFiles),
    modified_tests: formatPathList(modifiedTests),
    date,
    timestamp,
  });
}

/**
 * Render a handoff template with single-pass placeholder substitution followed
 * by secret redaction.
 */
export function renderHandoffTemplate(template, vars = {}, secretValues = []) {
  const safeVars = vars && typeof vars === "object" ? vars : {};
  const placeholderRe = new RegExp(HANDOFF_PLACEHOLDER_RE.source, HANDOFF_PLACEHOLDER_RE.flags);
  const rendered = String(template ?? "").replace(placeholderRe, (match, key) =>
    Object.hasOwn(safeVars, key) ? String(safeVars[key] ?? "") : match
  );
  return redact(rendered, secretValues);
}

/**
 * Pure string transform for `prepend_after_marker` and `append` handoff modes.
 * Preserves existing CRLF vs LF line endings (defaulting to LF for empty content).
 */
export function applyHandoffTransform({
  existingContent,
  mode,
  marker,
  renderedBlock,
  hookName,
  targetPath,
} = {}) {
  const existing = String(existingContent ?? "");
  const eol = existing.length === 0 ? "\n" : /\r\n/.test(existing) ? "\r\n" : "\n";
  const existingNorm = existing.replace(/\r\n/g, "\n");
  const blockRaw = String(renderedBlock ?? "").replace(/\r\n/g, "\n");
  const block =
    blockRaw.length > 0 && !blockRaw.endsWith("\n") ? `${blockRaw}\n` : blockRaw;

  let nextNorm;
  if (mode === "prepend_after_marker") {
    const markerNorm = String(marker ?? "").replace(/\r\n/g, "\n");
    const idx = markerNorm.length > 0 ? existingNorm.indexOf(markerNorm) : -1;
    if (idx === -1) {
      throw createHandoffError(
        "HANDOFF_MARKER_NOT_FOUND",
        `Handoff hook "${hookName || targetPath || "unknown"}" could not find marker ${JSON.stringify(marker ?? "")} in "${targetPath || ""}"`,
        { hookName, targetPath, marker }
      );
    }

    const afterMarkerIdx = idx + markerNorm.length;
    const before = existingNorm.slice(0, afterMarkerIdx);
    const remainder = existingNorm.slice(afterMarkerIdx);
    const trailingLineBreakMatch = /^[ \t]*\n/.exec(remainder);
    if (trailingLineBreakMatch) {
      const lineBreak = trailingLineBreakMatch[0];
      const rest = remainder.slice(lineBreak.length);
      nextNorm = `${before}${lineBreak}${block}${rest}`;
    } else if (remainder.length === 0) {
      nextNorm = `${before}\n${block}`;
    } else {
      nextNorm = `${before}\n${block}${remainder}`;
    }
  } else if (mode === "append") {
    if (existingNorm.length === 0) {
      nextNorm = block;
    } else if (existingNorm.endsWith("\n")) {
      nextNorm = `${existingNorm}${block}`;
    } else {
      nextNorm = `${existingNorm}\n${block}`;
    }
  } else {
    throw createHandoffError(
      "HANDOFF_INVALID_MODE",
      `Unsupported handoff hook mode "${String(mode)}" for hook "${hookName || targetPath || "unknown"}"`,
      { hookName, targetPath, mode }
    );
  }

  const content = eol === "\r\n" ? nextNorm.replace(/\n/g, "\r\n") : nextNorm;
  return {
    content,
    changed: content !== existing,
  };
}

/**
 * Transactionally validate, render, transform, and flush declarative handoff hooks.
 *
 * Phase 1 performs all containment checks, reads, template rendering, and transforms
 * strictly in memory so any failure aborts with zero filesystem writes.
 * Phase 2 flushes modified or newly created files to disk with re-verified containment.
 */
export function executeHandoffHooks({
  repoPath,
  hooks,
  context,
  secretValues = [],
} = {}) {
  if (!Array.isArray(hooks) || hooks.length === 0) {
    return {
      ok: true,
      results: [],
      targetPaths: [],
      changedPaths: [],
    };
  }

  const repoRootReal = fs.realpathSync(repoPath);
  const fileBuffer = new Map();
  const results = [];

  // Phase 1: Containment validation & transactional in-memory computation
  for (const hook of hooks) {
    const hookName =
      typeof hook?.name === "string" && hook.name.trim().length > 0
        ? hook.name.trim()
        : String(hook?.path ?? "");
    const relPath = validateAndNormalizeRuntimePath(hook?.path, hookName);
    const key = bufferKey(relPath);
    const { absPath, targetLstat } = assertContainedTargetPath(repoRootReal, relPath, hookName);

    let entry = fileBuffer.get(key);
    let createdInBuffer = false;
    if (!entry) {
      if (targetLstat !== null) {
        const originalContent = fs.readFileSync(absPath, "utf8");
        entry = {
          relPath,
          absPath,
          originalContent,
          currentContent: originalContent,
          existed: true,
          hookName,
        };
        fileBuffer.set(key, entry);
      } else if (hook.mode === "append" && hook.createIfMissing === true) {
        entry = {
          relPath,
          absPath,
          originalContent: "",
          currentContent: "",
          existed: false,
          hookName,
        };
        fileBuffer.set(key, entry);
        createdInBuffer = true;
      } else {
        throw createHandoffError(
          "HANDOFF_TARGET_MISSING",
          `Handoff hook "${hookName}" target file "${relPath}" does not exist`,
          { hookName, targetPath: relPath }
        );
      }
    }

    const renderedBlock = renderHandoffTemplate(hook.template, context, secretValues);
    const { content: nextContent, changed } = applyHandoffTransform({
      existingContent: entry.currentContent,
      mode: hook.mode,
      marker: hook.marker,
      renderedBlock,
      hookName,
      targetPath: relPath,
    });
    entry.currentContent = nextContent;

    results.push({
      name: hookName,
      path: relPath,
      mode: hook.mode,
      changed: changed || createdInBuffer,
      created: createdInBuffer,
    });
  }

  // Phase 2: Disk flush with re-verified containment
  const changedPaths = [];
  for (const entry of fileBuffer.values()) {
    if (entry.currentContent === entry.originalContent && entry.existed) {
      continue;
    }
    const segments = entry.relPath.split("/");
    assertContainedParents(repoRootReal, segments, entry.hookName, entry.relPath);
    fs.mkdirSync(path.dirname(entry.absPath), { recursive: true });
    assertContainedTargetPath(repoRootReal, entry.relPath, entry.hookName);
    fs.writeFileSync(entry.absPath, entry.currentContent, "utf8");
    changedPaths.push(entry.relPath);
  }

  const targetPaths = [...fileBuffer.values()].map((entry) => entry.relPath);

  return {
    ok: true,
    results,
    targetPaths,
    changedPaths,
  };
}
