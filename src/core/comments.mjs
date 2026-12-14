import { collectSecretValues, redact } from "./redactor.mjs";
import { computeStringSha256, writeArtifact } from "./store.mjs";
import { addUsage, formatGold } from "./usage.mjs";

export const MAX_COMMENT_CHARS = 4000;
export const MAX_SUMMARY_EXCERPT_CHARS = 1200;
export const MAX_GAUNTLET_EXCERPT_CHARS = 500;
export const MAX_LISTED_FILES = 15;
export const MAX_LISTED_FINDINGS = 5;
export const MAX_LISTED_GOLD_TASKS = 5;

/**
 * Combines environment secrets (`collectSecretValues(env)`) with explicit caller secret values
 * into a deduplicated array.
 */
export function mergeSecretValues(secretValues = [], env = process.env) {
  const fromEnv = collectSecretValues(env);
  const extra = Array.isArray(secretValues) ? secretValues : [];
  return [...new Set([...fromEnv, ...extra])];
}

/**
 * Slices a string to at most `maxChars` UTF-16 code units without splitting
 * a UTF-16 surrogate pair.
 */
export function sliceCharsSafe(str, maxChars) {
  if (typeof str !== "string" || maxChars <= 0) {
    return "";
  }
  if (str.length <= maxChars) {
    return str;
  }
  let end = maxChars;
  if (end > 0) {
    const high = str.charCodeAt(end - 1);
    const low = str.charCodeAt(end);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
      end -= 1;
    }
  }
  return str.slice(0, end);
}

/**
 * Truncates `text` to at most `maxChars` characters, appending `suffix` when truncated
 * and keeping UTF-16 surrogate pairs intact.
 */
export function truncateText(text, maxChars, suffix = "\n…[truncated]") {
  const str = typeof text === "string" ? text : String(text ?? "");
  if (maxChars <= 0) {
    return "";
  }
  if (str.length <= maxChars) {
    return str;
  }
  if (suffix.length >= maxChars) {
    return sliceCharsSafe(suffix, maxChars);
  }
  return sliceCharsSafe(str, maxChars - suffix.length) + suffix;
}

/**
 * Computes a backtick fence strictly longer than any backtick run in `content`
 * (minimum 3 backticks) so untrusted prose or logs cannot break out of fenced blocks.
 */
export function chooseFence(content) {
  const text = typeof content === "string" ? content : String(content ?? "");
  const matches = text.match(/`{3,}/g);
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

/**
 * Normalizes a comment key into a path-traversal-safe filename stem containing
 * only `[A-Za-z0-9_-]`. Falls back to a deterministic SHA-256 prefix when empty.
 */
export function sanitizeCommentKey(key) {
  const raw = String(key ?? "");
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length > 0) {
    return cleaned;
  }
  return `comment-${computeStringSha256(raw).slice(0, 12)}`;
}

/**
 * Formats a positive finite duration in milliseconds (e.g. `450ms`, `12.4s`, `2m 5s`).
 * Returns `null` when duration is absent, zero, or non-finite.
 */
export function formatOptionalDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  if (durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  const totalSec = Math.round(durationMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
}

/**
 * Builds the trailing HTML idempotency marker for a quest comment.
 */
export function buildCommentMarker(questId, commentKey) {
  return `<!-- guild-comment: ${String(questId ?? "")}:${String(commentKey ?? "")} -->`;
}

/**
 * Formats a concise `- **Gold by Task:** ...` line when `taskBreakdown` has at least
 * two tasks with `totalTokens > 0`, sorted descending by `totalTokens` and capped at
 * `MAX_LISTED_GOLD_TASKS`.
 */
function formatGoldByTaskLine(taskBreakdown) {
  if (!taskBreakdown || typeof taskBreakdown !== "object" || Array.isArray(taskBreakdown)) {
    return null;
  }

  const entries = [];
  for (const [taskName, metrics] of Object.entries(taskBreakdown)) {
    const totalTokens = metrics?.totalTokens;
    if (Number.isFinite(totalTokens) && totalTokens > 0) {
      const cleanName = String(taskName).replace(/\s+/g, " ").trim();
      entries.push({
        taskName: cleanName || "task",
        totalTokens: Math.round(totalTokens),
        estimated: Boolean(metrics?.estimated),
      });
    }
  }

  if (entries.length < 2) {
    return null;
  }

  entries.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) {
      return b.totalTokens - a.totalTokens;
    }
    return a.taskName.localeCompare(b.taskName);
  });

  const listed = entries
    .slice(0, MAX_LISTED_GOLD_TASKS)
    .map(
      (entry) =>
        `${entry.taskName} (${formatGold(entry.totalTokens, { estimated: entry.estimated })})`
    );
  const extra =
    entries.length > MAX_LISTED_GOLD_TASKS ? entries.length - MAX_LISTED_GOLD_TASKS : 0;

  return `- **Gold by Task:** ${listed.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`;
}

/**
 * Appends a concise Guild metadata footer line and trailing HTML comment marker.
 */
export function appendMetadataFooter(body, { questId, commentKey, durationMs, usage } = {}) {
  const trimmed = String(body ?? "").replace(/\r\n/g, "\n").trimEnd();
  const dur = formatOptionalDuration(durationMs);
  const metaParts = [`Quest: \`${String(questId ?? "")}\``];
  if (dur) {
    metaParts.push(`Duration: ${dur}`);
  }
  if (Number.isFinite(usage?.totalTokens) && usage.totalTokens > 0) {
    metaParts.push(
      `Gold: ${formatGold(usage.totalTokens, { estimated: Boolean(usage.estimated) })}`
    );
  }
  const footer = `_${metaParts.join(" · ")}_`;
  const marker = buildCommentMarker(questId, commentKey);
  return `${trimmed}\n\n${footer}\n${marker}`;
}

/**
 * Ensures total comment length stays within `maxChars` (surrogate-pair-safe)
 * while always preserving the trailing HTML idempotency `marker` intact.
 */
export function boundCommentBody(redactedBody, marker = "", maxChars = MAX_COMMENT_CHARS) {
  const normalized = String(redactedBody ?? "").replace(/\r\n/g, "\n").trimEnd();
  const safeMarker = typeof marker === "string" ? marker.trim() : "";

  if (!safeMarker) {
    return truncateText(normalized, maxChars);
  }

  let core = normalized;
  if (core.endsWith(safeMarker)) {
    core = core.slice(0, core.length - safeMarker.length).trimEnd();
  }

  if (core.length === 0) {
    return sliceCharsSafe(safeMarker, maxChars);
  }

  const suffixWithMarker = `\n${safeMarker}`;
  if (core.length + suffixWithMarker.length <= maxChars) {
    return `${core}${suffixWithMarker}`;
  }

  const truncSuffix = `\n…[truncated]\n${safeMarker}`;
  if (truncSuffix.length >= maxChars) {
    return sliceCharsSafe(safeMarker, maxChars);
  }

  const available = maxChars - truncSuffix.length;
  const clipped = sliceCharsSafe(core, available).trimEnd();
  return `${clipped}${truncSuffix}`;
}

/**
 * Formats the consolidated Goldfish Council audit comment.
 */
export function formatGoldfishComment({
  questId,
  commentKey,
  specRevision = 1,
  lensResults = [],
  usage,
  durationMs,
} = {}) {
  const key = commentKey ?? `goldfish-rev${specRevision}`;
  const safeResults = Array.isArray(lensResults) ? lensResults : [];
  const hasLensGold = safeResults.some(
    (entry) => Number.isFinite(entry?.usage?.totalTokens) && entry.usage.totalTokens > 0
  );

  const totals = { BLOCKER: 0, MAJOR: 0, NIT: 0 };
  let summedLensUsage = null;
  const rows = [];

  for (const entry of safeResults) {
    const lens = String(entry?.lens ?? entry?.name ?? "unknown");
    const counts = entry?.counts ?? entry ?? {};
    const blocker = Number(counts.BLOCKER) || 0;
    const major = Number(counts.MAJOR) || 0;
    const nit = Number(counts.NIT) || 0;
    totals.BLOCKER += blocker;
    totals.MAJOR += major;
    totals.NIT += nit;

    if (entry?.usage) {
      summedLensUsage = addUsage(summedLensUsage, entry.usage);
    }

    if (hasLensGold) {
      const lensGold =
        Number.isFinite(entry?.usage?.totalTokens) && entry.usage.totalTokens > 0
          ? formatGold(entry.usage.totalTokens, { estimated: Boolean(entry.usage.estimated) })
          : "—";
      rows.push(`| ${lens} | ${blocker} | ${major} | ${nit} | ${lensGold} |`);
    } else {
      rows.push(`| ${lens} | ${blocker} | ${major} | ${nit} |`);
    }
  }

  const effectiveUsage =
    Number.isFinite(usage?.totalTokens) && usage.totalTokens > 0 ? usage : summedLensUsage;

  const tableLines = hasLensGold
    ? [
        "| Lens | BLOCKER | MAJOR | NIT | Gold |",
        "| :--- | :---: | :---: | :---: | :---: |",
        ...rows,
        `| **Total** | **${totals.BLOCKER}** | **${totals.MAJOR}** | **${totals.NIT}** | **${formatGold(
          effectiveUsage?.totalTokens ?? 0,
          { estimated: Boolean(effectiveUsage?.estimated) }
        )}** |`,
      ]
    : [
        "| Lens | BLOCKER | MAJOR | NIT |",
        "| :--- | :---: | :---: | :---: |",
        ...rows,
        `| **Total** | **${totals.BLOCKER}** | **${totals.MAJOR}** | **${totals.NIT}** |`,
      ];

  const lines = [
    `### ⚖️🐠 Goldfish Council — Fresh-Eyes Audit Complete (Rev ${specRevision})`,
    "",
    "*The Goldfish Council has convened with fresh eyes and no prior bias to audit the Battle Plan.*",
    "",
    ...tableLines,
  ];

  return appendMetadataFooter(lines.join("\n"), {
    questId,
    commentKey: key,
    durationMs,
    usage: effectiveUsage,
  });
}

/**
 * Formats the Sage Battle Plan forged/revised comment.
 */
export function formatSageComment({
  questId,
  commentKey,
  specRevision = 1,
  mode = "initial",
  specTitle = "",
  unresolvedCheckpoints = [],
  lenses = [],
  nextStage = "checkpoint1",
  durationMs,
  usage,
  taskBreakdown,
} = {}) {
  const key = commentKey ?? `sage-rev${specRevision}`;
  const heading =
    mode === "initial"
      ? `### 🧙 Sage — Battle Plan Forged (Rev ${specRevision})`
      : `### 🧙 Sage — Battle Plan Revised (Rev ${specRevision})`;

  const title =
    typeof specTitle === "string" && specTitle.trim().length > 0
      ? specTitle.trim()
      : "spec.md";

  let modeLine;
  if (mode === "revise") {
    modeLine = "- **Mode:** revise (direct DM revision; Goldfish re-audit skipped)";
  } else {
    const lensList =
      Array.isArray(lenses) && lenses.length > 0 ? lenses.join(", ") : "none";
    modeLine = `- **Mode:** ${mode} (lenses audited: ${lensList})`;
  }

  const unresolvedCount = Array.isArray(unresolvedCheckpoints)
    ? unresolvedCheckpoints.length
    : Number(unresolvedCheckpoints) || 0;
  const flavor =
    nextStage === "designing"
      ? "*The Sage has inscribed the Battle Plan and handed it off to the Illusionist before Checkpoint 1.*"
      : "*The Sage has inscribed the Battle Plan and awaits the Dungeon Master's seal at Checkpoint 1.*";
  const checkpointLine =
    unresolvedCount > 0
      ? `- **Checkpoints (🛑):** ${unresolvedCount} unresolved — Dungeon Master resolution required in \`spec.md\` before approval.`
      : nextStage === "designing"
        ? "- **Checkpoints (🛑):** 0 unresolved — handing off to **Illusionist** before Checkpoint 1."
        : `- **Checkpoints (🛑):** 0 unresolved — ready for \`guild quest approve ${String(questId ?? "")}\`.`;

  const lines = [
    heading,
    "",
    flavor,
    "",
    `- **Battle Plan:** ${title}`,
    modeLine,
    checkpointLine,
  ];

  const goldByTaskLine = formatGoldByTaskLine(taskBreakdown);
  if (goldByTaskLine) {
    lines.push(goldByTaskLine);
  }

  return appendMetadataFooter(lines.join("\n"), {
    questId,
    commentKey: key,
    durationMs,
    usage,
  });
}

/**
 * Formats the Illusionist visual design specification comment.
 */
export function formatIllusionistComment({
  questId,
  commentKey,
  specRevision = 1,
  designTitle = "",
  unresolvedCheckpoints = [],
  durationMs,
  usage,
  taskBreakdown,
} = {}) {
  const key = commentKey ?? `illusionist-rev${specRevision}`;
  const title =
    typeof designTitle === "string" && designTitle.trim().length > 0
      ? designTitle.trim()
      : "design.md";

  const unresolvedCount = Array.isArray(unresolvedCheckpoints)
    ? unresolvedCheckpoints.length
    : Number(unresolvedCheckpoints) || 0;
  const checkpointLine =
    unresolvedCount > 0
      ? `- **Checkpoints (🛑):** ${unresolvedCount} unresolved — Dungeon Master resolution required in \`design.md\` before approval.`
      : `- **Checkpoints (🛑):** 0 unresolved — ready for \`guild quest approve ${String(questId ?? "")}\`.`;

  const lines = [
    `### 🎨 Illusionist — Visual Spec Conjured (Rev ${specRevision})`,
    "",
    "*The Illusionist has conjured the visual design specification and awaits the Dungeon Master's seal at Checkpoint 1.*",
    "",
    `- **Visual Spec:** ${title}`,
    checkpointLine,
  ];

  const goldByTaskLine = formatGoldByTaskLine(taskBreakdown);
  if (goldByTaskLine) {
    lines.push(goldByTaskLine);
  }

  return appendMetadataFooter(lines.join("\n"), {
    questId,
    commentKey: key,
    durationMs,
    usage,
  });
}

/**
 * Formats the Artificer checkpointed forge attempt comment.
 */
export function formatArtificerComment({
  questId,
  commentKey,
  attempt = 1,
  branchName = "",
  checkpointSha = "",
  filesChanged = [],
  modifiedPreexistingTests = [],
  summaryText = "",
  durationMs,
  waveSummary = null,
  usage,
  taskBreakdown,
} = {}) {
  const key = commentKey ?? `artificer-attempt-${attempt}`;
  const shortSha =
    typeof checkpointSha === "string" && checkpointSha.trim().length > 0
      ? checkpointSha.trim().slice(0, 7)
      : "unknown";

  const files = Array.isArray(filesChanged) ? filesChanged : [];
  const listedFiles = files.slice(0, MAX_LISTED_FILES).map((f) => `\`${f}\``);
  const extraFiles = files.length > MAX_LISTED_FILES ? files.length - MAX_LISTED_FILES : 0;
  const filesLine =
    files.length === 0
      ? "- **Files Changed (0):** _None_"
      : `- **Files Changed (${files.length}):** ${listedFiles.join(", ")}${extraFiles > 0 ? ` (+${extraFiles} more)` : ""}`;

  const lines = [
    `### ⚒️ Artificer — Forge Attempt #${attempt} Checkpointed`,
    "",
    `*The Artificer has struck the anvil on branch \`${branchName}\` and handed the craft over to the Gauntlet.*`,
    "",
    `- **Checkpoint:** \`${shortSha}\``,
    filesLine,
  ];

  if (
    waveSummary &&
    typeof waveSummary === "object" &&
    Number.isInteger(waveSummary.totalWaves) &&
    waveSummary.totalWaves > 0
  ) {
    const workersCount = Number.isInteger(waveSummary.totalWorkers) ? waveSummary.totalWorkers : 1;
    lines.push(
      `- **Execution Mode:** Parallel waves (${waveSummary.totalWaves} wave(s), ${workersCount} worker(s))`
    );
  }

  const modTests = Array.isArray(modifiedPreexistingTests) ? modifiedPreexistingTests : [];
  if (modTests.length > 0) {
    lines.push(`- **Pre-existing Test Files Modified:** ${modTests.length}`);
  }

  const goldByTaskLine = formatGoldByTaskLine(taskBreakdown);
  if (goldByTaskLine) {
    lines.push(goldByTaskLine);
  }

  const trimmedSummary =
    typeof summaryText === "string" ? summaryText.replace(/\r\n/g, "\n").trim() : "";
  if (trimmedSummary.length === 0) {
    lines.push("- **Summary:** _No prose summary emitted by Artificer; see changed files above._");
  } else {
    const excerpt = truncateText(trimmedSummary, MAX_SUMMARY_EXCERPT_CHARS);
    const fence = chooseFence(excerpt);
    lines.push("- **Summary:**", "", `${fence}text`, excerpt, fence);
  }

  return appendMetadataFooter(lines.join("\n"), {
    questId,
    commentKey: key,
    durationMs,
    usage,
  });
}

/**
 * Formats the Gauntlet verification trial comment.
 */
export function formatGauntletComment({
  questId,
  commentKey,
  attempt = 1,
  report = {},
  outcome = "pass",
  durationMs,
} = {}) {
  const key =
    commentKey ??
    (outcome === "blocked_preflight"
      ? `gauntlet-attempt-${attempt}-preflight`
      : `gauntlet-attempt-${attempt}`);

  let heading;
  let flavor;
  if (outcome === "pass") {
    heading = `### ⚔️ Gauntlet — Trial Passed (Attempt #${attempt})`;
    flavor = "*The forged steel survived the Gauntlet's trials.*";
  } else if (outcome === "blocked_preflight") {
    heading = `### ⚔️ Gauntlet — Preflight Failed (Attempt #${attempt})`;
    flavor =
      "*The Gauntlet arena failed preflight readiness checks — escalating to the Dungeon Master.*";
  } else if (outcome === "blocked_limit") {
    heading = `### ⚔️ Gauntlet — Trial Failed (Attempt #${attempt})`;
    flavor =
      "*The Gauntlet rejected the forge and retry limits are exhausted — escalating to the Dungeon Master.*";
  } else {
    heading = `### ⚔️ Gauntlet — Trial Failed (Attempt #${attempt})`;
    flavor = "*The Gauntlet rejected the forge — sending diagnostics back to the Artificer.*";
  }

  const lines = [heading, "", flavor];

  const commands = Array.isArray(report?.commands) ? report.commands : [];
  if (commands.length > 0) {
    lines.push("");
    for (const cmd of commands) {
      const statusLabel = cmd.passed ? "PASS" : "FAIL";
      const exitVal = cmd.exitCode !== undefined && cmd.exitCode !== null ? cmd.exitCode : "null";
      const cmdDur = formatOptionalDuration(cmd.durationMs);
      lines.push(
        `- \`${cmd.name}\`: **${statusLabel}** (exit ${exitVal}${cmdDur ? `, ${cmdDur}` : ""})`
      );
    }
  }

  if (outcome !== "pass") {
    const rawExcerpt =
      typeof report?.excerpt === "string" ? report.excerpt.replace(/\r\n/g, "\n").trim() : "";
    if (rawExcerpt.length > 0) {
      const excerpt = truncateText(rawExcerpt, MAX_GAUNTLET_EXCERPT_CHARS);
      const fence = chooseFence(excerpt);
      lines.push("", "**Failure Excerpt:**", "", `${fence}text`, excerpt, fence);
    }
  }

  return appendMetadataFooter(lines.join("\n"), {
    questId,
    commentKey: key,
    durationMs,
  });
}

/**
 * Formats the Paladin pre-PR inspection comment.
 */
export function formatPaladinComment({
  questId,
  commentKey,
  attempt = 1,
  report = {},
  outcome = "approve",
  durationMs,
  usage,
  taskBreakdown,
} = {}) {
  const key = commentKey ?? `paladin-attempt-${attempt}`;
  const verdict = String(report?.verdict ?? "UNKNOWN");

  let flavor;
  if (outcome === "approve") {
    flavor = "*The Paladin approves the craft — cleared for the gates of Pull Request.*";
  } else if (outcome === "request_changes_blocked") {
    flavor =
      "*The Paladin found flaws in the armor; retry limits are exhausted — escalating to the Dungeon Master.*";
  } else {
    flavor = "*The Paladin found flaws in the armor and sent the work back to the forge.*";
  }

  const rawSummary = String(report?.summary ?? "").replace(/\s+/g, " ").trim();
  const boundedSummary = truncateText(
    rawSummary || "No summary provided.",
    MAX_SUMMARY_EXCERPT_CHARS,
    "…"
  );

  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const counts = { blocker: 0, major: 0, nit: 0 };
  for (const f of findings) {
    const sev = String(f?.severity ?? "").toLowerCase();
    if (Object.hasOwn(counts, sev)) {
      counts[sev] += 1;
    }
  }

  const lines = [
    `### 🛡️ Paladin — Pre-PR Inspection: ${verdict} (Attempt #${attempt})`,
    "",
    flavor,
    "",
    `- **Summary:** ${boundedSummary}`,
    `- **Severity Tally:** ${counts.blocker} blocker, ${counts.major} major, ${counts.nit} nit`,
  ];

  const goldByTaskLine = formatGoldByTaskLine(taskBreakdown);
  if (goldByTaskLine) {
    lines.push(goldByTaskLine);
  }

  const listed = findings.slice(0, MAX_LISTED_FINDINGS);
  for (const f of listed) {
    const loc = f?.line ? `${f.file}:${f.line}` : String(f?.file ?? "");
    const issueText = truncateText(
      String(f?.issue ?? "").replace(/\s+/g, " ").trim(),
      240,
      "…"
    );
    lines.push(`- [${f?.severity ?? "nit"}] \`${loc}\`: ${issueText}`);
  }
  if (findings.length > MAX_LISTED_FINDINGS) {
    lines.push(`- _(+${findings.length - MAX_LISTED_FINDINGS} more finding(s))_`);
  }

  return appendMetadataFooter(lines.join("\n"), {
    questId,
    commentKey: key,
    durationMs,
    usage,
  });
}

/**
 * Redacts, bounds, persists (`artifacts/comments/<sanitizedKey>.md`), deduplicates,
 * and posts a persona progress comment to the quest's GitHub Issue.
 * Never throws; failures are redacted, logged once, and returned as `{ ok: false }`.
 */
export async function postPersonaComment({
  questDir,
  state,
  repoPath,
  gh,
  ghOpts = {},
  commentKey,
  role,
  body,
  secretValues = [],
  persistState,
  enabled = true,
  onWarning = null,
} = {}) {
  if (!enabled) {
    return { ok: true, skipped: true, reason: "disabled" };
  }

  const issueNumber = Number(state?.issueSnapshot?.number);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return { ok: true, skipped: true, reason: "no_issue_number" };
  }

  if (typeof gh?.commentOnIssue !== "function") {
    return { ok: true, skipped: true, reason: "unsupported_github_api" };
  }

  if (!state.postedComments || typeof state.postedComments !== "object") {
    state.postedComments = {};
  }

  if (state.postedComments[commentKey]) {
    return {
      ok: true,
      skipped: true,
      reason: "already_posted",
      existing: state.postedComments[commentKey],
    };
  }

  const combinedCallerSecrets = [
    ...(Array.isArray(secretValues) ? secretValues : []),
    ...(Array.isArray(ghOpts?.secretValues) ? ghOpts.secretValues : []),
  ];
  const effectiveSecrets = mergeSecretValues(
    combinedCallerSecrets,
    ghOpts?.env ?? process.env
  );

  try {
    const marker = buildCommentMarker(state?.questId ?? "", commentKey);
    const redactedBody = redact(
      String(body ?? "").replace(/\r\n/g, "\n"),
      effectiveSecrets
    );
    const finalBody = boundCommentBody(redactedBody, marker, MAX_COMMENT_CHARS);
    const relPath = `artifacts/comments/${sanitizeCommentKey(commentKey)}.md`;
    const artifact = writeArtifact(questDir, relPath, finalBody);
    const res = await gh.commentOnIssue(
      {
        repoPath,
        issueNumber,
        bodyFile: artifact.absPath,
      },
      ghOpts
    );

    const record = {
      role,
      postedAt: new Date().toISOString(),
      url: res?.url ?? "",
      artifactPath: artifact.path,
      sha256: artifact.sha256,
    };
    state.postedComments[commentKey] = record;
    if (typeof persistState === "function") {
      await persistState(state);
    }

    return { ok: true, skipped: false, record };
  } catch (err) {
    const safeErr = redact(err?.message || String(err), effectiveSecrets);
    const warningLine = `[guild:warn] Failed to post ${role} comment (${commentKey}) on issue #${issueNumber}: ${safeErr}`;
    if (typeof onWarning === "function") {
      onWarning(warningLine, "stderr");
    } else {
      process.stderr.write(`${warningLine}\n`);
    }
    return { ok: false, skipped: false, error: safeErr };
  }
}
