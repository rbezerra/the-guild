import { sanitizeHttpUrl } from "./viewmodel.js";

const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const BLANK_LINE_RE = /^[ \t]*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
const HR_RE = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?/;
const UNORDERED_LIST_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d{1,9})([.)])[ \t]+(.*)$/;
const TASK_PREFIX_RE = /^\[( |x|X)\][ \t]+(.*)$/;
const TABLE_DELIM_CELL_RE = /^:?-{1,}:?$/;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
const WHITESPACE_CHAR_RE = /[ \t\n]/;
const ASCII_PUNCTUATION = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

/**
 * Returns true when an artifact should be rendered as formatted Markdown.
 */
export function isMarkdownArtifact(relPath, contentType = "") {
  if (/\.md$/i.test(String(relPath || "").trim())) {
    return true;
  }
  return String(contentType || "").trim().toLowerCase().startsWith("text/markdown");
}

/**
 * Validates Markdown link/image URLs strictly to `http:` or `https:`,
 * stripping optional enclosing angle brackets and rejecting ASCII control chars.
 */
export function sanitizeMarkdownUrl(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  let candidate = raw.trim();
  if (!candidate) {
    return "";
  }
  if (candidate.startsWith("<") && candidate.endsWith(">")) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate || ASCII_CONTROL_RE.test(candidate)) {
    return "";
  }
  return sanitizeHttpUrl(candidate);
}

function isEscapedAt(str, idx) {
  let backslashes = 0;
  let j = idx - 1;
  while (j >= 0 && str[j] === "\\") {
    backslashes += 1;
    j -= 1;
  }
  return backslashes % 2 === 1;
}

function countIndent(rawIndent) {
  let col = 0;
  for (let i = 0; i < rawIndent.length; i += 1) {
    col += rawIndent[i] === "\t" ? 2 : 1;
  }
  return col;
}

function lineIndent(line) {
  let col = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") {
      col += 1;
    } else if (line[i] === "\t") {
      col += 2;
    } else {
      break;
    }
  }
  return col;
}

function stripIndentColumns(line, cols) {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < cols) {
    if (line[idx] === " ") {
      removed += 1;
      idx += 1;
    } else if (line[idx] === "\t") {
      removed += 2;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function findMatchingBackticks(str, startIdx, tickLen) {
  let i = startIdx;
  while (i < str.length) {
    if (str[i] === "`") {
      let runEnd = i;
      while (runEnd < str.length && str[runEnd] === "`") {
        runEnd += 1;
      }
      if (runEnd - i === tickLen) {
        return i;
      }
      i = runEnd;
    } else {
      i += 1;
    }
  }
  return -1;
}

function parseFenceOpen(line) {
  const m = line.match(FENCE_OPEN_RE);
  if (!m) {
    return null;
  }
  const fence = m[1];
  const info = m[2];
  const char = fence[0];
  if (char === "`" && info.includes("`")) {
    return null;
  }
  const trimmedInfo = info.trim();
  const lang = trimmedInfo ? trimmedInfo.split(/[ \t]+/, 1)[0] : "";
  return { char, len: fence.length, lang };
}

function isFenceClose(line, char, minLen) {
  const m = line.match(FENCE_CLOSE_RE);
  return Boolean(m && m[1][0] === char && m[1].length >= minLen);
}

function parseAtxHeading(line) {
  const m = line.match(ATX_HEADING_RE);
  if (!m) {
    return null;
  }
  let raw = (m[2] ?? "").trim();
  if (/^#+$/.test(raw)) {
    raw = "";
  } else {
    raw = raw.replace(/[ \t]+#+$/, "").trim();
  }
  return { level: m[1].length, text: raw };
}

function splitTableRow(line) {
  let s = line.trim();
  if (!s) {
    return [];
  }
  if (s.startsWith("|")) {
    s = s.slice(1);
  }
  if (s.length > 0 && s.endsWith("|") && !isEscapedAt(s, s.length - 1)) {
    s = s.slice(0, -1);
  }

  const cells = [];
  let current = "";
  const noCloserTicks = new Set();
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length) {
      if (s[i + 1] === "|") {
        current += "|";
        i += 2;
        continue;
      }
      if (s[i + 1] === "\\") {
        current += "\\\\";
        i += 2;
        continue;
      }
    }
    if (ch === "`") {
      let runEnd = i;
      while (runEnd < s.length && s[runEnd] === "`") {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      if (!noCloserTicks.has(tickLen)) {
        const closeIdx = findMatchingBackticks(s, runEnd, tickLen);
        if (closeIdx !== -1) {
          current += s.slice(i, closeIdx + tickLen);
          i = closeIdx + tickLen;
          continue;
        }
        noCloserTicks.add(tickLen);
      }
      current += s.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line) {
  if (!line || !line.includes("|")) {
    return null;
  }
  const cells = splitTableRow(line);
  if (cells.length === 0) {
    return null;
  }
  const alignments = [];
  for (const cell of cells) {
    if (!TABLE_DELIM_CELL_RE.test(cell)) {
      return null;
    }
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (left) {
      alignments.push("left");
    } else if (right) {
      alignments.push("right");
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function matchTableHeader(lines, i) {
  if (i + 1 >= lines.length) {
    return null;
  }
  const headerLine = lines[i];
  const delimLine = lines[i + 1];
  if (!headerLine.includes("|")) {
    return null;
  }
  const alignments = parseTableDelimiter(delimLine);
  if (!alignments) {
    return null;
  }
  const headerCells = splitTableRow(headerLine);
  if (headerCells.length !== alignments.length || headerCells.length === 0) {
    return null;
  }
  return { alignments, headerCells };
}

function matchListItem(line) {
  if (HR_RE.test(line)) {
    return null;
  }
  const uMatch = line.match(UNORDERED_LIST_RE);
  if (uMatch) {
    const indent = countIndent(uMatch[1]);
    return {
      ordered: false,
      marker: uMatch[2],
      start: 1,
      indent,
      contentIndent: indent + 2,
      text: uMatch[3],
    };
  }
  const oMatch = line.match(ORDERED_LIST_RE);
  if (oMatch) {
    const indent = countIndent(oMatch[1]);
    return {
      ordered: true,
      marker: oMatch[3],
      start: Number.parseInt(oMatch[2], 10),
      indent,
      contentIndent: indent + oMatch[2].length + 2,
      text: oMatch[4],
    };
  }
  return null;
}

function isParagraphInterrupt(lines, j) {
  const line = lines[j];
  if (BLANK_LINE_RE.test(line)) return true;
  if (parseFenceOpen(line)) return true;
  if (parseAtxHeading(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (matchTableHeader(lines, j)) return true;
  if (matchListItem(line)) return true;
  return false;
}

function pushText(nodes, value) {
  if (!value) {
    return;
  }
  const prev = nodes[nodes.length - 1];
  if (prev && prev.type === "text") {
    prev.value += value;
  } else {
    nodes.push({ type: "text", value });
  }
}

function unescapeAsciiPunctuation(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\\" && i + 1 < raw.length && ASCII_PUNCTUATION.has(raw[i + 1])) {
      out += raw[i + 1];
      i += 2;
    } else {
      out += raw[i];
      i += 1;
    }
  }
  return out;
}

function buildBracketLinkMap(text, noCloser) {
  const map = new Map();
  if (text.indexOf("](") === -1) {
    return map;
  }
  const openStack = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "`") {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const key = `code:${tickLen}`;
      if (!noCloser.has(key)) {
        const closeTick = findMatchingBackticks(text, runEnd, tickLen);
        if (closeTick !== -1) {
          i = closeTick + tickLen;
          continue;
        }
        noCloser.add(key);
      }
      i = runEnd;
      continue;
    }
    if (ch === "[") {
      openStack.push(i);
    } else if (ch === "]") {
      if (openStack.length > 0) {
        const openIdx = openStack.pop();
        if (text[i + 1] === "(") {
          map.set(openIdx, i);
        }
      }
    }
    i += 1;
  }
  return map;
}

function parseLinkDestination(text, openParenIdx) {
  if (text[openParenIdx] !== "(") {
    return { failed: true, scanned: 1 };
  }
  let i = openParenIdx + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) {
    i += 1;
  }
  if (i >= text.length) {
    return { failed: true, scanned: i - openParenIdx };
  }

  let url = "";
  if (text[i] === "<") {
    i += 1;
    while (i < text.length && text[i] !== ">") {
      if (text[i] === "\n" || text[i] === "<") {
        return { failed: true, scanned: i - openParenIdx };
      }
      if (text[i] === "\\" && i + 1 < text.length && ASCII_PUNCTUATION.has(text[i + 1])) {
        url += text[i + 1];
        i += 2;
      } else {
        url += text[i];
        i += 1;
      }
    }
    if (i >= text.length || text[i] !== ">") {
      return { failed: true, scanned: i - openParenIdx };
    }
    i += 1;
  } else {
    let parenDepth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\n") {
        break;
      }
      if (ch === "\\" && i + 1 < text.length && ASCII_PUNCTUATION.has(text[i + 1])) {
        url += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        if (parenDepth > 32) {
          return { failed: true, scanned: i - openParenIdx };
        }
        url += ch;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          break;
        }
        parenDepth -= 1;
        url += ch;
        i += 1;
        continue;
      }
      url += ch;
      i += 1;
    }
  }

  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) {
    i += 1;
  }

  let title = "";
  if (i < text.length && (text[i] === '"' || text[i] === "'" || text[i] === "(")) {
    const closeChar = text[i] === "(" ? ")" : text[i];
    i += 1;
    while (i < text.length && text[i] !== closeChar) {
      if (text[i] === "\\" && i + 1 < text.length && ASCII_PUNCTUATION.has(text[i + 1])) {
        title += text[i + 1];
        i += 2;
      } else {
        title += text[i];
        i += 1;
      }
    }
    if (i >= text.length || text[i] !== closeChar) {
      return { failed: true, scanned: i - openParenIdx };
    }
    i += 1;
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) {
      i += 1;
    }
  }

  if (i >= text.length || text[i] !== ")") {
    return { failed: true, scanned: i - openParenIdx };
  }
  return { failed: false, url, title, endIdx: i + 1 };
}

function findEmphasisCloser(text, startIdx, delim, wordBoundary, noCloser) {
  const ch = delim[0];
  const dLen = delim.length;
  let i = startIdx;

  while (i < text.length) {
    const c = text[i];
    if (c === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (c === "`") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "`") {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const key = `code:${tickLen}`;
      if (!noCloser.has(key)) {
        const closeTick = findMatchingBackticks(text, runEnd, tickLen);
        if (closeTick !== -1) {
          i = closeTick + tickLen;
          continue;
        }
        noCloser.add(key);
      }
      i = runEnd;
      continue;
    }
    if (c === ch) {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === ch) {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      const canMatchRun = dLen === 1 ? runLen === 1 || runLen >= 3 : runLen >= dLen;
      if (canMatchRun) {
        const closePos = runEnd - dLen;
        const prevChar = closePos > 0 ? text[closePos - 1] : "";
        const nextChar = runEnd < text.length ? text[runEnd] : "";
        const hasContent = closePos > startIdx;
        const notPrecededBySpace = !WHITESPACE_CHAR_RE.test(prevChar);
        const boundaryOk = !wordBoundary || !nextChar || !ASCII_ALNUM_RE.test(nextChar);
        if (hasContent && notPrecededBySpace && boundaryOk) {
          return closePos;
        }
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parseInlines(text, depth, inLink = false) {
  if (!text) {
    return [];
  }
  if (depth <= 0) {
    return [{ type: "text", value: text }];
  }

  const nodes = [];
  const noCloser = new Set();
  const bracketLinks = buildBracketLinkMap(text, noCloser);
  let linkScanBudget = Math.max(256, text.length * 2);
  let pos = 0;

  while (pos < text.length) {
    const ch = text[pos];

    // 1. Backslash escape or backslash hard break
    if (ch === "\\" && pos + 1 < text.length) {
      const next = text[pos + 1];
      if (next === "\n") {
        nodes.push({ type: "break" });
        pos += 2;
        while (pos < text.length && text[pos] === " ") {
          pos += 1;
        }
        continue;
      }
      if (ASCII_PUNCTUATION.has(next)) {
        pushText(nodes, next);
        pos += 2;
        continue;
      }
    }

    // 2. Trailing two+ spaces hard break or soft newline
    if (ch === " ") {
      let spaceEnd = pos;
      while (spaceEnd < text.length && text[spaceEnd] === " ") {
        spaceEnd += 1;
      }
      if (spaceEnd < text.length && text[spaceEnd] === "\n") {
        if (spaceEnd - pos >= 2) {
          nodes.push({ type: "break" });
        } else {
          pushText(nodes, " ");
        }
        pos = spaceEnd + 1;
        while (pos < text.length && text[pos] === " ") {
          pos += 1;
        }
        continue;
      }
    }
    if (ch === "\n") {
      pushText(nodes, " ");
      pos += 1;
      while (pos < text.length && text[pos] === " ") {
        pos += 1;
      }
      continue;
    }

    // 3. Inline code span
    if (ch === "`") {
      let runEnd = pos;
      while (runEnd < text.length && text[runEnd] === "`") {
        runEnd += 1;
      }
      const tickLen = runEnd - pos;
      const key = `code:${tickLen}`;
      if (!noCloser.has(key)) {
        const closeIdx = findMatchingBackticks(text, runEnd, tickLen);
        if (closeIdx !== -1) {
          let codeVal = text.slice(runEnd, closeIdx).replace(/\n/g, " ");
          if (
            codeVal.length >= 2 &&
            codeVal.startsWith(" ") &&
            codeVal.endsWith(" ") &&
            codeVal.trim().length > 0
          ) {
            codeVal = codeVal.slice(1, -1);
          }
          nodes.push({ type: "code", value: codeVal });
          pos = closeIdx + tickLen;
          continue;
        }
        noCloser.add(key);
      }
      pushText(nodes, text.slice(pos, runEnd));
      pos = runEnd;
      continue;
    }

    // 4. Image ![alt](url) -> CSP-safe fallback node (never emits <img>)
    if (ch === "!" && text[pos + 1] === "[" && bracketLinks.has(pos + 1) && !noCloser.has("(")) {
      const closeBracket = bracketLinks.get(pos + 1);
      const dest = parseLinkDestination(text, closeBracket + 1);
      if (dest && !dest.failed) {
        const alt = unescapeAsciiPunctuation(text.slice(pos + 2, closeBracket)).trim();
        const href = sanitizeMarkdownUrl(dest.url);
        nodes.push({ type: "image", alt, href });
        pos = dest.endIdx;
        continue;
      }
      if (dest?.failed) {
        linkScanBudget -= dest.scanned;
      }
      if (linkScanBudget <= 0 || text.indexOf(")", closeBracket + 1) === -1) {
        noCloser.add("(");
      }
    }

    // 5. Link [label](url "title")
    if (ch === "[" && bracketLinks.has(pos) && !noCloser.has("(")) {
      const closeBracket = bracketLinks.get(pos);
      const dest = parseLinkDestination(text, closeBracket + 1);
      if (dest && !dest.failed) {
        const rawLabel = text.slice(pos + 1, closeBracket);
        const safeHref = sanitizeMarkdownUrl(dest.url);
        const labelChildren = parseInlines(rawLabel, depth - 1, true);
        if (!inLink && safeHref) {
          nodes.push({
            type: "link",
            href: safeHref,
            title: dest.title,
            children: labelChildren,
          });
        } else {
          for (const child of labelChildren) {
            if (child.type === "text") {
              pushText(nodes, child.value);
            } else {
              nodes.push(child);
            }
          }
        }
        pos = dest.endIdx;
        continue;
      }
      if (dest?.failed) {
        linkScanBudget -= dest.scanned;
      }
      if (linkScanBudget <= 0 || text.indexOf(")", closeBracket + 1) === -1) {
        noCloser.add("(");
      }
    }

    // 6. Autolink <http://...> or <https://...>
    if (ch === "<" && !noCloser.has("<")) {
      let j = pos + 1;
      while (j < text.length && text[j] !== ">" && text[j] !== "<" && !WHITESPACE_CHAR_RE.test(text[j])) {
        j += 1;
      }
      if (j >= text.length) {
        noCloser.add("<");
      } else if (text[j] === ">") {
        const rawInner = text.slice(pos + 1, j);
        if (/^https?:\/\//i.test(rawInner)) {
          const safeHref = sanitizeMarkdownUrl(rawInner);
          if (safeHref) {
            if (!inLink) {
              nodes.push({
                type: "link",
                href: safeHref,
                title: "",
                children: [{ type: "text", value: safeHref }],
              });
            } else {
              pushText(nodes, text.slice(pos, j + 1));
            }
            pos = j + 1;
            continue;
          }
        }
      }
    }

    // 7. Bold-italic ***...***
    if (
      ch === "*" &&
      text[pos + 1] === "*" &&
      text[pos + 2] === "*" &&
      !noCloser.has("***") &&
      pos + 3 < text.length &&
      !WHITESPACE_CHAR_RE.test(text[pos + 3])
    ) {
      const closePos = findEmphasisCloser(text, pos + 3, "***", false, noCloser);
      if (closePos !== -1) {
        const inner = parseInlines(text.slice(pos + 3, closePos), depth - 1, inLink);
        nodes.push({ type: "strong", children: [{ type: "em", children: inner }] });
        pos = closePos + 3;
        continue;
      }
      noCloser.add("***");
    }

    // 8. Bold **...** or __...__
    if ((ch === "*" && text[pos + 1] === "*") || (ch === "_" && text[pos + 1] === "_")) {
      const delim = ch + ch;
      const wordBoundary = ch === "_";
      const prevChar = pos > 0 ? text[pos - 1] : "";
      const nextChar = pos + 2 < text.length ? text[pos + 2] : "";
      const canOpen =
        !noCloser.has(delim) &&
        Boolean(nextChar) &&
        !WHITESPACE_CHAR_RE.test(nextChar) &&
        (!wordBoundary || !prevChar || !ASCII_ALNUM_RE.test(prevChar));
      if (canOpen) {
        const closePos = findEmphasisCloser(text, pos + 2, delim, wordBoundary, noCloser);
        if (closePos !== -1) {
          const inner = parseInlines(text.slice(pos + 2, closePos), depth - 1, inLink);
          nodes.push({ type: "strong", children: inner });
          pos = closePos + 2;
          continue;
        }
        noCloser.add(delim);
      }
    }

    // 9. Strikethrough ~~...~~
    if (
      ch === "~" &&
      text[pos + 1] === "~" &&
      !noCloser.has("~~") &&
      pos + 2 < text.length &&
      !WHITESPACE_CHAR_RE.test(text[pos + 2])
    ) {
      const closePos = findEmphasisCloser(text, pos + 2, "~~", false, noCloser);
      if (closePos !== -1) {
        const inner = parseInlines(text.slice(pos + 2, closePos), depth - 1, inLink);
        nodes.push({ type: "del", children: inner });
        pos = closePos + 2;
        continue;
      }
      noCloser.add("~~");
    }

    // 10. Italic *...* or _..._
    if (ch === "*" || ch === "_") {
      const wordBoundary = ch === "_";
      const prevChar = pos > 0 ? text[pos - 1] : "";
      const nextChar = pos + 1 < text.length ? text[pos + 1] : "";
      const canOpen =
        !noCloser.has(ch) &&
        Boolean(nextChar) &&
        nextChar !== ch &&
        !WHITESPACE_CHAR_RE.test(nextChar) &&
        (!wordBoundary || !prevChar || !ASCII_ALNUM_RE.test(prevChar));
      if (canOpen) {
        const closePos = findEmphasisCloser(text, pos + 1, ch, wordBoundary, noCloser);
        if (closePos !== -1) {
          const inner = parseInlines(text.slice(pos + 1, closePos), depth - 1, inLink);
          nodes.push({ type: "em", children: inner });
          pos = closePos + 1;
          continue;
        }
        noCloser.add(ch);
      }
    }

    // Fallback: literal character
    pushText(nodes, ch);
    pos += 1;
  }

  return nodes;
}

function parseList(lines, startIndex, depth) {
  const first = matchListItem(lines[startIndex]);
  if (!first) {
    return null;
  }

  const ordered = first.ordered;
  const start = first.start;
  const marker = first.marker;
  const baseIndent = first.indent;
  const items = [];
  let i = startIndex;

  while (i < lines.length) {
    const itemMatch = matchListItem(lines[i]);
    if (
      !itemMatch ||
      itemMatch.indent !== baseIndent ||
      itemMatch.ordered !== ordered ||
      itemMatch.marker !== marker
    ) {
      break;
    }

    let firstLine = itemMatch.text;
    let checked = null;
    const taskMatch = firstLine.match(TASK_PREFIX_RE);
    if (taskMatch) {
      checked = taskMatch[1] !== " ";
      firstLine = taskMatch[2];
    }

    const itemLines = [firstLine];
    i += 1;

    while (i < lines.length) {
      if (BLANK_LINE_RE.test(lines[i])) {
        let nextNonBlank = i + 1;
        while (nextNonBlank < lines.length && BLANK_LINE_RE.test(lines[nextNonBlank])) {
          nextNonBlank += 1;
        }
        if (nextNonBlank >= lines.length) {
          i = nextNonBlank;
          break;
        }
        const nextLine = lines[nextNonBlank];
        const nextIndent = lineIndent(nextLine);
        if (nextIndent > baseIndent) {
          for (let b = i; b < nextNonBlank; b += 1) {
            itemLines.push("");
          }
          i = nextNonBlank;
          continue;
        }
        i = nextNonBlank;
        break;
      }

      const ind = lineIndent(lines[i]);
      if (ind > baseIndent) {
        itemLines.push(stripIndentColumns(lines[i], itemMatch.contentIndent));
        i += 1;
        continue;
      }

      break;
    }

    const children = parseBlocks(itemLines, depth - 1);
    items.push({ checked, children });
  }

  return {
    node: { type: "list", ordered, start, items },
    nextIndex: i,
  };
}

function parseBlocks(lines, depth) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return [];
  }

  if (depth <= 0) {
    const joined = lines.join("\n").trim();
    if (!joined) {
      return [];
    }
    return [{ type: "paragraph", children: [{ type: "text", value: joined }] }];
  }

  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. Blank line
    if (BLANK_LINE_RE.test(line)) {
      i += 1;
      continue;
    }

    // 2. Fenced code block
    const fence = parseFenceOpen(line);
    if (fence) {
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        if (isFenceClose(lines[i], fence.char, fence.len)) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({
        type: "code_block",
        lang: fence.lang,
        code: codeLines.join("\n"),
      });
      continue;
    }

    // 3. ATX heading
    const heading = parseAtxHeading(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading.level,
        children: parseInlines(heading.text, depth - 1, false),
      });
      i += 1;
      continue;
    }

    // 4. Horizontal rule (strictly before unordered list items)
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 5. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i])) {
        quoteLines.push(lines[i].replace(BLOCKQUOTE_RE, ""));
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        children: parseBlocks(quoteLines, depth - 1),
      });
      continue;
    }

    // 6. GFM pipe table
    const tableHeader = matchTableHeader(lines, i);
    if (tableHeader) {
      const { alignments, headerCells } = tableHeader;
      const colCount = alignments.length;
      const headers = headerCells.map((cell) => parseInlines(cell, depth - 1, false));
      const rows = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (
          BLANK_LINE_RE.test(rowLine) ||
          !rowLine.includes("|") ||
          parseFenceOpen(rowLine) ||
          parseAtxHeading(rowLine) ||
          HR_RE.test(rowLine) ||
          BLOCKQUOTE_RE.test(rowLine)
        ) {
          break;
        }
        const rawCells = splitTableRow(rowLine);
        const normalizedRow = [];
        for (let c = 0; c < colCount; c += 1) {
          normalizedRow.push(parseInlines(rawCells[c] ?? "", depth - 1, false));
        }
        rows.push(normalizedRow);
        i += 1;
      }
      blocks.push({
        type: "table",
        alignments,
        headers,
        rows,
      });
      continue;
    }

    // 7. Unordered / ordered list
    if (matchListItem(line)) {
      const parsedList = parseList(lines, i, depth);
      if (parsedList) {
        blocks.push(parsedList.node);
        i = parsedList.nextIndex;
        continue;
      }
    }

    // 8. Paragraph (with block-level interruption)
    const paraLines = [line];
    i += 1;
    while (i < lines.length && !isParagraphInterrupt(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const paraText = paraLines.join("\n").trim();
    if (paraText) {
      blocks.push({
        type: "paragraph",
        children: parseInlines(paraText, depth - 1, false),
      });
    }
  }

  return blocks;
}

/**
 * Parses Markdown text into a deterministic block/inline AST.
 */
export function parseMarkdown(source, { maxDepth = 16 } = {}) {
  if (typeof source !== "string" || source.length === 0) {
    return [];
  }
  const normalized = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const depthLimit = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : 16;
  return parseBlocks(normalized.split("\n"), depthLimit);
}

function appendInlineNodes(parent, nodes, doc, inLink) {
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        parent.appendChild(doc.createTextNode(node.value));
        break;
      case "code": {
        const codeEl = doc.createElement("code");
        codeEl.className = "md-inline-code";
        codeEl.textContent = node.value;
        parent.appendChild(codeEl);
        break;
      }
      case "strong": {
        const strongEl = doc.createElement("strong");
        appendInlineNodes(strongEl, node.children, doc, inLink);
        parent.appendChild(strongEl);
        break;
      }
      case "em": {
        const emEl = doc.createElement("em");
        appendInlineNodes(emEl, node.children, doc, inLink);
        parent.appendChild(emEl);
        break;
      }
      case "del": {
        const delEl = doc.createElement("del");
        appendInlineNodes(delEl, node.children, doc, inLink);
        parent.appendChild(delEl);
        break;
      }
      case "break":
        parent.appendChild(doc.createElement("br"));
        break;
      case "link": {
        const safeHref = sanitizeMarkdownUrl(node.href);
        if (!inLink && safeHref) {
          const aEl = doc.createElement("a");
          aEl.className = "md-link";
          aEl.setAttribute("href", safeHref);
          aEl.setAttribute("target", "_blank");
          aEl.setAttribute("rel", "noopener noreferrer");
          if (node.title) {
            aEl.setAttribute("title", node.title);
          }
          appendInlineNodes(aEl, node.children, doc, true);
          parent.appendChild(aEl);
        } else {
          appendInlineNodes(parent, node.children, doc, true);
        }
        break;
      }
      case "image": {
        const safeHref = sanitizeMarkdownUrl(node.href);
        const label = safeHref
          ? node.alt
            ? `[Image: ${node.alt}]`
            : "[Image]"
          : node.alt || "[Image]";
        if (!inLink && safeHref) {
          const aEl = doc.createElement("a");
          aEl.className = "md-link md-image-fallback";
          aEl.setAttribute("href", safeHref);
          aEl.setAttribute("target", "_blank");
          aEl.setAttribute("rel", "noopener noreferrer");
          aEl.textContent = label;
          parent.appendChild(aEl);
        } else {
          const spanEl = doc.createElement("span");
          spanEl.className = "md-image-fallback";
          spanEl.textContent = label;
          parent.appendChild(spanEl);
        }
        break;
      }
      default:
        break;
    }
  }
}

function appendBlockNodes(parent, blocks, doc) {
  for (const block of blocks) {
    switch (block.type) {
      case "heading": {
        const level = Math.min(6, Math.max(1, block.level || 1));
        const hEl = doc.createElement(`h${level}`);
        hEl.className = `md-h md-h${level}`;
        appendInlineNodes(hEl, block.children, doc, false);
        parent.appendChild(hEl);
        break;
      }
      case "paragraph": {
        const pEl = doc.createElement("p");
        pEl.className = "md-p";
        appendInlineNodes(pEl, block.children, doc, false);
        parent.appendChild(pEl);
        break;
      }
      case "code_block": {
        const wrap = doc.createElement("div");
        wrap.className = "md-code-wrap";
        if (block.lang) {
          const langEl = doc.createElement("div");
          langEl.className = "md-code-lang";
          langEl.textContent = block.lang;
          wrap.appendChild(langEl);
        }
        const preEl = doc.createElement("pre");
        preEl.className = "md-code-block";
        const codeEl = doc.createElement("code");
        codeEl.textContent = block.code;
        preEl.appendChild(codeEl);
        wrap.appendChild(preEl);
        parent.appendChild(wrap);
        break;
      }
      case "blockquote": {
        const bqEl = doc.createElement("blockquote");
        bqEl.className = "md-blockquote";
        appendBlockNodes(bqEl, block.children, doc);
        parent.appendChild(bqEl);
        break;
      }
      case "list": {
        const listEl = doc.createElement(block.ordered ? "ol" : "ul");
        listEl.className = block.ordered ? "md-list md-list-ordered" : "md-list md-list-unordered";
        if (block.ordered && Number.isInteger(block.start) && block.start !== 1) {
          listEl.setAttribute("start", String(block.start));
        }
        for (const item of block.items) {
          const liEl = doc.createElement("li");
          if (item.checked !== null) {
            liEl.className = "md-task-item";
            const lineEl = doc.createElement("div");
            lineEl.className = "md-task-line";
            const checkbox = doc.createElement("input");
            checkbox.setAttribute("type", "checkbox");
            checkbox.className = "md-task-checkbox";
            checkbox.disabled = true;
            checkbox.setAttribute("disabled", "");
            if (item.checked) {
              checkbox.checked = true;
              checkbox.setAttribute("checked", "");
            }
            const textSpan = doc.createElement("span");
            textSpan.className = "md-task-text";
            let restBlocks = item.children;
            if (item.children.length > 0 && item.children[0].type === "paragraph") {
              appendInlineNodes(textSpan, item.children[0].children, doc, false);
              restBlocks = item.children.slice(1);
            }
            lineEl.appendChild(checkbox);
            lineEl.appendChild(textSpan);
            liEl.appendChild(lineEl);
            if (restBlocks.length > 0) {
              appendBlockNodes(liEl, restBlocks, doc);
            }
          } else {
            liEl.className = "md-list-item";
            if (item.children.length === 1 && item.children[0].type === "paragraph") {
              appendInlineNodes(liEl, item.children[0].children, doc, false);
            } else if (
              item.children.length > 1 &&
              item.children[0].type === "paragraph" &&
              item.children[1].type === "list"
            ) {
              appendInlineNodes(liEl, item.children[0].children, doc, false);
              appendBlockNodes(liEl, item.children.slice(1), doc);
            } else {
              appendBlockNodes(liEl, item.children, doc);
            }
          }
          listEl.appendChild(liEl);
        }
        parent.appendChild(listEl);
        break;
      }
      case "table": {
        const wrap = doc.createElement("div");
        wrap.className = "md-table-wrap";
        const tableEl = doc.createElement("table");
        tableEl.className = "md-table";

        const thead = doc.createElement("thead");
        const headTr = doc.createElement("tr");
        for (let c = 0; c < block.headers.length; c += 1) {
          const th = doc.createElement("th");
          const align = block.alignments[c];
          if (align) {
            th.className = `md-align-${align}`;
          }
          appendInlineNodes(th, block.headers[c], doc, false);
          headTr.appendChild(th);
        }
        thead.appendChild(headTr);
        tableEl.appendChild(thead);

        const tbody = doc.createElement("tbody");
        for (const row of block.rows) {
          const tr = doc.createElement("tr");
          for (let c = 0; c < row.length; c += 1) {
            const td = doc.createElement("td");
            const align = block.alignments[c];
            if (align) {
              td.className = `md-align-${align}`;
            }
            appendInlineNodes(td, row[c], doc, false);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        tableEl.appendChild(tbody);
        wrap.appendChild(tableEl);
        parent.appendChild(wrap);
        break;
      }
      case "hr": {
        const hrEl = doc.createElement("hr");
        hrEl.className = "md-hr";
        parent.appendChild(hrEl);
        break;
      }
      default:
        break;
    }
  }
}

/**
 * Parses and renders Markdown into an XSS-safe, CSP-compliant DocumentFragment
 * using strictly DOM creation APIs (zero innerHTML / inline styles).
 */
export function renderMarkdownToFragment(source, doc = globalThis.document) {
  if (!doc || typeof doc.createDocumentFragment !== "function") {
    throw new TypeError("renderMarkdownToFragment requires a Document instance.");
  }
  const fragment = doc.createDocumentFragment();
  const blocks = parseMarkdown(source);
  if (blocks.length === 0) {
    return fragment;
  }
  appendBlockNodes(fragment, blocks, doc);
  return fragment;
}
