import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  MAX_COMMENT_CHARS,
  MAX_GAUNTLET_EXCERPT_CHARS,
  MAX_LISTED_FILES,
  MAX_LISTED_FINDINGS,
  MAX_LISTED_GAUNTLET_FAILURES,
  MAX_LISTED_GOLD_TASKS,
  MAX_SUMMARY_EXCERPT_CHARS,
  appendMetadataFooter,
  boundCommentBody,
  buildCommentMarker,
  chooseFence,
  formatArtificerComment,
  formatGauntletComment,
  formatGoldfishComment,
  formatIllusionistComment,
  formatOptionalDuration,
  formatPaladinComment,
  formatPrReworkComment,
  formatSageComment,
  postPersonaComment,
  postPullRequestComment,
  sanitizeCommentKey,
  sliceCharsSafe,
} from "../src/core/comments.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-comments-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("core/comments formatters and helpers", () => {
  it("formats Goldfish Council comment with severity table, totals, optional duration, and marker", () => {
    const withDur = formatGoldfishComment({
      questId: "q-12",
      commentKey: "goldfish-rev1",
      specRevision: 1,
      lensResults: [
        { lens: "zoom-out", counts: { BLOCKER: 1, MAJOR: 2, NIT: 0 } },
        { lens: "design", counts: { BLOCKER: 0, MAJOR: 1, NIT: 3 } },
      ],
      durationMs: 12400,
    });

    assert.ok(withDur.includes("### ⚖️🐠 Goldfish Council — Fresh-Eyes Audit Complete (Rev 1)"));
    assert.ok(withDur.includes("| zoom-out | 1 | 2 | 0 |"));
    assert.ok(withDur.includes("| design | 0 | 1 | 3 |"));
    assert.ok(withDur.includes("| **Total** | **1** | **3** | **3** |"));
    assert.ok(withDur.includes("Duration: 12.4s"));
    assert.ok(withDur.endsWith("<!-- guild-comment: q-12:goldfish-rev1 -->"));

    const withoutDur = formatGoldfishComment({
      questId: "q-12",
      commentKey: "goldfish-rev1",
      specRevision: 1,
      lensResults: [{ lens: "combined", counts: { BLOCKER: 0, MAJOR: 0, NIT: 1 } }],
      durationMs: 0,
    });
    assert.equal(withoutDur.includes("Duration:"), false);
  });

  it("formats Sage comment across initial, revise, and re_audit modes", () => {
    const initial = formatSageComment({
      questId: "q-12",
      commentKey: "sage-rev1",
      specRevision: 1,
      mode: "initial",
      specTitle: "Issue #12: Persona Comments",
      unresolvedCheckpoints: ["- 🛑 Decide tone"],
      lenses: ["zoom-out", "design"],
      durationMs: 450,
    });
    assert.ok(initial.includes("### 🧙 Sage — Battle Plan Forged (Rev 1)"));
    assert.ok(initial.includes("Issue #12: Persona Comments"));
    assert.ok(initial.includes("lenses audited: zoom-out, design"));
    assert.ok(initial.includes("1 unresolved"));
    assert.ok(initial.includes("Duration: 450ms"));
    assert.ok(initial.endsWith("<!-- guild-comment: q-12:sage-rev1 -->"));

    const revise = formatSageComment({
      questId: "q-12",
      commentKey: "sage-rev2",
      specRevision: 2,
      mode: "revise",
      specTitle: "",
      unresolvedCheckpoints: [],
      lenses: ["zoom-out", "design"],
    });
    assert.ok(revise.includes("### 🧙 Sage — Battle Plan Revised (Rev 2)"));
    assert.ok(revise.includes("spec.md"));
    assert.ok(revise.includes("Goldfish re-audit skipped"));
    assert.equal(revise.includes("zoom-out"), false);
    assert.ok(revise.includes("guild quest approve q-12"));
    assert.equal(revise.includes("Duration:"), false);

    const reAudit = formatSageComment({
      questId: "q-12",
      commentKey: "sage-rev3",
      specRevision: 3,
      mode: "re_audit",
      specTitle: "Revised Plan",
      unresolvedCheckpoints: [],
      lenses: ["combined"],
    });
    assert.ok(reAudit.includes("### 🧙 Sage — Battle Plan Revised (Rev 3)"));
    assert.ok(reAudit.includes("lenses audited: combined"));

    const toDesigning = formatSageComment({
      questId: "q-12",
      commentKey: "sage-rev1",
      specRevision: 1,
      mode: "initial",
      specTitle: "UI Plan",
      unresolvedCheckpoints: [],
      lenses: ["combined"],
      nextStage: "designing",
    });
    assert.ok(toDesigning.includes("Illusionist"));
    assert.equal(toDesigning.includes("guild quest approve q-12"), false);
  });

  it("formats Illusionist comment with title fallback, unresolved checkpoints, optional duration, and marker", () => {
    const ready = formatIllusionistComment({
      questId: "q-5",
      commentKey: "illusionist-rev1",
      specRevision: 1,
      designTitle: "Visual & UX Design Spec — Issue #5",
      unresolvedCheckpoints: [],
      durationMs: 3200,
    });
    assert.ok(ready.includes("### 🎨 Illusionist — Visual Spec Conjured (Rev 1)"));
    assert.ok(ready.includes("Visual & UX Design Spec — Issue #5"));
    assert.ok(ready.includes("0 unresolved — ready for `guild quest approve q-5`."));
    assert.ok(ready.includes("Duration: 3.2s"));
    assert.ok(ready.endsWith("<!-- guild-comment: q-5:illusionist-rev1 -->"));

    const blocked = formatIllusionistComment({
      questId: "q-5",
      specRevision: 2,
      designTitle: "   ",
      unresolvedCheckpoints: ["- 🛑 Pick light or dark theme"],
      durationMs: 0,
    });
    assert.ok(blocked.includes("### 🎨 Illusionist — Visual Spec Conjured (Rev 2)"));
    assert.ok(blocked.includes("- **Visual Spec:** design.md"));
    assert.ok(blocked.includes("1 unresolved — Dungeon Master resolution required in `design.md` before approval."));
    assert.equal(blocked.includes("Duration:"), false);
    assert.ok(blocked.endsWith("<!-- guild-comment: q-5:illusionist-rev2 -->"));
  });

  it("formats Artificer comment with empty summary fallback, safe dynamic fencing, and file list capping", () => {
    const emptySummary = formatArtificerComment({
      questId: "q-12",
      commentKey: "artificer-attempt-1",
      attempt: 1,
      branchName: "feature/issue-12",
      checkpointSha: "abcdef1234567890",
      filesChanged: ["src/a.mjs", "test/a.test.mjs"],
      modifiedPreexistingTests: ["test/a.test.mjs"],
      summaryText: "   ",
    });
    assert.ok(emptySummary.includes("### ⚒️ Artificer — Forge Attempt #1 Checkpointed"));
    assert.ok(emptySummary.includes("`abcdef1`"));
    assert.ok(emptySummary.includes("Files Changed (2)"));
    assert.ok(emptySummary.includes("Pre-existing Test Files Modified:** 1"));
    assert.equal(emptySummary.includes("Execution Mode:"), false);
    assert.ok(emptySummary.includes("_No prose summary emitted by Artificer; see changed files above._"));
    assert.ok(emptySummary.endsWith("<!-- guild-comment: q-12:artificer-attempt-1 -->"));

    const parallelSummary = formatArtificerComment({
      questId: "q-22",
      commentKey: "artificer-attempt-1",
      attempt: 1,
      branchName: "feature/issue-22",
      checkpointSha: "1234567abcdef",
      filesChanged: ["src/a.mjs", "src/b.mjs"],
      summaryText: "Completed 3 waves.",
      waveSummary: { mode: "waves", totalWaves: 3, totalWorkers: 5, maxWorkers: 2 },
    });
    assert.ok(
      parallelSummary.includes("- **Execution Mode:** Parallel waves (3 wave(s), 5 worker(s))")
    );

    const manyFiles = Array.from({ length: MAX_LISTED_FILES + 5 }, (_, i) => `src/f${i}.mjs`);
    const trickyProse = "# Injected Heading\n```js\nconsole.log('hi');\n```\n" + "x".repeat(MAX_SUMMARY_EXCERPT_CHARS + 500);
    const fenced = formatArtificerComment({
      questId: "q-12",
      commentKey: "artificer-attempt-2",
      attempt: 2,
      branchName: "feature/issue-12",
      checkpointSha: "1234567890abcdef",
      filesChanged: manyFiles,
      summaryText: trickyProse,
      durationMs: 2500,
    });
    assert.ok(fenced.includes("(+5 more)"));
    assert.ok(fenced.includes("````text\n"));
    assert.ok(fenced.includes("…[truncated]"));
    assert.ok(fenced.includes("Duration: 2.5s"));
    assert.ok(fenced.length <= MAX_COMMENT_CHARS);
  });

  it("formats Gauntlet comments distinctly for pass, retry, blocked_preflight, and blocked_limit", () => {
    const pass = formatGauntletComment({
      questId: "q-12",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "pass",
      report: {
        commands: [{ name: "test", passed: true, exitCode: 0, durationMs: 320 }],
        excerpt: "",
      },
      durationMs: 400,
    });
    assert.ok(pass.includes("### ⚔️ Gauntlet — Trial Passed (Attempt #1)"));
    assert.ok(pass.includes("survived the Gauntlet's trials"));
    assert.ok(pass.includes("`test`: **PASS** (exit 0, 320ms)"));

    const retry = formatGauntletComment({
      questId: "q-12",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        commands: [{ name: "test", passed: false, exitCode: 1, durationMs: 120 }],
        excerpt: "```err\n" + "E".repeat(MAX_GAUNTLET_EXCERPT_CHARS + 300),
      },
    });
    assert.ok(retry.includes("### ⚔️ Gauntlet — Trial Failed (Attempt #1)"));
    assert.ok(retry.includes("sending diagnostics back to the Artificer"));
    assert.ok(retry.includes("````text\n"));
    assert.ok(retry.includes("…[truncated]"));

    const preflight = formatGauntletComment({
      questId: "q-12",
      commentKey: "gauntlet-attempt-1-preflight",
      attempt: 1,
      outcome: "blocked_preflight",
      report: { commands: [], excerpt: "[command: preflight exit=1]\ndb down" },
    });
    assert.ok(preflight.includes("### ⚔️ Gauntlet — Preflight Failed (Attempt #1)"));
    assert.ok(preflight.includes("preflight readiness checks"));
    assert.ok(preflight.endsWith("<!-- guild-comment: q-12:gauntlet-attempt-1-preflight -->"));

    const limit = formatGauntletComment({
      questId: "q-12",
      commentKey: "gauntlet-attempt-3",
      attempt: 3,
      outcome: "blocked_limit",
      report: { commands: [{ name: "test", passed: false, exitCode: 1 }], excerpt: "still failing" },
    });
    assert.ok(limit.includes("### ⚔️ Gauntlet — Trial Failed (Attempt #3)"));
    assert.ok(limit.includes("retry limits are exhausted"));
  });

  it("renders structured broken tests cleanly, omits stack traces, ignores failureSummary on pass, caps overflow, and handles multi-command/legacy/malformed reports safely", () => {
    // 1. Structured broken tests with command counts, no Failure Excerpt or stack traces
    const structured = formatGauntletComment({
      questId: "q-25",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        commands: [{ name: "test", passed: false, exitCode: 1, durationMs: 420 }],
        excerpt:
          "[command: test exit=1]\n    at async Test.run (node:internal/test_runner/test:1054:7)",
        failureSummary: {
          failures: [
            {
              command: "test",
              runner: "node-test",
              name: "calculates tax accurately",
              file: "test/tax.test.mjs",
              line: 42,
              reason: "AssertionError: Expected values to be strictly equal: 1 !== 2",
            },
          ],
          totalFailures: 1,
          commandCounts: {
            test: { total: 45, passed: 44, failed: 1, skipped: 0 },
          },
          fallbackExcerpt: "",
        },
      },
    });
    assert.ok(structured.includes("- `test`: **FAIL** (exit 1, 420ms) — 1 failed / 45 total"));
    assert.ok(structured.includes("**Broken Tests (1):**"));
    assert.ok(
      structured.includes(
        "- `test/tax.test.mjs:42` — **calculates tax accurately**: AssertionError: Expected values to be strictly equal: 1 !== 2"
      )
    );
    assert.equal(structured.includes("**Failure Excerpt:**"), false);
    assert.equal(structured.includes("node:internal/test_runner"), false);

    // 2. outcome === "pass" ignores failureSummary completely (even if required: false command failed)
    const passWithOptionalFail = formatGauntletComment({
      questId: "q-25",
      commentKey: "gauntlet-attempt-2",
      attempt: 2,
      outcome: "pass",
      report: {
        commands: [
          { name: "test", passed: true, exitCode: 0, durationMs: 300 },
          { name: "format-check", passed: false, exitCode: 1, durationMs: 80 },
        ],
        excerpt: "[command: format-check exit=1]\nneeds formatting",
        failureSummary: {
          failures: [
            {
              command: "format-check",
              runner: "generic",
              name: "should not appear",
              file: "src/a.mjs",
              line: 1,
              reason: "bad format",
            },
          ],
          totalFailures: 1,
          commandCounts: { "format-check": { total: 10, passed: 9, failed: 1, skipped: 0 } },
          fallbackExcerpt: "needs formatting",
        },
      },
    });
    assert.ok(passWithOptionalFail.includes("- `format-check`: **FAIL** (exit 1, 80ms)"));
    assert.equal(passWithOptionalFail.includes("1 failed"), false);
    assert.equal(passWithOptionalFail.includes("Broken Tests"), false);
    assert.equal(passWithOptionalFail.includes("Failure Excerpt"), false);
    assert.equal(passWithOptionalFail.includes("should not appear"), false);

    // 3. Capping at MAX_LISTED_GAUNTLET_FAILURES with overflow line and MAX_COMMENT_CHARS bound
    const manyFailures = Array.from({ length: MAX_LISTED_GAUNTLET_FAILURES + 4 }, (_, i) => ({
      command: "test",
      runner: "node-test",
      name: `broken test case #${i + 1}`,
      file: `test/suite-${i + 1}.test.mjs`,
      line: i + 10,
      reason: `AssertionError: mismatch on case ${i + 1}`,
    }));
    const capped = formatGauntletComment({
      questId: "q-25",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        commands: [{ name: "test", passed: false, exitCode: 1 }],
        failureSummary: {
          failures: manyFailures,
          totalFailures: MAX_LISTED_GAUNTLET_FAILURES + 4,
          commandCounts: {},
          fallbackExcerpt: "",
        },
      },
    });
    assert.ok(capped.includes(`**Broken Tests (${MAX_LISTED_GAUNTLET_FAILURES + 4}):**`));
    assert.ok(capped.includes("- _(+4 more failing test(s))_"));
    assert.equal(capped.includes(`broken test case #${MAX_LISTED_GAUNTLET_FAILURES + 1}`), false);
    assert.ok(capped.length <= MAX_COMMENT_CHARS);
    assert.ok(capped.endsWith("<!-- guild-comment: q-25:gauntlet-attempt-1 -->"));

    // 4. Multi-command failure renders command-prefixed Broken Tests + prioritized Failure Excerpt (with hoisted timeout)
    const multiCmd = formatGauntletComment({
      questId: "q-25",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        commands: [
          { name: "test", passed: false, exitCode: 1 },
          { name: "compile-strict", passed: false, exitCode: "timeout" },
        ],
        failureSummary: {
          failures: [
            {
              command: "test",
              runner: "node-test",
              name: "validates input",
              file: "test/input.test.mjs",
              line: 14,
              reason: "TypeError: invalid",
            },
          ],
          totalFailures: 1,
          commandCounts: {},
          fallbackExcerpt: "[command: compile-strict exit=timeout]\n[timed out after 300000ms]\n" + "w".repeat(600),
        },
      },
    });
    assert.ok(multiCmd.includes("- [`test`] `test/input.test.mjs:14` — **validates input**"));
    assert.ok(multiCmd.includes("**Failure Excerpt:**"));
    assert.ok(multiCmd.includes("[timed out after 300000ms]"));

    // 5. Legacy report (no failureSummary) parses on the fly; malformed failureSummary degrades safely
    const legacyNodeReport = formatGauntletComment({
      questId: "q-25",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        commands: [{ name: "test", passed: false, exitCode: 1 }],
        excerpt: [
          "[command: test exit=1]",
          "ℹ tests 3",
          "ℹ pass 2",
          "ℹ fail 1",
          "✖ failing tests:",
          "test at test/legacy.test.mjs:8:1",
          "✖ legacy test breaks (1.0ms)",
          "  AssertionError: expected ok",
        ].join("\n"),
      },
    });
    assert.ok(legacyNodeReport.includes("**Broken Tests (1):**"));
    assert.ok(legacyNodeReport.includes("`test/legacy.test.mjs:8` — **legacy test breaks**"));
    assert.equal(legacyNodeReport.includes("**Failure Excerpt:**"), false);

    const malformed = formatGauntletComment({
      questId: "q-25",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        commands: [{ name: "test", passed: false, exitCode: 1 }],
        failureSummary: { failures: "corrupted-not-an-array" },
        excerpt: "fallback error line",
      },
    });
    assert.ok(malformed.includes("**Failure Excerpt:**"));
    assert.ok(malformed.includes("fallback error line"));

    // 6. CommonMark inline-code safety and Markdown escaping in broken test names/paths/reasons
    const specialChars = formatGauntletComment({
      questId: "q-25",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        commands: [{ name: "test", passed: false, exitCode: 1 }],
        failureSummary: {
          failures: [
            {
              command: "test",
              runner: "node-test",
              name: "handles *bold* _italic_\nline2",
              file: "`weird``path`",
              line: 3,
              reason: "expected <b>ok</b> with `tick`",
            },
          ],
          totalFailures: 1,
          commandCounts: {},
          fallbackExcerpt: "",
        },
      },
    });
    assert.ok(specialChars.includes("``` `weird``path`:3 ```"));
    assert.ok(specialChars.includes("**handles \\*bold\\* \\_italic\\_ line2**"));
    assert.ok(specialChars.includes("expected \\<b\\>ok\\</b\\> with \\`tick\\`"));

    // 7. blocked_timeout outcome renders distinct heading, flavor, default key, and (exit timeout, ...)
    const blockedTimeout = formatGauntletComment({
      questId: "q-27",
      attempt: 2,
      outcome: "blocked_timeout",
      durationMs: 300000,
      report: {
        failureKind: "timeout",
        commands: [
          { name: "test", passed: false, exitCode: null, timedOut: true, durationMs: 300000 },
        ],
        excerpt: "[command: test exit=timeout]\n[timed out after 300000ms]",
      },
    });
    assert.ok(blockedTimeout.includes("### ⚔️ Gauntlet — Trial Timed Out (Attempt #2)"));
    assert.ok(blockedTimeout.includes("timeoutsSec.gauntlet"));
    assert.ok(blockedTimeout.includes("- `test`: **FAIL** (exit timeout, 5m 0s)"));
    assert.ok(blockedTimeout.includes("<!-- guild-comment: q-27:gauntlet-attempt-2-timeout -->"));
  });

  it("formats Paladin comments distinctly for approve, request_changes_retry, and request_changes_blocked", () => {
    const approve = formatPaladinComment({
      questId: "q-12",
      commentKey: "paladin-attempt-1",
      attempt: 1,
      outcome: "approve",
      report: { verdict: "APPROVE", summary: "Clean PR.", findings: [] },
      durationMs: 1500,
    });
    assert.ok(approve.includes("### 🛡️ Paladin — Pre-PR Inspection: APPROVE (Attempt #1)"));
    assert.ok(approve.includes("cleared for the gates of Pull Request"));
    assert.ok(approve.includes("0 blocker, 0 major, 0 nit"));

    const manyFindings = Array.from({ length: MAX_LISTED_FINDINGS + 2 }, (_, i) => ({
      severity: i === 0 ? "blocker" : i === 1 ? "major" : "nit",
      file: `src/f${i}.mjs`,
      line: i + 10,
      issue: `Issue number ${i}`,
      fix: "Fix it",
    }));

    const retry = formatPaladinComment({
      questId: "q-12",
      commentKey: "paladin-attempt-1",
      attempt: 1,
      outcome: "request_changes_retry",
      report: { verdict: "REQUEST_CHANGES", summary: "Fix blockers.", findings: manyFindings },
    });
    assert.ok(retry.includes("sent the work back to the forge"));
    assert.ok(retry.includes("1 blocker, 1 major, 5 nit"));
    assert.ok(retry.includes("(+2 more finding(s))"));

    const blocked = formatPaladinComment({
      questId: "q-12",
      commentKey: "paladin-attempt-2",
      attempt: 2,
      outcome: "request_changes_blocked",
      report: { verdict: "REQUEST_CHANGES", summary: "Still broken.", findings: manyFindings.slice(0, 1) },
    });
    assert.ok(blocked.includes("retry limits are exhausted — escalating to the Dungeon Master"));
  });

  it("sanitizes comment keys against traversal and preserves surrogate pairs and marker under MAX_COMMENT_CHARS", () => {
    for (const bad of [".", "..", "", "   ", "///", "../secret\\path"]) {
      const sanitized = sanitizeCommentKey(bad);
      assert.ok(sanitized.length > 0);
      assert.match(sanitized, /^[A-Za-z0-9_-]+$/);
      assert.equal(sanitized.includes("."), false);
      assert.equal(sanitized.includes("/"), false);
      assert.equal(sanitized.includes("\\"), false);
    }
    assert.equal(sanitizeCommentKey("goldfish-rev1"), "goldfish-rev1");
    assert.equal(sanitizeCommentKey("gauntlet/attempt 1.pre"), "gauntlet-attempt-1-pre");

    assert.equal(chooseFence("no fences"), "```");
    assert.equal(chooseFence("has ``` here"), "````");
    assert.equal(formatOptionalDuration(undefined), null);
    assert.equal(formatOptionalDuration(0), null);
    assert.equal(formatOptionalDuration(-5), null);
    assert.equal(formatOptionalDuration(450), "450ms");
    assert.equal(formatOptionalDuration(12400), "12.4s");

    const marker = buildCommentMarker("q-emoji", "artificer-attempt-1");
    const emojiBody = "🧙".repeat(3000) + `\n${marker}`;
    const bounded = boundCommentBody(emojiBody, marker, MAX_COMMENT_CHARS);
    assert.ok(bounded.length <= MAX_COMMENT_CHARS);
    assert.ok(bounded.endsWith(marker));
    assert.equal(hasLoneSurrogate(bounded), false);

    // Direct odd-boundary surrogate slice check
    const sliced = sliceCharsSafe("🧙🧙🧙", 3);
    assert.equal(sliced, "🧙");
    assert.equal(hasLoneSurrogate(sliced), false);
  });

  it("appends optional Gold to metadata footer and omits it when absent or zero", () => {
    assert.equal(MAX_LISTED_GOLD_TASKS, 5);

    const measured = appendMetadataFooter("Body", {
      questId: "q-18",
      commentKey: "sage-rev1",
      durationMs: 12400,
      usage: { totalTokens: 2450, estimated: false },
    });
    assert.ok(measured.includes("_Quest: `q-18` · Duration: 12.4s · Gold: 2,450 gold_"));

    const estimated = appendMetadataFooter("Body", {
      questId: "q-18",
      commentKey: "sage-rev1",
      usage: { totalTokens: 150, estimated: true },
    });
    assert.ok(estimated.includes("_Quest: `q-18` · Gold: ~150 gold_"));

    for (const emptyUsage of [undefined, null, { totalTokens: 0 }, { totalTokens: Number.NaN }]) {
      const noGold = appendMetadataFooter("Body", {
        questId: "q-18",
        commentKey: "sage-rev1",
        durationMs: 1000,
        usage: emptyUsage,
      });
      assert.equal(noGold.includes("Gold:"), false);
    }
  });

  it("renders 5-column Goldfish table when any lens reports Gold and sums usage via addUsage fallback", () => {
    const withLensGold = formatGoldfishComment({
      questId: "q-18",
      commentKey: "goldfish-rev1",
      specRevision: 1,
      lensResults: [
        {
          lens: "zoom-out",
          counts: { BLOCKER: 1, MAJOR: 2, NIT: 0 },
          usage: { inputTokens: 2000, outputTokens: 800, totalTokens: 2800, estimated: false },
        },
        {
          lens: "design",
          counts: { BLOCKER: 0, MAJOR: 1, NIT: 3 },
          usage: { inputTokens: 2100, outputTokens: 850, totalTokens: 2950, estimated: false },
        },
        {
          lens: "readiness",
          counts: { BLOCKER: 0, MAJOR: 0, NIT: 1 },
          usage: null,
        },
      ],
      durationMs: 12400,
    });

    assert.ok(withLensGold.includes("| Lens | BLOCKER | MAJOR | NIT | Gold |"));
    assert.ok(withLensGold.includes("| :--- | :---: | :---: | :---: | :---: |"));
    assert.ok(withLensGold.includes("| zoom-out | 1 | 2 | 0 | 2,800 gold |"));
    assert.ok(withLensGold.includes("| design | 0 | 1 | 3 | 2,950 gold |"));
    assert.ok(withLensGold.includes("| readiness | 0 | 0 | 1 | — |"));
    assert.ok(withLensGold.includes("| **Total** | **1** | **3** | **4** | **5,750 gold** |"));
    assert.ok(withLensGold.includes("_Quest: `q-18` · Duration: 12.4s · Gold: 5,750 gold_"));

    // Estimated OR-semantics across lenses
    const estimatedGoldfish = formatGoldfishComment({
      questId: "q-18",
      specRevision: 2,
      lensResults: [
        {
          lens: "zoom-out",
          counts: { BLOCKER: 0, MAJOR: 0, NIT: 1 },
          usage: { totalTokens: 1000, estimated: false },
        },
        {
          lens: "design",
          counts: { BLOCKER: 0, MAJOR: 0, NIT: 0 },
          usage: { totalTokens: 500, estimated: true },
        },
      ],
    });
    assert.ok(estimatedGoldfish.includes("| design | 0 | 0 | 0 | ~500 gold |"));
    assert.ok(estimatedGoldfish.includes("| **Total** | **0** | **0** | **1** | **~1,500 gold** |"));
    assert.ok(estimatedGoldfish.includes("Gold: ~1,500 gold"));

    // No lens usage keeps exact 4-column table even when explicit total usage is passed
    const fourColWithFooterUsage = formatGoldfishComment({
      questId: "q-18",
      specRevision: 3,
      lensResults: [{ lens: "combined", counts: { BLOCKER: 0, MAJOR: 1, NIT: 2 } }],
      usage: { totalTokens: 3200, estimated: false },
    });
    assert.ok(fourColWithFooterUsage.includes("| Lens | BLOCKER | MAJOR | NIT |"));
    assert.equal(fourColWithFooterUsage.includes("| Gold |"), false);
    assert.ok(fourColWithFooterUsage.includes("Gold: 3,200 gold"));
  });

  it("renders sorted, capped Gold by Task breakdown and footer Gold on Sage, Illusionist, Artificer, and Paladin comments", () => {
    const sageWithBreakdown = formatSageComment({
      questId: "q-18",
      commentKey: "sage-rev1",
      specRevision: 1,
      mode: "initial",
      specTitle: "Issue #18: Gold Tracking",
      lenses: ["zoom-out", "design"],
      durationMs: 14200,
      usage: { totalTokens: 11400, estimated: false },
      taskBreakdown: {
        "sage-synthesize": { totalTokens: 5200, estimated: false },
        "sage-draft": { totalTokens: 6200, estimated: false },
      },
    });
    assert.ok(
      sageWithBreakdown.includes("- **Gold by Task:** sage-draft (6,200 gold), sage-synthesize (5,200 gold)")
    );
    assert.ok(sageWithBreakdown.includes("Gold: 11,400 gold"));

    // Single positive task omits Gold by Task line
    const illusionistSingleTask = formatIllusionistComment({
      questId: "q-18",
      commentKey: "illusionist-rev1",
      specRevision: 1,
      designTitle: "Visual Spec",
      durationMs: 5000,
      usage: { totalTokens: 4100, estimated: false },
      taskBreakdown: {
        illusionist: { totalTokens: 4100, estimated: false },
        "ignored-zero": { totalTokens: 0, estimated: false },
      },
    });
    assert.equal(illusionistSingleTask.includes("Gold by Task"), false);
    assert.ok(illusionistSingleTask.includes("Gold: 4,100 gold"));

    // Artificer with > MAX_LISTED_GOLD_TASKS (7 tasks) sorts descending, caps at 5 + (+2 more), stays within MAX_COMMENT_CHARS
    const artificerWithManyTasks = formatArtificerComment({
      questId: "q-18",
      commentKey: "artificer-attempt-1",
      attempt: 1,
      branchName: "feature/issue-18",
      checkpointSha: "a1b2c3d4e5",
      filesChanged: Array.from({ length: 12 }, (_, i) => `src/file-${i}.mjs`),
      summaryText: "A".repeat(MAX_SUMMARY_EXCERPT_CHARS + 200),
      durationMs: 84000,
      waveSummary: { totalWaves: 2, totalWorkers: 6 },
      usage: { totalTokens: 28100, estimated: false },
      taskBreakdown: {
        "artificer-plan-1": { totalTokens: 3100, estimated: false },
        "artificer-a1-w1-core": { totalTokens: 9400, estimated: false },
        "artificer-a1-w2-ui": { totalTokens: 7600, estimated: false },
        "artificer-a1-w2-cli": { totalTokens: 4200, estimated: false },
        "artificer-a1-w2-comments": { totalTokens: 2100, estimated: false },
        "artificer-a1-w3-docs": { totalTokens: 1100, estimated: false },
        "artificer-a1-w3-tests": { totalTokens: 600, estimated: true },
      },
    });
    assert.ok(
      artificerWithManyTasks.includes(
        "- **Gold by Task:** artificer-a1-w1-core (9,400 gold), artificer-a1-w2-ui (7,600 gold), artificer-a1-w2-cli (4,200 gold), artificer-plan-1 (3,100 gold), artificer-a1-w2-comments (2,100 gold) (+2 more)"
      )
    );
    assert.equal(artificerWithManyTasks.includes("artificer-a1-w3-docs"), false);
    assert.ok(artificerWithManyTasks.includes("Gold: 28,100 gold"));
    assert.ok(artificerWithManyTasks.length < MAX_COMMENT_CHARS);
    assert.ok(artificerWithManyTasks.endsWith("<!-- guild-comment: q-18:artificer-attempt-1 -->"));

    // Paladin passes usage and supports optional multi-task breakdown
    const paladinWithGold = formatPaladinComment({
      questId: "q-18",
      commentKey: "paladin-attempt-1",
      attempt: 1,
      outcome: "approve",
      report: { verdict: "APPROVE", summary: "Clean craft.", findings: [] },
      durationMs: 3200,
      usage: { totalTokens: 3200, estimated: true },
      taskBreakdown: {
        "paladin-1-initial": { totalTokens: 2000, estimated: true },
        "paladin-1-retry": { totalTokens: 1200, estimated: false },
      },
    });
    assert.ok(
      paladinWithGold.includes(
        "- **Gold by Task:** paladin-1-initial (~2,000 gold), paladin-1-retry (1,200 gold)"
      )
    );
    assert.ok(paladinWithGold.includes("Gold: ~3,200 gold"));
  });
});

describe("core/comments postPersonaComment dispatcher", () => {
  it("redacts env and explicit secrets in artifacts, posted body, and error warnings, and enforces idempotency", async () => {
    const questDir = makeTempDir();
    const envSecret = "ghp_envsecretvalue1234567890abcd";
    const explicitSecret = "my-custom-secret-token-9999";
    const prevGhToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = envSecret;

    try {
      const state = {
        questId: "demo-issue-12-20261205-000000-abcd",
        issueSnapshot: { number: 12 },
      };
      const posted = [];
      let persistCount = 0;
      const gh = {
        async commentOnIssue({ repoPath, issueNumber, bodyFile }) {
          posted.push({
            repoPath,
            issueNumber,
            bodyFile,
            bodyText: fs.readFileSync(bodyFile, "utf8"),
          });
          return { number: issueNumber, url: "https://github.com/org/demo/issues/12#issuecomment-1" };
        },
      };

      const rawBody = [
        "### 🧙 Sage — Battle Plan Forged (Rev 1)",
        "",
        `Leaked env: ${envSecret}`,
        `Leaked explicit: ${explicitSecret}`,
        "Leaked bearer: Bearer abcdefgh12345678",
        "Leaked db: postgres://admin:superpass@localhost:5432/mydb",
        "",
        buildCommentMarker(state.questId, "sage-rev1"),
      ].join("\n");

      const res1 = await postPersonaComment({
        questDir,
        state,
        repoPath: "/repos/demo",
        gh,
        commentKey: "sage-rev1",
        role: "sage",
        body: rawBody,
        secretValues: [explicitSecret],
        persistState: () => {
          persistCount += 1;
        },
      });

      assert.equal(res1.ok, true);
      assert.equal(res1.skipped, false);
      assert.equal(posted.length, 1);
      assert.equal(persistCount, 1);
      assert.equal(res1.record.artifactPath, "artifacts/comments/sage-rev1.md");
      assert.ok(state.postedComments["sage-rev1"]);

      const diskBody = fs.readFileSync(path.join(questDir, res1.record.artifactPath), "utf8");
      for (const secret of [envSecret, explicitSecret, "abcdefgh12345678", "superpass"]) {
        assert.equal(diskBody.includes(secret), false, `Artifact leaked secret ${secret}`);
        assert.equal(posted[0].bodyText.includes(secret), false, `Posted body leaked secret ${secret}`);
      }
      assert.ok(diskBody.includes("[REDACTED]"));
      assert.ok(diskBody.endsWith(buildCommentMarker(state.questId, "sage-rev1")));

      // Repeat call with same commentKey must deduplicate cleanly
      const resDup = await postPersonaComment({
        questDir,
        state,
        repoPath: "/repos/demo",
        gh,
        commentKey: "sage-rev1",
        role: "sage",
        body: rawBody,
        secretValues: [explicitSecret],
        persistState: () => {
          persistCount += 1;
        },
      });
      assert.equal(resDup.ok, true);
      assert.equal(resDup.skipped, true);
      assert.equal(resDup.reason, "already_posted");
      assert.equal(posted.length, 1);
      assert.equal(persistCount, 1);
    } finally {
      if (prevGhToken === undefined) {
        delete process.env.GH_TOKEN;
      } else {
        process.env.GH_TOKEN = prevGhToken;
      }
    }
  });

  it("handles disabled, unsupported github API, and non-fatal errors from gh, writeArtifact, and persistState without duplicate stderr", async () => {
    const questDir = makeTempDir();
    const state = {
      questId: "q-err",
      issueSnapshot: { number: 12 },
      postedComments: {},
    };

    // Disabled skip
    const disabledRes = await postPersonaComment({
      questDir,
      state,
      repoPath: "/repos/demo",
      gh: { commentOnIssue: async () => { throw new Error("should not run"); } },
      commentKey: "sage-rev1",
      role: "sage",
      body: "hello",
      enabled: false,
    });
    assert.deepEqual(disabledRes, { ok: true, skipped: true, reason: "disabled" });

    // Partial mock without commentOnIssue
    const unsupportedRes = await postPersonaComment({
      questDir,
      state,
      repoPath: "/repos/demo",
      gh: {},
      commentKey: "sage-rev1",
      role: "sage",
      body: "hello",
    });
    assert.deepEqual(unsupportedRes, { ok: true, skipped: true, reason: "unsupported_github_api" });

    // gh.commentOnIssue failure: catches error, redacts secret, warns via onWarning WITHOUT writing to stderr, leaves postedComments unset
    const warnings = [];
    const stderrWrites = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    };

    try {
      const secret = "top-secret-error-token-12345";
      const ghFail = await postPersonaComment({
        questDir,
        state,
        repoPath: "/repos/demo",
        gh: {
          async commentOnIssue() {
            throw new Error(`API failed using ${secret}`);
          },
        },
        commentKey: "artificer-attempt-1",
        role: "artificer",
        body: "attempt summary",
        secretValues: [secret],
        onWarning: (line, stream) => warnings.push({ line, stream }),
      });

      assert.equal(ghFail.ok, false);
      assert.equal(ghFail.skipped, false);
      assert.equal(ghFail.error.includes(secret), false);
      assert.ok(ghFail.error.includes("[REDACTED]"));
      assert.equal(state.postedComments["artificer-attempt-1"], undefined);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].stream, "stderr");
      assert.equal(warnings[0].line.includes(secret), false);
      assert.equal(stderrWrites.length, 0);

      // writeArtifact failure (questDir points to a regular file, not a directory)
      const fileNotDir = path.join(questDir, "not-a-dir.txt");
      fs.writeFileSync(fileNotDir, "file", "utf8");
      const writeFail = await postPersonaComment({
        questDir: fileNotDir,
        state,
        repoPath: "/repos/demo",
        gh: { async commentOnIssue() { return { number: 12, url: "" }; } },
        commentKey: "gauntlet-attempt-1",
        role: "gauntlet",
        body: "trial result",
        onWarning: (line, stream) => warnings.push({ line, stream }),
      });
      assert.equal(writeFail.ok, false);
      assert.equal(state.postedComments["gauntlet-attempt-1"], undefined);
      assert.equal(warnings.length, 2);
      assert.equal(stderrWrites.length, 0);

      // persistState failure: caught cleanly without throwing; falls back to stderr once when onWarning is null
      const persistFail = await postPersonaComment({
        questDir,
        state,
        repoPath: "/repos/demo",
        gh: { async commentOnIssue() { return { number: 12, url: "https://example.com/c/1" }; } },
        commentKey: "paladin-attempt-1",
        role: "paladin",
        body: "paladin review",
        persistState: () => {
          throw new Error("disk full");
        },
        onWarning: null,
      });
      assert.equal(persistFail.ok, false);
      assert.match(persistFail.error, /disk full/);
      assert.equal(stderrWrites.length, 1);
      assert.ok(stderrWrites[0].includes("Failed to post paladin comment"));
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  it("formats and posts idempotent, redacted, non-fatal PR rework summary comments", async () => {
    const questDir = makeTempDir();
    const state = {
      questId: "q-pr-rework-1",
      pr: { number: 101, url: "https://github.com/example/demo/pull/101", state: "OPEN" },
      postedComments: {},
    };

    const manyFiles = Array.from({ length: MAX_LISTED_FILES + 3 }, (_, i) => `src/file-${i}.mjs`);
    const body = formatPrReworkComment({
      questId: state.questId,
      commentKey: "pr-rework-round-1",
      reworkRound: 1,
      prNumber: 101,
      pushedSha: "abcdef1234567890abcdef1234567890abcdef12",
      gauntletReport: {
        verdict: "PASS",
        commands: [{ name: "test", passed: true, exitCode: 0, durationMs: 420 }],
      },
      filesChanged: manyFiles,
      durationMs: 1200,
    });
    assert.ok(body.includes("PR #101 Rework Round #1"));
    assert.ok(body.includes("`abcdef1`"));
    assert.ok(body.includes("**PASS**"));
    assert.ok(body.includes("`test`: **PASS** (exit 0, 420ms)"));
    assert.ok(body.includes(`Files Changed (${MAX_LISTED_FILES + 3})`));
    assert.ok(body.includes("(+3 more)"));
    assert.ok(body.endsWith("<!-- guild-comment: q-pr-rework-1:pr-rework-round-1 -->"));

    const secret = "ghp_prcommentsecret1234567890abcdef";
    const calls = [];
    let persistedCount = 0;
    const gh = {
      async commentOnPullRequest({ repoPath, prNumber, bodyFile }) {
        calls.push({
          repoPath,
          prNumber,
          bodyFile,
          text: fs.readFileSync(bodyFile, "utf8"),
        });
        return {
          number: prNumber,
          url: `https://github.com/example/demo/pull/${prNumber}#issuecomment-1`,
        };
      },
    };

    const first = await postPullRequestComment({
      questDir,
      state,
      repoPath: "/repos/demo",
      gh,
      commentKey: "pr-rework-round-1",
      body: `${body}\nLeaked ${secret}\n${"z".repeat(MAX_COMMENT_CHARS + 500)}`,
      secretValues: [secret],
      persistState: async () => {
        persistedCount += 1;
      },
      enabled: true,
    });
    assert.equal(first.ok, true);
    assert.equal(first.skipped, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].prNumber, 101);
    assert.equal(calls[0].text.includes(secret), false);
    assert.ok(calls[0].text.includes("[REDACTED]"));
    assert.ok(calls[0].text.length <= MAX_COMMENT_CHARS);
    assert.equal(hasLoneSurrogate(calls[0].text), false);
    assert.equal(persistedCount, 1);
    assert.ok(state.postedComments["pr-rework-round-1"]);

    // Second call with same commentKey deduplicates
    const duplicate = await postPullRequestComment({
      questDir,
      state,
      repoPath: "/repos/demo",
      gh,
      commentKey: "pr-rework-round-1",
      body,
      enabled: true,
    });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.skipped, true);
    assert.equal(duplicate.reason, "already_posted");
    assert.equal(calls.length, 1);

    // Disabled / missing prNumber / unsupported gh skip cleanly
    const disabled = await postPullRequestComment({
      questDir,
      state,
      repoPath: "/repos/demo",
      gh,
      commentKey: "pr-rework-round-2",
      body,
      enabled: false,
    });
    assert.equal(disabled.skipped, true);
    assert.equal(disabled.reason, "disabled");

    const unsupported = await postPullRequestComment({
      questDir,
      state,
      repoPath: "/repos/demo",
      gh: {},
      commentKey: "pr-rework-round-2",
      body,
      enabled: true,
    });
    assert.equal(unsupported.skipped, true);
    assert.equal(unsupported.reason, "unsupported_github_api");

    // Non-fatal failure logs redacted warning and never throws
    const warnings = [];
    const failed = await postPullRequestComment({
      questDir,
      state,
      repoPath: "/repos/demo",
      gh: {
        async commentOnPullRequest() {
          throw new Error(`PR comment failed with ${secret}`);
        },
      },
      commentKey: "pr-rework-round-2",
      body,
      secretValues: [secret],
      onWarning: (line, stream) => warnings.push({ line, stream }),
      enabled: true,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.includes(secret), false);
    assert.ok(failed.error.includes("[REDACTED]"));
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].stream, "stderr");
    assert.equal(warnings[0].line.includes(secret), false);
    assert.equal(state.postedComments["pr-rework-round-2"], undefined);
  });
});
