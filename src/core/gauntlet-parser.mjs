import path from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "./redactor.mjs";

export const MAX_REPORT_FAILURES = 50;
export const DEFAULT_FALLBACK_EXCERPT_CHARS = 800;

const HEAD_PRIORITY_BUDGET_CHARS = 450;

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

const TIMEOUT_LINE_RE = /^\[timed out after \d+ms\]$/i;
const COMMAND_HEADER_RE = /^\[command:\s*(.+?)\s+exit=([^\]]+)\]\s*$/;

const HIGH_SIGNAL_RE =
  /\b(?:Error|FAIL(?:ED)?|SyntaxError|TypeError|ReferenceError|RangeError|AssertionError|CompileError|panic(?:ked)?|ENOENT|ECONNREFUSED|EACCES|ETIMEDOUT)\b|^\s*(?:error|warning):|^\s*\*\*\s*\(/i;

const JS_STACK_FRAME_RE = /^\s*at\s+(?:async\s+)?(?:\S+\s+\()?.*:\d+:\d+\)?\s*$/;
const JS_NODE_FRAME_RE = /^\s*at\s+.*\(node:.*\)\s*$/;
const JS_NATIVE_FRAME_RE = /^\s*at\s+.*\(native\)\s*$/;
const ELIXIR_STACK_HEADER_RE = /^\s*stacktrace:\s*$/i;
const ELIXIR_APP_FRAME_RE = /^\s+\([^)]+\)\s+.+:\d+:/;
const ELIXIR_FILE_FRAME_RE = /^\s+.+\.exs?:\d+:/;
const PYTHON_TRACEBACK_RE = /^\s*Traceback \(most recent call last\):\s*$/;
const PYTHON_FILE_FRAME_RE = /^\s*File ".*", line \d+, in /;
const PASSING_CHECK_RE = /^\s*[✔✓]\s+/;
const PASSING_TAP_OK_RE = /^\s*ok\s+\d+\b/;
const PROGRESS_DOTS_RE = /^(?=[.FES*]*\.)[.FES*]+$/;

const PROJECT_TAIL_RE =
  /(?:^|\/)((?:api\/)?(?:test|tests|spec|specs|src|lib|packages|apps)\/.+)$/i;

function parsePositiveInt(val) {
  const num = Number.parseInt(String(val ?? ""), 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function parseNonNegInt(val) {
  const num = Number.parseInt(String(val ?? ""), 10);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function safeDecodeUriComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function decodeFileUrl(str) {
  const isWinDriveUrl =
    /^file:\/\/\/[A-Za-z]:[\\/]/i.test(str) ||
    /^file:\/\/localhost\/[A-Za-z]:[\\/]/i.test(str);
  try {
    let decoded = fileURLToPath(str);
    if (isWinDriveUrl && /^\/[A-Za-z]:[\\/]/.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded;
  } catch {
    const winMatch = /^file:\/\/(?:localhost)?\/([A-Za-z]:[\\/].*)$/i.exec(str);
    if (winMatch) {
      return safeDecodeUriComponent(winMatch[1]);
    }
    const posixMatch = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(str);
    if (posixMatch) {
      return safeDecodeUriComponent(posixMatch[1]);
    }
    return str;
  }
}

function normalizeSlashes(str) {
  let out = str.replace(/\\/g, "/");
  if (out.startsWith("//")) {
    out = "//" + out.slice(2).replace(/\/+/g, "/");
  } else {
    out = out.replace(/\/+/g, "/");
  }
  return out;
}

function stripQuotes(str) {
  const trimmed = str.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function collapseWhitespace(str) {
  return String(str ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Strips ANSI CSI and OSC escape sequences and normalizes CRLF/CR line endings to LF.
 */
export function stripAnsi(text) {
  if (text === null || text === undefined) {
    return "";
  }
  const str = typeof text === "string" ? text : String(text);
  return str
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/**
 * Normalizes a failure file path (POSIX, Windows, or `file://` URL) into a safe
 * repo-relative path without leaking host directories or corrupting sibling prefixes.
 */
export function normalizeFailureFile(rawPath, repoPath = null) {
  if (typeof rawPath !== "string") {
    return null;
  }
  let str = stripQuotes(rawPath);
  if (!str) {
    return null;
  }

  if (/^file:\/\//i.test(str)) {
    str = decodeFileUrl(str);
  }

  let normPath = normalizeSlashes(str);
  while (normPath.startsWith("./")) {
    normPath = normPath.slice(2);
  }
  if (normPath.length > 1 && normPath.endsWith("/")) {
    normPath = normPath.replace(/\/+$/, "");
  }
  if (!normPath) {
    return null;
  }

  if (typeof repoPath === "string" && repoPath.trim().length > 0) {
    const normRepo = normalizeSlashes(repoPath.trim()).replace(/\/+$/, "");
    if (normRepo.length > 0) {
      const prefix = `${normRepo}/`;
      const caseInsensitive =
        process.platform === "win32" ||
        (/^[A-Za-z]:\//.test(normPath) && /^[A-Za-z]:\//.test(prefix));
      const pathCmp = caseInsensitive ? normPath.toLowerCase() : normPath;
      const prefixCmp = caseInsensitive ? prefix.toLowerCase() : prefix;
      if (pathCmp.startsWith(prefixCmp)) {
        const rel = normPath.slice(prefix.length);
        if (rel.length > 0) {
          return rel;
        }
      }
    }
  }

  const isAbsolute =
    /^[A-Za-z]:\//.test(normPath) ||
    normPath.startsWith("//") ||
    normPath.startsWith("/");

  if (!isAbsolute && !normPath.startsWith("../") && normPath !== "..") {
    return normPath;
  }

  const tailMatch = PROJECT_TAIL_RE.exec(normPath);
  if (tailMatch && tailMatch[1]) {
    return tailMatch[1];
  }

  const base = path.posix.basename(normPath);
  if (!base || base === "." || base === ".." || /^[A-Za-z]:$/.test(base)) {
    return null;
  }
  return base;
}

function isNoiseOrStackLine(line) {
  const trimmed = line.trim();
  if (!trimmed) {
    return false;
  }
  if (
    JS_STACK_FRAME_RE.test(line) ||
    JS_NODE_FRAME_RE.test(line) ||
    JS_NATIVE_FRAME_RE.test(line) ||
    PYTHON_TRACEBACK_RE.test(line) ||
    PYTHON_FILE_FRAME_RE.test(line) ||
    PASSING_CHECK_RE.test(line) ||
    PASSING_TAP_OK_RE.test(line) ||
    PROGRESS_DOTS_RE.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function trimBlankEdgeLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") {
    start += 1;
  }
  while (end > start && lines[end - 1].trim() === "") {
    end -= 1;
  }
  return lines.slice(start, end);
}

function takeTailLinesWithinBudget(lines, budgetChars) {
  if (budgetChars <= 0 || lines.length === 0) {
    return "";
  }
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const cost = kept.length === 0 ? line.length : line.length + 1;
    if (used + cost <= budgetChars) {
      kept.unshift(line);
      used += cost;
    } else if (kept.length === 0) {
      kept.unshift(line.slice(0, budgetChars));
      break;
    } else {
      break;
    }
  }
  return kept.join("\n");
}

/**
 * Cleans and prioritizes raw output for non-test or unrecognized command failures.
 * Strips ANSI escapes and stack-trace/passing-test noise, hoists timeout notes into
 * the head budget, and guarantees a non-empty fallback when input had content.
 */
export function cleanFallbackExcerpt(
  rawOutput,
  { commandName = null, exitCode = null, maxChars = DEFAULT_FALLBACK_EXCERPT_CHARS } = {}
) {
  void commandName;
  void exitCode;

  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return "";
  }
  const clean = stripAnsi(rawOutput);
  if (!clean.trim()) {
    return "";
  }

  const rawLines = trimBlankEdgeLines(
    clean.split("\n").filter((line) => line.trim() !== "...[truncated]")
  );
  if (rawLines.length === 0) {
    return "";
  }

  const timeoutLines = [];
  const seenTimeouts = new Set();
  const bodyLines = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (TIMEOUT_LINE_RE.test(trimmed)) {
      if (!seenTimeouts.has(trimmed)) {
        seenTimeouts.add(trimmed);
        timeoutLines.push(trimmed);
      }
    } else {
      bodyLines.push(line);
    }
  }

  const filtered = [];
  let filteredCount = 0;
  let inElixirStack = false;

  for (const line of bodyLines) {
    const trimmed = line.trim();
    if (ELIXIR_STACK_HEADER_RE.test(line)) {
      inElixirStack = true;
      filteredCount += 1;
      continue;
    }
    if (inElixirStack) {
      if (
        trimmed.length > 0 &&
        /^\s+/.test(line) &&
        (ELIXIR_APP_FRAME_RE.test(line) || ELIXIR_FILE_FRAME_RE.test(line))
      ) {
        filteredCount += 1;
        continue;
      }
      inElixirStack = false;
    }

    if (ELIXIR_APP_FRAME_RE.test(line) || isNoiseOrStackLine(line)) {
      filteredCount += 1;
      continue;
    }

    if (trimmed === "" && filtered.length > 0 && filtered[filtered.length - 1].trim() === "") {
      continue;
    }
    filtered.push(line);
  }

  const filteredLines = trimBlankEdgeLines(filtered);
  const headBudget = Math.min(HEAD_PRIORITY_BUDGET_CHARS, maxChars);

  // Pass-through fast path: preserves short/unstructured strings verbatim within maxChars
  if (timeoutLines.length === 0 && filteredCount === 0 && filteredLines.length > 0) {
    let offset = 0;
    let hasBuriedHighSignal = false;
    for (const line of filteredLines) {
      if (offset >= headBudget && HIGH_SIGNAL_RE.test(line)) {
        hasBuriedHighSignal = true;
        break;
      }
      offset += line.length + 1;
    }
    if (!hasBuriedHighSignal) {
      const joined = filteredLines.join("\n");
      return joined.length <= maxChars ? joined : joined.slice(0, maxChars);
    }
  }

  // Non-empty fallback guarantee when filtering removed every remaining line
  if (filteredLines.length === 0 && timeoutLines.length === 0) {
    const nonEmptyRaw = bodyLines.filter((l) => l.trim().length > 0);
    return takeTailLinesWithinBudget(nonEmptyRaw, headBudget);
  }

  // Head-priority assembly: hoisted timeouts first, then prioritized error/tail lines
  const prefixText = timeoutLines.join("\n");
  if (filteredLines.length === 0) {
    return prefixText.slice(0, maxChars);
  }

  const joinedFiltered = filteredLines.join("\n");
  const fullCandidate = prefixText ? `${prefixText}\n${joinedFiltered}` : joinedFiltered;
  if (fullCandidate.length <= headBudget) {
    return fullCandidate.slice(0, maxChars);
  }

  const remainingHeadBudget = Math.max(
    0,
    headBudget - (prefixText ? prefixText.length + 1 : 0)
  );
  const remainingMaxBudget = Math.max(
    0,
    maxChars - (prefixText ? prefixText.length + 1 : 0)
  );

  const highSignalIndices = [];
  for (let i = 0; i < filteredLines.length; i += 1) {
    if (HIGH_SIGNAL_RE.test(filteredLines[i])) {
      highSignalIndices.push(i);
    }
  }

  let selectedText = "";
  if (highSignalIndices.length > 0) {
    const picked = [];
    const pickedSet = new Set();
    let used = 0;

    for (const idx of highSignalIndices) {
      const line = filteredLines[idx];
      // Optionally include 1 short preceding non-empty context line if it keeps the high-signal line inside headBudget
      if (idx > 0 && !pickedSet.has(idx - 1)) {
        const prev = filteredLines[idx - 1];
        if (prev.trim().length > 0 && prev.length <= 160) {
          const bothCost =
            (picked.length === 0 ? prev.length : prev.length + 1) + line.length + 1;
          if (used + bothCost <= remainingHeadBudget) {
            picked.push(prev);
            pickedSet.add(idx - 1);
            used += picked.length === 1 ? prev.length : prev.length + 1;
          }
        }
      }

      if (!pickedSet.has(idx)) {
        const lineCost = picked.length === 0 ? line.length : line.length + 1;
        if (used + lineCost <= remainingMaxBudget) {
          picked.push(line);
          pickedSet.add(idx);
          used += lineCost;
        } else if (picked.length === 0 && remainingMaxBudget > 0) {
          picked.push(line.slice(0, remainingMaxBudget));
          pickedSet.add(idx);
          used = remainingMaxBudget;
          break;
        } else {
          break;
        }
      }
    }
    selectedText = picked.join("\n");
  } else {
    const nonEmptyFiltered = filteredLines.filter((l) => l.trim().length > 0);
    selectedText = takeTailLinesWithinBudget(
      nonEmptyFiltered,
      Math.max(remainingHeadBudget, Math.min(remainingMaxBudget, headBudget))
    );
  }

  const assembled = prefixText
    ? selectedText
      ? `${prefixText}\n${selectedText}`
      : prefixText
    : selectedText;

  return assembled.length <= maxChars ? assembled : assembled.slice(0, maxChars);
}

// ---------------------------------------------------------------------------
// Runner 1: Node.js `node --test` Spec Reporter (Primary, Full-Fidelity)
// ---------------------------------------------------------------------------

const NODE_FAILING_HEADER_RE = /^✖\s+failing tests:\s*$/;
const NODE_COUNT_LINE_RE = /^ℹ\s+(tests|pass|fail|skipped)\s+(\d+)\s*$/;
const NODE_TEST_AT_RE = /^\s*test at (.+):(\d+):(\d+)\s*$/;
const NODE_FAIL_ITEM_RE = /^(\s*)✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/;
const NODE_STOP_SYMBOL_RE = /^\s*[✔▶ℹ✖]\s+/;
const NODE_META_KEY_RE = /^(?:code|failureType|generatedMessage|actual|expected|operator|stack|cause):/;
const NODE_ERROR_KEY_RE = /^error:\s*(.+)$/;
const NODE_DIFF_LEGEND_RE = /^[+-]\s+actual\s+[+-]\s+expected\b/i;
const NODE_SUBTEST_MSG_RE = /^(?:.*:\s*)?\d+\s+subtests?\s+failed$/i;
const NODE_STDERR_LOC_RE = /^(file:\/\/\S+|[^\s].*\.(?:m?js|cjs|tsx?|jsx)):(\d+)(?::\d+)?\s*$/;
const NODE_STDERR_ERR_RE =
  /^((?:SyntaxError|ReferenceError|TypeError|RangeError|URIError|EvalError|Error)(?:\s+\[[A-Z0-9_]+\])?:\s*.+)$/;
const STACK_PAREN_LOC_RE = /\(([^()]+):(\d+):(\d+)\)\s*$/;
const STACK_DIRECT_LOC_RE = /^(?:\s*at\s+(?:async\s+)?|\s*❯\s+)(.+):(\d+):(\d+)\s*$/;
const NODE_SUITE_OPEN_RE = /^\s*▶\s+(.+?)\s*$/;
const LOOKS_LIKE_JS_FILE_RE = /(?:\.(?:m?js|cjs|tsx?|jsx)$|[\\/])/;

function extractStackFrameLoc(line, repoPath) {
  const parenM = STACK_PAREN_LOC_RE.exec(line);
  if (parenM) {
    const raw = parenM[1].trim();
    if (!raw.startsWith("node:")) {
      return {
        file: normalizeFailureFile(raw, repoPath),
        line: parsePositiveInt(parenM[2]),
      };
    }
    return null;
  }
  const directM = STACK_DIRECT_LOC_RE.exec(line);
  if (directM) {
    const raw = directM[1].trim();
    if (!raw.startsWith("node:")) {
      return {
        file: normalizeFailureFile(raw, repoPath),
        line: parsePositiveInt(directM[2]),
      };
    }
  }
  return null;
}

function extractNodeReasonAndMeta(lines, startIdx, headerIndent, repoPath) {
  let headline = null;
  let headlineEndedWithColon = false;
  let blankAfterHeadline = 0;
  let fallbackError = null;
  let fallbackCode = null;
  let isSubtestsFailed = false;
  let inStackOrMeta = false;
  let stackFile = null;
  let stackLine = null;

  let j = startIdx;
  while (j < lines.length) {
    const rawLine = lines[j];
    const trimmed = rawLine.trim();

    if (trimmed.length > 0) {
      if (NODE_TEST_AT_RE.test(rawLine) || NODE_STOP_SYMBOL_RE.test(rawLine)) {
        break;
      }
      const indent = rawLine.match(/^(\s*)/)[1].length;
      if (indent <= headerIndent) {
        break;
      }
    }

    if (/failureType:\s*['"]subtestsFailed['"]/.test(trimmed)) {
      isSubtestsFailed = true;
    }

    if (stackFile === null && /^\s*at\s+/.test(rawLine) && !JS_NODE_FRAME_RE.test(rawLine)) {
      const loc = extractStackFrameLoc(rawLine, repoPath);
      if (loc && loc.file) {
        stackFile = loc.file;
        stackLine = loc.line;
      }
    }

    if (!inStackOrMeta) {
      if (trimmed === "") {
        if (headline !== null) {
          if (headlineEndedWithColon && blankAfterHeadline === 0) {
            blankAfterHeadline = 1;
          } else {
            inStackOrMeta = true;
          }
        }
        j += 1;
        continue;
      }

      if (/^\s*at\s+/.test(rawLine) || trimmed === "{" || trimmed === "}") {
        inStackOrMeta = true;
        j += 1;
        continue;
      }

      if (NODE_META_KEY_RE.test(trimmed)) {
        if (!fallbackCode && /^code:\s*(.+)$/.test(trimmed)) {
          fallbackCode = trimmed;
        }
        inStackOrMeta = true;
        j += 1;
        continue;
      }

      const errKeyMatch = NODE_ERROR_KEY_RE.exec(trimmed);
      if (errKeyMatch && headline === null) {
        if (!fallbackError) {
          fallbackError = stripQuotes(errKeyMatch[1]);
        }
        j += 1;
        continue;
      }

      if (headline === null) {
        const cleaned = trimmed.replace(/\s+\{$/, "").trim();
        headline = cleaned;
        headlineEndedWithColon = cleaned.endsWith(":");
        if (!headlineEndedWithColon) {
          inStackOrMeta = true;
        }
      } else if (headlineEndedWithColon) {
        if (
          NODE_DIFF_LEGEND_RE.test(trimmed) ||
          /^[+-]\s/.test(trimmed) ||
          trimmed === "{" ||
          trimmed === "["
        ) {
          inStackOrMeta = true;
        } else if (trimmed.length <= 120) {
          headline = `${headline} ${trimmed}`;
          inStackOrMeta = true;
        } else {
          inStackOrMeta = true;
        }
      }
    }

    j += 1;
  }

  const reason = headline || fallbackError || fallbackCode || null;
  const unquoted = reason ? stripQuotes(reason) : "";
  if (unquoted && NODE_SUBTEST_MSG_RE.test(unquoted)) {
    isSubtestsFailed = true;
  }

  return {
    reason: reason ? collapseWhitespace(reason) : null,
    isSubtestsFailed,
    stackFile,
    stackLine,
    nextIdx: j,
  };
}

function findNodeStderrCrashInfo(lines, targetFile, repoPath) {
  const targetBase = targetFile ? path.posix.basename(targetFile) : null;
  let firstGenericErr = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || /^\s/.test(line)) {
      continue;
    }

    const locMatch = NODE_STDERR_LOC_RE.exec(line);
    if (locMatch) {
      const normLoc = normalizeFailureFile(locMatch[1], repoPath);
      const matchesTarget =
        targetFile &&
        normLoc &&
        (normLoc === targetFile ||
          (targetBase && path.posix.basename(normLoc) === targetBase));
      if (matchesTarget) {
        const lineNum = parsePositiveInt(locMatch[2]);
        for (let k = i + 1; k < Math.min(lines.length, i + 12); k += 1) {
          const errMatch = NODE_STDERR_ERR_RE.exec(lines[k]);
          if (errMatch) {
            return { reason: collapseWhitespace(errMatch[1]), line: lineNum };
          }
        }
      }
    }

    const errMatch = NODE_STDERR_ERR_RE.exec(line);
    if (errMatch) {
      const errText = collapseWhitespace(errMatch[1]);
      if (firstGenericErr === null) {
        firstGenericErr = { reason: errText, line: null };
      }
      if (targetFile) {
        const slashNorm = errText.replace(/\\/g, "/");
        if (
          slashNorm.includes(targetFile) ||
          (targetBase && slashNorm.includes(targetBase))
        ) {
          return { reason: errText, line: null };
        }
      }
    }
  }

  return firstGenericErr;
}

function parseNodeTestSpec(lines, { commandName, repoPath }) {
  const failingHeaderIdx = lines.findIndex((l) => NODE_FAILING_HEADER_RE.test(l));
  const hasFailingHeader = failingHeaderIdx !== -1;
  const hasNodeCounts = lines.some((l) => NODE_COUNT_LINE_RE.test(l));
  const hasTestAt = lines.some((l) => NODE_TEST_AT_RE.test(l));
  const hasCross = lines.some((l) => NODE_FAIL_ITEM_RE.test(l));
  const hasTimedCross = lines.some((l) =>
    /^\s*✖\s+.+\(\d+(?:\.\d+)?m?s\)\s*$/.test(l)
  );
  const hasNodeErrorMeta = lines.some((l) =>
    /code:\s*['"]ERR_(?:TEST_FAILURE|ASSERTION)['"]|\bAssertionError\b|^\s*(?:TypeError|ReferenceError|RangeError|SyntaxError|Error)(?:\s+\[[A-Z0-9_]+\])?:/.test(
      l
    )
  );

  if (
    !hasFailingHeader &&
    !hasNodeCounts &&
    !(hasTestAt && hasCross) &&
    !(hasTimedCross && hasNodeErrorMeta)
  ) {
    return null;
  }

  let counts = null;
  const countMap = { total: null, passed: null, failed: null, skipped: null };
  let sawAnyCount = false;
  for (const line of lines) {
    const m = NODE_COUNT_LINE_RE.exec(line);
    if (!m) {
      continue;
    }
    const val = parseNonNegInt(m[2]);
    if (val === null) {
      continue;
    }
    sawAnyCount = true;
    if (m[1] === "tests") countMap.total = val;
    else if (m[1] === "pass") countMap.passed = val;
    else if (m[1] === "fail") countMap.failed = val;
    else if (m[1] === "skipped") countMap.skipped = val;
  }
  if (sawAnyCount) {
    counts = countMap;
  }

  const scanStart = hasFailingHeader ? failingHeaderIdx + 1 : 0;
  const rawFailures = [];
  const openedSuites = new Set();
  let pendingLocation = null;

  for (let i = scanStart; i < lines.length; i += 1) {
    const line = lines[i];
    if (NODE_FAILING_HEADER_RE.test(line)) {
      pendingLocation = null;
      continue;
    }

    if (!hasFailingHeader) {
      const suiteOpenM = NODE_SUITE_OPEN_RE.exec(line);
      if (suiteOpenM) {
        openedSuites.add(collapseWhitespace(suiteOpenM[1]));
        pendingLocation = null;
        continue;
      }
    }

    const locMatch = NODE_TEST_AT_RE.exec(line);
    if (locMatch) {
      pendingLocation = {
        file: normalizeFailureFile(locMatch[1], repoPath),
        line: parsePositiveInt(locMatch[2]),
      };
      continue;
    }

    const failMatch = NODE_FAIL_ITEM_RE.exec(line);
    if (failMatch) {
      const headerIndent = failMatch[1].length;
      const rawName = failMatch[2].trim();
      const loc = pendingLocation;
      pendingLocation = null;

      const meta = extractNodeReasonAndMeta(lines, i + 1, headerIndent, repoPath);

      let name = rawName;
      let file = loc?.file ?? null;
      let lineNum = loc?.line ?? null;
      let reason = meta.reason;

      if (!loc && LOOKS_LIKE_JS_FILE_RE.test(rawName)) {
        const normFile = normalizeFailureFile(rawName, repoPath);
        if (normFile) {
          file = normFile;
          name = normFile;
        }
        const isGeneric =
          !reason || /^['"]?test failed['"]?$/i.test(reason.trim());
        if (isGeneric) {
          const crash = findNodeStderrCrashInfo(lines, file, repoPath);
          if (crash) {
            reason = crash.reason;
            if (lineNum === null && crash.line !== null) {
              lineNum = crash.line;
            }
          }
        }
      } else if (!file && meta.stackFile) {
        file = meta.stackFile;
        lineNum = meta.stackLine;
      }

      const normName = collapseWhitespace(name);
      const isInlineSuiteClose =
        !hasFailingHeader &&
        !file &&
        !reason &&
        openedSuites.has(normName);

      rawFailures.push({
        command: commandName,
        runner: "node-test",
        name: normName,
        file,
        line: lineNum,
        reason,
        isSubtestsFailed: meta.isSubtestsFailed || isInlineSuiteClose,
      });

      i = meta.nextIdx - 1;
      continue;
    }

    if (line.trim().length > 0) {
      pendingLocation = null;
    }
  }

  const leafFailures = rawFailures.filter((f) => !f.isSubtestsFailed);
  const selected = (leafFailures.length > 0 ? leafFailures : rawFailures).map(
    ({ isSubtestsFailed: _ignored, ...rest }) => rest
  );

  return {
    runner: "node-test",
    counts,
    failures: selected,
  };
}

// ---------------------------------------------------------------------------
// Runner 2: Elixir ExUnit (`mix test`, Primary, Full-Fidelity)
// ---------------------------------------------------------------------------

const EXUNIT_FAILURE_HEADER_RE = /^\s*(\d+)\)\s+(.+?)\s+\(([^)]+)\)\s*$/;
const EXUNIT_LOC_RE = /^\s*(.+\.exs?):(\d+)\s*$/;
const EXUNIT_SUMMARY_RE =
  /(?:^|\b)(\d+)\s+tests?,\s+(\d+)\s+failures?(?:,\s+(\d+)\s+(?:skipped|excluded))?/i;
const EXUNIT_FINISHED_RE = /^\s*Finished in\s+\d+(?:\.\d+)?\s+seconds?\b/i;
const EXUNIT_ERROR_SIG_RE =
  /Assertion with .* failed|^\s*\*\*\s+\([A-Z]\w*(?:\.[A-Z]\w*)*\)|^\s*stacktrace:\s*$/;

function parseExUnit(lines, { commandName, repoPath }) {
  const headerIndices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (EXUNIT_FAILURE_HEADER_RE.test(lines[i])) {
      headerIndices.push(i);
    }
  }
  if (headerIndices.length === 0) {
    return null;
  }

  const hasSummary = lines.some((l) => EXUNIT_SUMMARY_RE.test(l));
  const hasErrorSig = lines.some((l) => EXUNIT_ERROR_SIG_RE.test(l));
  let hasNearbyLoc = false;
  for (const idx of headerIndices) {
    for (let k = idx + 1; k <= Math.min(lines.length - 1, idx + 3); k += 1) {
      if (EXUNIT_LOC_RE.test(lines[k])) {
        hasNearbyLoc = true;
        break;
      }
    }
    if (hasNearbyLoc) {
      break;
    }
  }

  if (!hasNearbyLoc && !hasSummary && !hasErrorSig) {
    return null;
  }

  let counts = null;
  for (const line of lines) {
    const m = EXUNIT_SUMMARY_RE.exec(line);
    if (m) {
      const total = parseNonNegInt(m[1]);
      const failed = parseNonNegInt(m[2]);
      const skipped = m[3] !== undefined ? parseNonNegInt(m[3]) : null;
      const passed =
        total !== null && failed !== null
          ? Math.max(0, total - failed - (skipped ?? 0))
          : null;
      counts = { total, passed, failed, skipped };
    }
  }

  const failures = [];
  for (let h = 0; h < headerIndices.length; h += 1) {
    const startIdx = headerIndices[h];
    const endIdx = h + 1 < headerIndices.length ? headerIndices[h + 1] : lines.length;
    const headerMatch = EXUNIT_FAILURE_HEADER_RE.exec(lines[startIdx]);
    if (!headerMatch) {
      continue;
    }
    const title = headerMatch[2].trim();
    const mod = headerMatch[3].trim();
    const name = collapseWhitespace(`${title} (${mod})`);

    let file = null;
    let lineNum = null;
    let headline = null;
    let codeDetail = null;
    let leftDetail = null;
    let rightDetail = null;

    for (let j = startIdx + 1; j < endIdx; j += 1) {
      const rawLine = lines[j];
      const trimmed = rawLine.trim();

      if (
        ELIXIR_STACK_HEADER_RE.test(rawLine) ||
        EXUNIT_FINISHED_RE.test(rawLine) ||
        EXUNIT_SUMMARY_RE.test(rawLine)
      ) {
        break;
      }

      if (!trimmed) {
        continue;
      }

      if (file === null) {
        const locMatch = EXUNIT_LOC_RE.exec(rawLine);
        if (locMatch) {
          file = normalizeFailureFile(locMatch[1], repoPath);
          lineNum = parsePositiveInt(locMatch[2]);
          continue;
        }
      }

      const codeMatch = /^code:\s*(.+)$/.exec(trimmed);
      if (codeMatch) {
        if (!codeDetail) codeDetail = collapseWhitespace(codeMatch[1]);
        continue;
      }
      const leftMatch = /^left:\s*(.+)$/.exec(trimmed);
      if (leftMatch) {
        if (!leftDetail) leftDetail = collapseWhitespace(leftMatch[1]);
        continue;
      }
      const rightMatch = /^right:\s*(.+)$/.exec(trimmed);
      if (rightMatch) {
        if (!rightDetail) rightDetail = collapseWhitespace(rightMatch[1]);
        continue;
      }

      if (headline === null) {
        headline = collapseWhitespace(trimmed);
      }
    }

    let reason = headline;
    if (headline && leftDetail && rightDetail && leftDetail.length <= 60 && rightDetail.length <= 60) {
      reason = `${headline} (left: ${leftDetail}, right: ${rightDetail})`;
    } else if (headline && codeDetail && codeDetail.length <= 80 && !headline.startsWith("** (")) {
      reason = `${headline} (${codeDetail})`;
    } else if (!reason && codeDetail) {
      reason = codeDetail;
    }

    failures.push({
      command: commandName,
      runner: "exunit",
      name,
      file,
      line: lineNum,
      reason,
    });
  }

  return {
    runner: "exunit",
    counts,
    failures,
  };
}

// ---------------------------------------------------------------------------
// Runner 3: Node TAP (`node-tap`, Secondary)
// ---------------------------------------------------------------------------

const TAP_VERSION_RE = /^TAP version \d+\s*$/;
const TAP_PLAN_RE = /^1\.\.\d+\s*$/;
const TAP_NOT_OK_RE = /^(\s*)not ok\s+\d+\s*(?:-\s*)?(.+?)\s*$/;
const TAP_COUNT_RE = /^#\s+(tests|pass|fail|skipped)\s+(\d+)\s*$/;
const TAP_YAML_LOC_RE = /^\s*location:\s*['"]?(.+?):(\d+):(\d+)['"]?\s*$/;

function parseNodeTap(lines, { commandName, repoPath }) {
  const hasTapVersion = lines.some((l) => TAP_VERSION_RE.test(l));
  const hasTapPlan = lines.some((l) => TAP_PLAN_RE.test(l));
  const hasNotOk = lines.some((l) => TAP_NOT_OK_RE.test(l));
  const hasTapYamlOrCounts = lines.some(
    (l) => /^\s+---\s*$/.test(l) || TAP_COUNT_RE.test(l)
  );

  if (!hasTapVersion && !hasTapPlan && !(hasNotOk && hasTapYamlOrCounts)) {
    return null;
  }

  let counts = null;
  const countMap = { total: null, passed: null, failed: null, skipped: null };
  let sawCount = false;
  for (const line of lines) {
    const m = TAP_COUNT_RE.exec(line);
    if (!m) continue;
    const val = parseNonNegInt(m[2]);
    if (val === null) continue;
    sawCount = true;
    if (m[1] === "tests") countMap.total = val;
    else if (m[1] === "pass") countMap.passed = val;
    else if (m[1] === "fail") countMap.failed = val;
    else if (m[1] === "skipped") countMap.skipped = val;
  }
  if (sawCount) {
    counts = countMap;
  }

  const rawFailures = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = TAP_NOT_OK_RE.exec(lines[i]);
    if (!m) continue;

    const name = collapseWhitespace(m[2]);
    let file = null;
    let lineNum = null;
    let reason = null;
    let isSubtestsFailed = false;

    let j = i + 1;
    if (j < lines.length && /^\s+---\s*$/.test(lines[j])) {
      j += 1;
      let expectingMultilineError = false;
      while (j < lines.length && !/^\s+\.\.\.\s*$/.test(lines[j])) {
        const yLine = lines[j];
        const yTrim = yLine.trim();

        if (/^failureType:\s*['"]?subtestsFailed['"]?/.test(yTrim)) {
          isSubtestsFailed = true;
        }
        const locMatch = TAP_YAML_LOC_RE.exec(yLine);
        if (locMatch) {
          file = normalizeFailureFile(locMatch[1], repoPath);
          lineNum = parsePositiveInt(locMatch[2]);
          expectingMultilineError = false;
        } else if (/^error:\s*(.*)$/.test(yTrim)) {
          const val = yTrim.replace(/^error:\s*/, "").trim();
          if (val === "|-" || val === "|" || val === ">-" || val === ">") {
            expectingMultilineError = true;
          } else if (val) {
            reason = collapseWhitespace(stripQuotes(val));
            expectingMultilineError = false;
          }
        } else if (expectingMultilineError && yTrim && !reason) {
          reason = collapseWhitespace(yTrim);
          expectingMultilineError = false;
        }
        j += 1;
      }
      if (j < lines.length && /^\s+\.\.\.\s*$/.test(lines[j])) {
        j += 1;
      }
    }

    if (reason && NODE_SUBTEST_MSG_RE.test(reason)) {
      isSubtestsFailed = true;
    }

    rawFailures.push({
      command: commandName,
      runner: "node-tap",
      name,
      file,
      line: lineNum,
      reason,
      isSubtestsFailed,
    });
    i = j - 1;
  }

  const leaf = rawFailures.filter((f) => !f.isSubtestsFailed);
  const selected = (leaf.length > 0 ? leaf : rawFailures).map(
    ({ isSubtestsFailed: _ignored, ...rest }) => rest
  );

  return {
    runner: "node-tap",
    counts,
    failures: selected,
  };
}

// ---------------------------------------------------------------------------
// Runner 4: Jest / Vitest (`jest-vitest`, Secondary)
// ---------------------------------------------------------------------------

const JEST_FAIL_FILE_RE = /^\s*FAIL\s+(?:\([^)]+\)\s+)?(\S.*)$/;
const JEST_BULLET_RE = /^\s*●\s+(.+?)\s*$/;
const VITEST_CROSS_RE = /^\s*[×✕]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?\s*$/;
const JEST_SUMMARY_RE = /^\s*Tests:\s+(.+)$/;
const VITEST_SUMMARY_RE = /^\s*Tests\s+\d+\s+failed\b/;
const VITEST_FILES_SUMMARY_RE = /^\s*Test Files\s+\d+\s+failed\b/;

function parseJestVitest(lines, { commandName, repoPath }) {
  const hasFailFile = lines.some((l) => JEST_FAIL_FILE_RE.test(l));
  const hasBulletOrCross = lines.some(
    (l) => JEST_BULLET_RE.test(l) || VITEST_CROSS_RE.test(l)
  );
  const hasJestSummary = lines.some(
    (l) => JEST_SUMMARY_RE.test(l) && /\b\d+\s+failed\b/.test(l)
  );
  const hasVitestSummary = lines.some(
    (l) => VITEST_SUMMARY_RE.test(l) || VITEST_FILES_SUMMARY_RE.test(l)
  );

  if (!(hasFailFile && hasBulletOrCross) && !hasJestSummary && !hasVitestSummary) {
    return null;
  }

  let counts = null;
  for (const line of lines) {
    if (JEST_SUMMARY_RE.test(line) || VITEST_SUMMARY_RE.test(line)) {
      const failM = /(\d+)\s+failed\b/.exec(line);
      const passM = /(\d+)\s+passed\b/.exec(line);
      const skipM = /(\d+)\s+skipped\b/.exec(line);
      const totalM = /(\d+)\s+total\b|\((\d+)\)\s*$/.exec(line);
      if (failM || passM || totalM) {
        const failed = failM ? parseNonNegInt(failM[1]) : null;
        const passed = passM ? parseNonNegInt(passM[1]) : null;
        const skipped = skipM ? parseNonNegInt(skipM[1]) : null;
        const total = totalM
          ? parseNonNegInt(totalM[1] ?? totalM[2])
          : failed !== null && passed !== null
            ? failed + passed + (skipped ?? 0)
            : null;
        counts = { total, passed, failed, skipped };
      }
    }
  }

  const failures = [];
  let currentFile = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    const fileMatch = JEST_FAIL_FILE_RE.exec(line);
    if (fileMatch) {
      const rest = fileMatch[1].trim();
      if (rest.includes(" > ")) {
        const [rawFile, ...nameParts] = rest.split(" > ");
        const file = normalizeFailureFile(rawFile.trim(), repoPath);
        currentFile = file;
        const testName = collapseWhitespace(nameParts.join(" > "));
        let reason = null;
        let lineNum = null;
        let j = i + 1;
        while (
          j < lines.length &&
          !JEST_FAIL_FILE_RE.test(lines[j]) &&
          !JEST_BULLET_RE.test(lines[j]) &&
          !VITEST_CROSS_RE.test(lines[j]) &&
          !JEST_SUMMARY_RE.test(lines[j]) &&
          !VITEST_SUMMARY_RE.test(lines[j])
        ) {
          const t = lines[j].trim();
          if (t && !JS_STACK_FRAME_RE.test(lines[j]) && !/^❯\s+/.test(t) && !reason) {
            reason = collapseWhitespace(t);
          }
          if (lineNum === null) {
            const loc = extractStackFrameLoc(lines[j], repoPath);
            if (loc && loc.line !== null) {
              lineNum = loc.line;
            }
          }
          j += 1;
        }
        failures.push({
          command: commandName,
          runner: "jest-vitest",
          name: testName,
          file,
          line: lineNum,
          reason,
        });
        i = j - 1;
        continue;
      }
      const token = rest.split(/\s+/)[0];
      currentFile = normalizeFailureFile(token, repoPath);
      continue;
    }

    const bulletMatch = JEST_BULLET_RE.exec(line) || VITEST_CROSS_RE.exec(line);
    if (bulletMatch) {
      let name = collapseWhitespace(bulletMatch[1]);
      let file = currentFile;
      let lineNum = null;
      let reason = null;

      if (name.includes(" > ")) {
        const parts = name.split(" > ");
        if (/\.[A-Za-z0-9]+$/.test(parts[0].trim())) {
          file = normalizeFailureFile(parts[0].trim(), repoPath);
          name = collapseWhitespace(parts.slice(1).join(" > "));
        }
      }

      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        const t = nextLine.trim();
        if (
          JEST_FAIL_FILE_RE.test(nextLine) ||
          JEST_BULLET_RE.test(nextLine) ||
          VITEST_CROSS_RE.test(nextLine) ||
          JEST_SUMMARY_RE.test(nextLine) ||
          VITEST_SUMMARY_RE.test(nextLine) ||
          /^\s*Test Suites:/.test(nextLine) ||
          /^\s*PASS\s+/.test(nextLine)
        ) {
          break;
        }
        if (t && !JS_STACK_FRAME_RE.test(nextLine) && !/^❯\s+/.test(t)) {
          if (!reason) {
            reason = collapseWhitespace(t);
          }
        }
        if (lineNum === null) {
          const loc = extractStackFrameLoc(nextLine, repoPath);
          if (loc) {
            if (!file && loc.file) {
              file = loc.file;
            }
            if (loc.line !== null) {
              lineNum = loc.line;
            }
          }
        }
        j += 1;
      }

      failures.push({
        command: commandName,
        runner: "jest-vitest",
        name,
        file,
        line: lineNum,
        reason,
      });
      i = j - 1;
    }
  }

  return {
    runner: "jest-vitest",
    counts,
    failures,
  };
}

// ---------------------------------------------------------------------------
// Runner 5: Pytest (`pytest`, Secondary)
// ---------------------------------------------------------------------------

const PYTEST_SHORT_SUMMARY_HDR_RE = /=+\s+short test summary info\s+=+/i;
const PYTEST_FAILURES_HDR_RE = /=+\s+FAILURES\s+=+/;
const PYTEST_FAILED_LINE_RE = /^FAILED\s+([^\s:]+\.py)::(\S+)(?:\s+-\s+(.+))?$/;
const PYTEST_CASE_HDR_RE = /^_+\s+(.+?)\s+_+$/;
const PYTEST_LOC_RE = /^\s*(.+\.py):(\d+):(?:\s*(.+))?$/;
const PYTEST_BOTTOM_SUMMARY_RE = /=+\s+(.+?)\s+in\s+\d+(?:\.\d+)?s\s+=+/;

function parsePytest(lines, { commandName, repoPath }) {
  const hasShortHeader = lines.some((l) => PYTEST_SHORT_SUMMARY_HDR_RE.test(l));
  const hasFailuresHeader = lines.some((l) => PYTEST_FAILURES_HDR_RE.test(l));
  const hasFailedLine = lines.some((l) => PYTEST_FAILED_LINE_RE.test(l));
  const hasCaseHeader = lines.some((l) => PYTEST_CASE_HDR_RE.test(l));
  const hasFailedCount = lines.some((l) => /\b\d+\s+failed\b/.test(l));

  if (
    !(hasShortHeader && hasFailedLine) &&
    !(hasFailuresHeader && hasCaseHeader) &&
    !(hasFailedLine && hasFailedCount)
  ) {
    return null;
  }

  let counts = null;
  for (const line of lines) {
    const m = PYTEST_BOTTOM_SUMMARY_RE.exec(line);
    if (!m) continue;
    const body = m[1];
    const failM = /(\d+)\s+failed\b/.exec(body);
    const passM = /(\d+)\s+passed\b/.exec(body);
    const skipM = /(\d+)\s+skipped\b/.exec(body);
    if (failM || passM) {
      const failed = failM ? parseNonNegInt(failM[1]) : 0;
      const passed = passM ? parseNonNegInt(passM[1]) : 0;
      const skipped = skipM ? parseNonNegInt(skipM[1]) : null;
      const total = failed + passed + (skipped ?? 0);
      counts = { total, passed, failed, skipped };
    }
  }

  // Parse === FAILURES === blocks for line numbers and fallback reasons
  const blockDetails = new Map();
  const blockOrder = [];
  for (let i = 0; i < lines.length; i += 1) {
    const hdr = PYTEST_CASE_HDR_RE.exec(lines[i]);
    if (!hdr) continue;
    const caseName = hdr[1].trim();
    let file = null;
    let lineNum = null;
    let reason = null;
    let locReason = null;

    let j = i + 1;
    while (
      j < lines.length &&
      !PYTEST_CASE_HDR_RE.test(lines[j]) &&
      !PYTEST_SHORT_SUMMARY_HDR_RE.test(lines[j]) &&
      !PYTEST_BOTTOM_SUMMARY_RE.test(lines[j])
    ) {
      const l = lines[j];
      const eMatch = /^E\s+(.+)$/.exec(l);
      if (eMatch && !reason) {
        reason = collapseWhitespace(eMatch[1]);
      }
      const locMatch = PYTEST_LOC_RE.exec(l);
      if (locMatch) {
        file = normalizeFailureFile(locMatch[1], repoPath);
        lineNum = parsePositiveInt(locMatch[2]);
        if (locMatch[3] && !locReason) {
          locReason = collapseWhitespace(locMatch[3]);
        }
      }
      j += 1;
    }

    const detail = {
      name: caseName,
      file,
      line: lineNum,
      reason: reason || locReason || null,
    };
    blockDetails.set(caseName, detail);
    blockOrder.push(detail);
    i = j - 1;
  }

  const failures = [];
  for (const line of lines) {
    const m = PYTEST_FAILED_LINE_RE.exec(line);
    if (!m) continue;
    const file = normalizeFailureFile(m[1], repoPath);
    const name = collapseWhitespace(m[2]);
    const shortName = name.includes("::") ? name.split("::").pop() : name;
    const detail = blockDetails.get(name) || blockDetails.get(shortName) || null;
    const reason = m[3] ? collapseWhitespace(m[3]) : detail?.reason ?? null;
    failures.push({
      command: commandName,
      runner: "pytest",
      name,
      file: file ?? detail?.file ?? null,
      line: detail?.line ?? null,
      reason,
    });
  }

  if (failures.length === 0 && blockOrder.length > 0) {
    for (const d of blockOrder) {
      failures.push({
        command: commandName,
        runner: "pytest",
        name: d.name,
        file: d.file,
        line: d.line,
        reason: d.reason,
      });
    }
  }

  return {
    runner: "pytest",
    counts,
    failures,
  };
}

// ---------------------------------------------------------------------------
// Runner 6: Go `go test` (`go-test`, Secondary)
// ---------------------------------------------------------------------------

const GO_FAIL_RE = /^---\s+FAIL:\s+(\S+)\s+\(\d+(?:\.\d+)?s\)\s*$/;
const GO_PASS_RE = /^---\s+PASS:\s+(\S+)\s+\(\d+(?:\.\d+)?s\)\s*$/;
const GO_RUN_RE = /^===\s+RUN\s+(\S+)\s*$/;
const GO_LOC_RE = /^\s+(.+\.go):(\d+):\s*(.+)$/;

function parseGoTest(lines, { commandName, repoPath }) {
  const failIndices = [];
  let passCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (GO_FAIL_RE.test(lines[i])) {
      failIndices.push(i);
    } else if (GO_PASS_RE.test(lines[i])) {
      passCount += 1;
    }
  }
  if (failIndices.length === 0) {
    return null;
  }

  const rawFailures = [];
  for (const idx of failIndices) {
    const m = GO_FAIL_RE.exec(lines[idx]);
    const name = m[1].trim();
    let file = null;
    let lineNum = null;
    let reason = null;

    // Standard `go test` places indented `<file.go>:<line>: <msg>` after `--- FAIL:`
    for (let j = idx + 1; j < lines.length; j += 1) {
      const l = lines[j];
      if (!/^\s+/.test(l)) {
        break;
      }
      const locM = GO_LOC_RE.exec(l);
      if (locM) {
        file = normalizeFailureFile(locMatchPath(locM[1]), repoPath);
        lineNum = parsePositiveInt(locM[2]);
        reason = collapseWhitespace(locM[3]);
        break;
      }
    }

    // Verbose `go test -v` places logs between `=== RUN <name>` and `--- FAIL: <name>`
    if (file === null) {
      for (let j = idx - 1; j >= 0; j -= 1) {
        const runM = GO_RUN_RE.exec(lines[j]);
        if (runM) {
          if (runM[1].trim() === name) {
            for (let k = j + 1; k < idx; k += 1) {
              const locM = GO_LOC_RE.exec(lines[k]);
              if (locM) {
                file = normalizeFailureFile(locMatchPath(locM[1]), repoPath);
                lineNum = parsePositiveInt(locM[2]);
                reason = collapseWhitespace(locM[3]);
                break;
              }
            }
          }
          break;
        }
        if (GO_FAIL_RE.test(lines[j]) || GO_PASS_RE.test(lines[j])) {
          break;
        }
      }
    }

    rawFailures.push({
      command: commandName,
      runner: "go-test",
      name,
      file,
      line: lineNum,
      reason,
    });
  }

  // Filter parent subtest wrapper when child `<parent>/<subtest>` exists with details
  const failures = rawFailures.filter((f) => {
    if (f.file !== null || f.reason !== null) {
      return true;
    }
    const prefix = `${f.name}/`;
    return !rawFailures.some((other) => other.name.startsWith(prefix));
  });

  const counts =
    passCount > 0
      ? {
          total: passCount + failures.length,
          passed: passCount,
          failed: failures.length,
          skipped: null,
        }
      : null;

  return {
    runner: "go-test",
    counts,
    failures,
  };
}

function locMatchPath(p) {
  return String(p ?? "").trim();
}

// ---------------------------------------------------------------------------
// Runner 7: Rust `cargo test` (`cargo-test`, Secondary)
// ---------------------------------------------------------------------------

const CARGO_FAILURES_HDR_RE = /^failures:\s*$/;
const CARGO_STDOUT_HDR_RE = /^----\s+(\S+)\s+stdout\s+----\s*$/;
const CARGO_RESULT_RE =
  /^test result:\s+FAILED\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored\b/;
const CARGO_PANIC_MODERN_RE = /panicked at (.+):(\d+):(\d+):\s*$/;
const CARGO_PANIC_LEGACY_RE = /panicked at '([^']+)',\s*(.+):(\d+):(\d+)/;

function parseCargoTest(lines, { commandName, repoPath }) {
  const hasFailuresHeader = lines.some((l) => CARGO_FAILURES_HDR_RE.test(l));
  const hasStdoutHeader = lines.some((l) => CARGO_STDOUT_HDR_RE.test(l));
  const hasResultLine = lines.some((l) => CARGO_RESULT_RE.test(l));

  if (!(hasFailuresHeader && hasStdoutHeader) && !hasResultLine) {
    return null;
  }

  let counts = null;
  for (const line of lines) {
    const m = CARGO_RESULT_RE.exec(line);
    if (m) {
      const passed = parseNonNegInt(m[1]);
      const failed = parseNonNegInt(m[2]);
      const skipped = parseNonNegInt(m[3]);
      const total =
        passed !== null && failed !== null ? passed + failed + (skipped ?? 0) : null;
      counts = { total, passed, failed, skipped };
    }
  }

  const failures = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = CARGO_STDOUT_HDR_RE.exec(lines[i]);
    if (!m) continue;

    const name = m[1].trim();
    let file = null;
    let lineNum = null;
    let reason = null;

    let j = i + 1;
    while (
      j < lines.length &&
      !CARGO_STDOUT_HDR_RE.test(lines[j]) &&
      !CARGO_FAILURES_HDR_RE.test(lines[j]) &&
      !CARGO_RESULT_RE.test(lines[j])
    ) {
      const l = lines[j];
      const modernM = CARGO_PANIC_MODERN_RE.exec(l);
      if (modernM) {
        file = normalizeFailureFile(modernM[1], repoPath);
        lineNum = parsePositiveInt(modernM[2]);
        for (let k = j + 1; k < Math.min(lines.length, j + 5); k += 1) {
          const nextTrim = lines[k].trim();
          if (nextTrim && !nextTrim.startsWith("note:")) {
            reason = collapseWhitespace(nextTrim);
            break;
          }
        }
        break;
      }
      const legacyM = CARGO_PANIC_LEGACY_RE.exec(l);
      if (legacyM) {
        reason = collapseWhitespace(legacyM[1]);
        file = normalizeFailureFile(legacyM[2], repoPath);
        lineNum = parsePositiveInt(legacyM[3]);
        break;
      }
      j += 1;
    }

    failures.push({
      command: commandName,
      runner: "cargo-test",
      name,
      file,
      line: lineNum,
      reason,
    });
    i = j - 1;
  }

  return {
    runner: "cargo-test",
    counts,
    failures,
  };
}

// ---------------------------------------------------------------------------
// Public Entry Points
// ---------------------------------------------------------------------------

const RUNNER_PARSERS = [
  parseNodeTestSpec,
  parseExUnit,
  parseNodeTap,
  parseJestVitest,
  parsePytest,
  parseGoTest,
  parseCargoTest,
];

function dedupeFailures(failures) {
  const seen = new Set();
  const out = [];
  for (const f of failures) {
    if (!f || typeof f.name !== "string" || f.name.trim().length === 0) {
      continue;
    }
    const key = `${f.command ?? ""}\0${f.file ?? ""}\0${f.line ?? ""}\0${f.name}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(f);
    }
  }
  return out;
}

/**
 * Parses a single failed command's raw output across structurally anchored test runners,
 * falling back to an ANSI-stripped, stack-trace-filtered excerpt when no test failures are found.
 */
export function parseCommandFailures(
  rawOutput,
  { commandName = "unknown", exitCode = null, repoPath = null } = {}
) {
  const safeName =
    typeof commandName === "string" && commandName.trim().length > 0
      ? commandName.trim()
      : "unknown";
  const clean = stripAnsi(rawOutput);
  const lines = clean.split("\n");

  let matched = null;
  for (const parser of RUNNER_PARSERS) {
    try {
      const res = parser(lines, { commandName: safeName, repoPath });
      if (res) {
        matched = res;
        break;
      }
    } catch {
      // Fail-safe: ignore parser errors and try next / generic fallback
    }
  }

  if (matched) {
    const failures = dedupeFailures(matched.failures ?? []);
    const fallbackExcerpt =
      failures.length === 0
        ? cleanFallbackExcerpt(clean, { commandName: safeName, exitCode })
        : "";
    return {
      runner: matched.runner,
      counts: matched.counts ?? null,
      failures,
      fallbackExcerpt,
    };
  }

  return {
    runner: "generic",
    counts: null,
    failures: [],
    fallbackExcerpt: cleanFallbackExcerpt(clean, { commandName: safeName, exitCode }),
  };
}

/**
 * Aggregates structured broken-test diagnostics, per-command counts, and cleaned fallback
 * excerpts across all failed commands, applying secret redaction to every emitted string.
 */
export function buildFailureSummary(
  failedOutputs,
  { repoPath = null, secretValues = [] } = {}
) {
  const commandCounts = {};
  if (!Array.isArray(failedOutputs) || failedOutputs.length === 0) {
    return {
      failures: [],
      totalFailures: 0,
      commandCounts,
      fallbackExcerpt: "",
    };
  }

  const allFailures = [];
  const seenKeys = new Set();
  let sumReportedFailed = 0;
  const fallbackSections = [];

  for (const item of failedOutputs) {
    const rawName =
      typeof item?.name === "string" && item.name.trim().length > 0
        ? item.name.trim()
        : "unknown";
    const safeName = redact(rawName, secretValues);
    const exitVal =
      item?.exitCode !== undefined && item?.exitCode !== null ? item.exitCode : "null";
    const rawOutput =
      typeof item?.output === "string"
        ? item.output
        : [item?.stdoutText, item?.stderrText].filter(Boolean).join("\n");

    const parsed = parseCommandFailures(rawOutput, {
      commandName: safeName,
      exitCode: exitVal,
      repoPath,
    });

    if (parsed.counts) {
      const safeCounts = {
        total: Number.isInteger(parsed.counts.total) ? parsed.counts.total : null,
        passed: Number.isInteger(parsed.counts.passed) ? parsed.counts.passed : null,
        failed: Number.isInteger(parsed.counts.failed) ? parsed.counts.failed : null,
        skipped: Number.isInteger(parsed.counts.skipped) ? parsed.counts.skipped : null,
      };
      Object.defineProperty(commandCounts, safeName, {
        value: safeCounts,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      if (Number.isInteger(safeCounts.failed) && safeCounts.failed > 0) {
        sumReportedFailed += safeCounts.failed;
      }
    }

    for (const f of parsed.failures) {
      const name = redact(f.name ?? "", secretValues).trim();
      if (!name) {
        continue;
      }
      const redactedFailure = {
        command: redact(f.command ?? safeName, secretValues),
        runner: typeof f.runner === "string" ? f.runner : "generic",
        name,
        file: f.file ? redact(f.file, secretValues) : null,
        line: Number.isInteger(f.line) && f.line > 0 ? f.line : null,
        reason: f.reason ? redact(f.reason, secretValues).trim() || null : null,
      };
      const key = `${redactedFailure.command}\0${redactedFailure.file ?? ""}\0${redactedFailure.line ?? ""}\0${redactedFailure.name}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        allFailures.push(redactedFailure);
      }
    }

    if (parsed.failures.length === 0) {
      const cleaned = redact(parsed.fallbackExcerpt || "", secretValues).trim();
      if (cleaned) {
        const needsHeader =
          (failedOutputs.length > 1 || safeName === "preflight") &&
          !cleaned.startsWith("[command: ");
        const section = needsHeader
          ? `[command: ${safeName} exit=${exitVal}]\n${cleaned}`
          : cleaned;
        fallbackSections.push(section);
      }
    }
  }

  let fallbackExcerpt = "";
  if (fallbackSections.length === 1) {
    fallbackExcerpt = fallbackSections[0].slice(0, DEFAULT_FALLBACK_EXCERPT_CHARS);
  } else if (fallbackSections.length > 1) {
    const joined = fallbackSections.join("\n\n");
    if (joined.length <= DEFAULT_FALLBACK_EXCERPT_CHARS) {
      fallbackExcerpt = joined;
    } else {
      const sepTotal = 2 * (fallbackSections.length - 1);
      const perSection = Math.max(
        40,
        Math.floor((DEFAULT_FALLBACK_EXCERPT_CHARS - sepTotal) / fallbackSections.length)
      );
      fallbackExcerpt = fallbackSections
        .map((s) => s.slice(0, perSection).trimEnd())
        .join("\n\n")
        .slice(0, DEFAULT_FALLBACK_EXCERPT_CHARS);
    }
  }

  const totalFailures = Math.max(allFailures.length, sumReportedFailed);
  const failures = allFailures.slice(0, MAX_REPORT_FAILURES);

  return {
    failures,
    totalFailures,
    commandCounts,
    fallbackExcerpt,
  };
}

/**
 * Parses a legacy `report.excerpt` string (with or without `[command: <name> exit=<code>]`
 * section headers) into a `failureSummary` object for backward-compatible rendering.
 */
export function parseFailureSummaryFromExcerpt(excerpt, { repoPath = null } = {}) {
  if (typeof excerpt !== "string" || excerpt.trim().length === 0) {
    return {
      failures: [],
      totalFailures: 0,
      commandCounts: {},
      fallbackExcerpt: "",
    };
  }

  const normalized = excerpt.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const sections = [];
  let current = null;
  const preamble = [];

  for (const line of lines) {
    const m = COMMAND_HEADER_RE.exec(line);
    if (m) {
      if (current) {
        sections.push({
          name: current.name,
          exitCode: current.exitCode,
          output: current.lines.join("\n").trim(),
        });
      }
      current = {
        name: m[1].trim(),
        exitCode: m[2].trim(),
        lines: [],
      };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }

  if (current) {
    sections.push({
      name: current.name,
      exitCode: current.exitCode,
      output: current.lines.join("\n").trim(),
    });
  }

  if (sections.length === 0) {
    return buildFailureSummary(
      [{ name: "unknown", exitCode: null, output: normalized }],
      { repoPath }
    );
  }

  const preambleText = preamble.join("\n").trim();
  if (preambleText) {
    sections.unshift({ name: "unknown", exitCode: null, output: preambleText });
  }

  return buildFailureSummary(sections, { repoPath });
}
