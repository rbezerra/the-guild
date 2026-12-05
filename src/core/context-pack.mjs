import fs from "node:fs";
import path from "node:path";
import { redact } from "./redactor.mjs";
import { spawnProcess } from "./process.mjs";
import { computeStringSha256, writeArtifact } from "./store.mjs";

export const MAX_CONTEXT_PACK_BYTES = 65536;
export const MAX_ISSUE_SNAPSHOT_BYTES = 49152; // 48 KB, leaving >= 16 KB for metadata
export const MAX_INLINE_CONTEXT_FILE_BYTES = 16384; // 16 KB
export const MAX_TREE_ENTRIES = 200;
export const NON_MARKDOWN_PREVIEW_LINES = 64;

export const DEFAULT_EXCLUDED_TREE_DIRS = Object.freeze([
  // VCS & Guild runtime
  ".git",
  "quests",
  ".runtime",
  // JavaScript / TypeScript / Node
  "node_modules",
  "dist",
  ".next",
  ".nuxt",
  "coverage",
  // General / JVM / Rust / Go / PHP
  "build",
  "target",
  "vendor",
  ".gradle",
  // Python
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  // Elixir (preserved for backward compatibility)
  "_build",
  "deps",
]);

const MARKDOWN_EXT_RE = /\.(md|markdown|mdx)$/i;

/**
 * Truncates a UTF-8 string cleanly at character boundaries so its byte length
 * (including an optional suffix) does not exceed `maxBytes`.
 */
function truncateUtf8ToBytes(str, maxBytes, suffix = "") {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(str, "utf8") <= maxBytes) {
    return str;
  }

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes >= maxBytes) {
    return sliceUtf8Bytes(suffix, maxBytes);
  }

  const targetBytes = maxBytes - suffixBytes;
  return sliceUtf8Bytes(str, targetBytes) + suffix;
}

function sliceUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0) {
    return "";
  }
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) {
    return str;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Extracts `#`..`###` Markdown headings with 1-based line numbers while
 * ignoring headings/comments inside ``` or ~~~ fenced code blocks.
 *
 * @param {string} markdown
 * @returns {Array<{ level: number, title: string, line: number }>}
 */
export function extractMarkdownToc(markdown) {
  if (typeof markdown !== "string" || markdown.length === 0) {
    return [];
  }

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const toc = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (inFence) {
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      if (marker[0] === "~" || !info.includes("`")) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
    }

    const headingMatch = line.match(/^[ ]{0,3}(#{1,3})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
    if (headingMatch) {
      const title = headingMatch[2].trim();
      if (title.length > 0) {
        toc.push({
          level: headingMatch[1].length,
          title,
          line: i + 1,
        });
      }
    }
  }

  return toc;
}

function chooseFence(content) {
  const matches = content.match(/`{3,}/g);
  let maxLen = 2;
  if (matches) {
    for (const m of matches) {
      if (m.length > maxLen) {
        maxLen = m.length;
      }
    }
  }
  return "`".repeat(Math.max(3, maxLen + 1));
}

function formatIssueLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) {
    return "none";
  }
  const names = labels
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter((name) => typeof name === "string" && name.trim().length > 0);
  return names.length > 0 ? names.join(", ") : "none";
}

function buildIssueSnapshotSection(issueSnapshot) {
  const number = issueSnapshot?.number ?? "?";
  const title = typeof issueSnapshot?.title === "string" ? issueSnapshot.title : "";
  const state = typeof issueSnapshot?.state === "string" ? issueSnapshot.state : "unknown";
  const url = typeof issueSnapshot?.url === "string" ? issueSnapshot.url : "";
  const labels = formatIssueLabels(issueSnapshot?.labels);
  const body =
    typeof issueSnapshot?.body === "string"
      ? issueSnapshot.body.replace(/\r\n/g, "\n").trim()
      : "";

  const lines = [
    "# Context Pack",
    "",
    "## 1. Issue Snapshot",
    `- **Issue:** #${number}${title ? ` — ${title}` : ""}`,
    `- **State:** ${state}`,
    `- **Labels:** ${labels}`,
  ];
  if (url) {
    lines.push(`- **URL:** ${url}`);
  }
  lines.push("");
  if (body) {
    lines.push(body);
  } else {
    lines.push("_(empty issue body)_");
  }

  const raw = lines.join("\n");
  return truncateUtf8ToBytes(
    raw,
    MAX_ISSUE_SNAPSHOT_BYTES,
    "\n\n...[issue snapshot truncated to preserve 16 KB metadata budget]"
  );
}

async function collectGitLogSection(repoPath, secretValues, warnings) {
  const header = "## 2. Recent Commits (`git log --oneline -10`)";
  try {
    const result = await spawnProcess({
      command: "git",
      args: ["--no-pager", "log", "--oneline", "-10"],
      cwd: repoPath,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
      timeoutMs: 10000,
      secretValues,
    });

    if (result.timedOut) {
      warnings.push("git log --oneline -10 timed out.");
      return `${header}\n\n_(git log timed out)_`;
    }

    if (result.exitCode !== 0) {
      const detail = (result.stderrText || "").trim();
      warnings.push(
        `git log --oneline -10 exited with code ${result.exitCode}${detail ? `: ${detail}` : ""}`
      );
      return `${header}\n\n_(git commit history unavailable)_`;
    }

    const logText = (result.stdoutText || "").replace(/\r\n/g, "\n").trim();
    if (!logText) {
      return `${header}\n\n_(no commits yet)_`;
    }

    const fence = chooseFence(logText);
    return `${header}\n\n${fence}text\n${logText}\n${fence}`;
  } catch (err) {
    warnings.push(`git log --oneline -10 failed: ${err?.message || String(err)}`);
    return `${header}\n\n_(git commit history unavailable)_`;
  }
}

function normalizeExcludeDirEntry(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  // Reject absolute paths (POSIX/UNC) and Windows drive prefixes instead of stripping leading slashes
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  const rawSegments = trimmed.replace(/\\/g, "/").split("/");
  // Reject '..' path traversal segments per segment (so names like 'cache..v2' remain valid)
  if (rawSegments.some((seg) => seg === "..")) {
    return null;
  }
  // Strip leading './', internal '/./', repeated '/', and trailing '/' via segment filtering
  const segments = rawSegments.filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0) {
    return null;
  }
  return segments.join("/");
}

function buildExcludedDirMatcher(extraDirs = []) {
  const excludedNames = new Set(DEFAULT_EXCLUDED_TREE_DIRS);
  const excludedRelPaths = new Set();

  if (Array.isArray(extraDirs)) {
    for (const raw of extraDirs) {
      const normalized = normalizeExcludeDirEntry(raw);
      if (!normalized) {
        continue;
      }
      if (normalized.includes("/")) {
        excludedRelPaths.add(normalized);
      } else {
        excludedNames.add(normalized);
      }
    }
  }

  return (dirName, relPath) => excludedNames.has(dirName) || excludedRelPaths.has(relPath);
}

function collectBoundedFileTree(repoPath, warnings, extraExcludeDirs = []) {
  const isExcludedDir = buildExcludedDirMatcher(extraExcludeDirs);
  const entries = [];
  let truncated = false;

  function walk(absDir, relDir) {
    if (entries.length >= MAX_TREE_ENTRIES) {
      truncated = true;
      return;
    }

    let dirEntries;
    try {
      dirEntries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      warnings.push(`Unable to read directory ${relDir || "."}: ${err?.message || String(err)}`);
      return;
    }

    dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of dirEntries) {
      if (entries.length >= MAX_TREE_ENTRIES) {
        truncated = true;
        return;
      }

      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory() && isExcludedDir(entry.name, relPath)) {
        continue;
      }

      const absPath = path.join(absDir, entry.name);

      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else {
        entries.push(relPath);
      }
    }
  }

  walk(repoPath, "");

  const header = "## 3. Repository File Tree";
  if (entries.length === 0) {
    return `${header}\n\n_(no files found)_`;
  }

  const lines = [header, "", "```text", ...entries];
  if (truncated) {
    lines.push(`... (truncated at ${MAX_TREE_ENTRIES} entries)`);
  }
  lines.push("```");
  return lines.join("\n");
}

function formatContextFileEntry(repoPath, relFile, warnings) {
  const normalizedRel = String(relFile).replace(/\\/g, "/");
  const absRepo = path.resolve(repoPath);
  const absTarget = path.resolve(absRepo, relFile);
  const relCheck = path.relative(absRepo, absTarget);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    warnings.push(`Skipped context file outside repository root: ${normalizedRel}`);
    return null;
  }

  let stat;
  try {
    const realRepo = fs.realpathSync(absRepo);
    const realTarget = fs.realpathSync(absTarget);
    const realRel = path.relative(realRepo, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      warnings.push(`Skipped symlinked context file outside repository root: ${normalizedRel}`);
      return null;
    }
    stat = fs.statSync(realTarget);
  } catch {
    warnings.push(`Missing optional context file: ${normalizedRel}`);
    return null;
  }

  if (!stat.isFile()) {
    warnings.push(`Context file is not a regular file: ${normalizedRel}`);
    return null;
  }

  const rawBuf = fs.readFileSync(absTarget);
  const byteSize = rawBuf.byteLength;
  const content = rawBuf.toString("utf8").replace(/\r\n/g, "\n");

  if (byteSize <= MAX_INLINE_CONTEXT_FILE_BYTES) {
    const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
    const fence = chooseFence(trimmed);
    const ext = path.extname(normalizedRel).slice(1).toLowerCase();
    const lang = /^[a-z0-9_-]+$/.test(ext) ? ext : "";
    return `### ${normalizedRel} (${byteSize} bytes)\n\n${fence}${lang}\n${trimmed}\n${fence}`;
  }

  if (MARKDOWN_EXT_RE.test(normalizedRel)) {
    const toc = extractMarkdownToc(content);
    const lines = [
      `### ${normalizedRel} (${byteSize} bytes — Markdown TOC, > ${MAX_INLINE_CONTEXT_FILE_BYTES} bytes)`,
      "",
    ];
    if (toc.length === 0) {
      lines.push("_(no #..### headings found)_");
    } else {
      for (const item of toc) {
        lines.push(`- L${item.line}: ${"#".repeat(item.level)} ${item.title}`);
      }
    }
    return lines.join("\n");
  }

  const allLines = content.split("\n");
  const preview = allLines.slice(0, NON_MARKDOWN_PREVIEW_LINES).join("\n");
  const fence = chooseFence(preview);
  return [
    `### ${normalizedRel} (${byteSize} bytes — preview first ${NON_MARKDOWN_PREVIEW_LINES} of ${allLines.length} lines, > ${MAX_INLINE_CONTEXT_FILE_BYTES} bytes)`,
    "",
    `${fence}text`,
    preview,
    fence,
  ].join("\n");
}

function appendWithinBudget(current, addition, maxBytes) {
  if (!addition) {
    return { text: current, truncated: false };
  }
  const separator = current.length > 0 ? "\n\n" : "";
  const candidate = current + separator + addition;
  if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
    return { text: candidate, truncated: false };
  }

  const currentBytes = Buffer.byteLength(current, "utf8");
  const sepBytes = Buffer.byteLength(separator, "utf8");
  const remaining = maxBytes - currentBytes - sepBytes;
  if (remaining < 64) {
    return { text: current, truncated: true };
  }

  const marker = "\n...[truncated due to 65536-byte cap]";
  const clipped = truncateUtf8ToBytes(addition, remaining, marker);
  if (!clipped) {
    return { text: current, truncated: true };
  }
  return { text: current + separator + clipped, truncated: true };
}

/**
 * Generates or refreshes `artifacts/context-pack.md` inside `questDir` under a strict
 * 65536-byte cap, redacting secrets and writing only when SHA-256 changes.
 *
 * @param {string} questDir
 * @param {string} repoPath
 * @param {object} manifest
 * @param {object} issueSnapshot
 * @param {string[]} [secretValues]
 * @returns {Promise<{ path: "artifacts/context-pack.md", absPath: string, sha256: string, updated: boolean, warnings: string[] }>}
 */
export async function ensureFreshContextPack(
  questDir,
  repoPath,
  manifest,
  issueSnapshot,
  secretValues = []
) {
  const warnings = [];
  const relPath = "artifacts/context-pack.md";
  const absPath = path.join(questDir, "artifacts", "context-pack.md");

  // Priority 1: Issue snapshot (if > 48 KB alone, truncated to leave >= 16 KB for metadata)
  let output = buildIssueSnapshotSection(issueSnapshot);

  // Priority 2: Recent git log
  const gitLogSection = await collectGitLogSection(repoPath, secretValues, warnings);
  let budgetState = appendWithinBudget(output, gitLogSection, MAX_CONTEXT_PACK_BYTES);
  output = budgetState.text;

  // Priority 3: Bounded repo file tree (max 200 entries)
  if (!budgetState.truncated) {
    const treeSection = collectBoundedFileTree(repoPath, warnings, manifest?.contextExcludeDirs);
    budgetState = appendWithinBudget(output, treeSection, MAX_CONTEXT_PACK_BYTES);
    output = budgetState.text;
  }

  // Priority 4: manifest.contextFiles within remaining budget
  const contextFiles = Array.isArray(manifest?.contextFiles) ? manifest.contextFiles : [];
  if (!budgetState.truncated && contextFiles.length > 0) {
    const contextHeader = "## 4. Context Files";
    const seen = new Set();
    const blocks = [];
    for (const rawFile of contextFiles) {
      if (typeof rawFile !== "string" || rawFile.trim().length === 0) {
        continue;
      }
      const key = rawFile.replace(/\\/g, "/");
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const block = formatContextFileEntry(repoPath, rawFile, warnings);
      if (block) {
        blocks.push(block);
      }
    }

    if (blocks.length > 0) {
      const firstBlockWithHeader = `${contextHeader}\n\n${blocks[0]}`;
      budgetState = appendWithinBudget(output, firstBlockWithHeader, MAX_CONTEXT_PACK_BYTES);
      output = budgetState.text;

      for (let i = 1; i < blocks.length; i += 1) {
        if (budgetState.truncated) {
          break;
        }
        budgetState = appendWithinBudget(output, blocks[i], MAX_CONTEXT_PACK_BYTES);
        output = budgetState.text;
      }
    }
  }

  let redacted = redact(output.replace(/\r\n/g, "\n"), secretValues).replace(/\r\n/g, "\n");
  if (!redacted.endsWith("\n")) {
    const withNewline = `${redacted}\n`;
    if (Buffer.byteLength(withNewline, "utf8") <= MAX_CONTEXT_PACK_BYTES) {
      redacted = withNewline;
    }
  }
  if (Buffer.byteLength(redacted, "utf8") > MAX_CONTEXT_PACK_BYTES) {
    redacted = truncateUtf8ToBytes(
      redacted,
      MAX_CONTEXT_PACK_BYTES,
      "\n...[truncated due to 65536-byte cap]\n"
    );
  }

  const sha256 = computeStringSha256(redacted);

  if (fs.existsSync(absPath)) {
    const existing = fs.readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");
    if (computeStringSha256(existing) === sha256) {
      return {
        path: relPath,
        absPath,
        sha256,
        updated: false,
        warnings,
      };
    }
  }

  const written = await writeArtifact(questDir, relPath, redacted);
  return {
    path: relPath,
    absPath: written.absPath ?? absPath,
    sha256: written.sha256 ?? sha256,
    updated: true,
    warnings,
  };
}
