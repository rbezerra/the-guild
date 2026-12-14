import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  applyHandoffTransform,
  buildHandoffTemplateContext,
  executeHandoffHooks,
  extractSpecOverview,
  renderHandoffTemplate,
} from "../src/core/handoff-hooks.mjs";
import { ALLOWED_HANDOFF_TEMPLATE_VARS } from "../src/core/validators.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-handoff-hooks-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeBaseState(overrides = {}) {
  return {
    questId: "the-guild-issue-3-20261214-120000-abcd",
    branchName: "feature/issue-3-handoff-hooks",
    issueSnapshot: {
      number: 3,
      title: "Add declarative repository handoff-log hooks",
      url: "https://github.com/rbezerra/the-guild/issues/3",
    },
    retryCounts: {
      artificerAttempts: 1,
    },
    ...overrides,
  };
}

describe("extractSpecOverview", () => {
  it("normalizes CRLF, drops blank lines, and slices to first 20 non-empty lines", () => {
    const rawLines = [];
    for (let i = 1; i <= 25; i += 1) {
      rawLines.push(`Line ${i}`);
      rawLines.push("");
      rawLines.push("   \t  ");
    }
    const overview = extractSpecOverview(rawLines.join("\r\n"));
    const expected = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n");
    assert.equal(overview, expected);
    assert.ok(!overview.includes("\r"));
    assert.ok(!overview.includes("Line 21"));
  });

  it("caps excerpt at 1500 chars with truncation suffix and handles empty inputs", () => {
    assert.equal(extractSpecOverview(""), "");
    assert.equal(extractSpecOverview("   \r\n\t\n  "), "");
    assert.equal(extractSpecOverview(null), "");
    assert.equal(extractSpecOverview(undefined), "");

    const exact = "x".repeat(1500);
    assert.equal(extractSpecOverview(exact), exact);

    const over = "y".repeat(1505);
    assert.equal(extractSpecOverview(over), `${"y".repeat(1500)}\n...[truncated]`);
  });
});

describe("buildHandoffTemplateContext", () => {
  it("returns a frozen context with all 13 keys and resolves exact artificer-attempt-<N>.md ignoring orphaned higher attempts", () => {
    const questDir = makeTempDir("guild-handoff-quest-");
    const artifactsDir = path.join(questDir, "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(questDir, "spec.md"), "# Spec Overview\nFallback body\n", "utf8");
    fs.writeFileSync(
      path.join(artifactsDir, "artificer-attempt-1.md"),
      "Old attempt 1 summary\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(artifactsDir, "artificer-attempt-2.md"),
      "  Implemented handoff hooks engine.\r\nAll unit tests added.  \r\n",
      "utf8"
    );
    // Orphaned higher-numbered attempt from a rolled-back run must be ignored
    fs.writeFileSync(
      path.join(artifactsDir, "artificer-attempt-3.md"),
      "Orphaned rolled-back attempt 3 summary\n",
      "utf8"
    );

    const state = makeBaseState({
      retryCounts: { artificerAttempts: 2 },
    });
    const gauntletReport = {
      verdict: "PASS",
      attempt: 1,
      commands: [
        { name: "unit-tests", required: true, passed: true, exitCode: 0, durationMs: 125 },
        { name: "lint", required: false, passed: false, exitCode: 1, durationMs: 40 },
      ],
    };
    const now = new Date("2026-12-14T15:04:05.123Z");

    const ctx = buildHandoffTemplateContext({
      questDir,
      state,
      gauntletReport,
      changedFiles: ["src/core/handoff-hooks.mjs", "test/handoff-hooks.test.mjs"],
      modifiedTests: ["test/validators.test.mjs"],
      now,
    });

    assert.equal(Object.isFrozen(ctx), true);
    assert.deepEqual(Object.keys(ctx).sort(), [...ALLOWED_HANDOFF_TEMPLATE_VARS].sort());
    assert.equal(ctx.quest_id, state.questId);
    assert.equal(ctx.issue_number, "3");
    assert.equal(ctx.issue_title, "Add declarative repository handoff-log hooks");
    assert.equal(ctx.issue_url, "https://github.com/rbezerra/the-guild/issues/3");
    assert.equal(ctx.branch_name, "feature/issue-3-handoff-hooks");
    assert.equal(ctx.pr_title, "[Issue #3] Add declarative repository handoff-log hooks");
    assert.equal(ctx.pr_summary, "Implemented handoff hooks engine.\nAll unit tests added.");
    assert.equal(ctx.gauntlet_verdict, "PASS");
    assert.equal(
      ctx.gauntlet_results,
      [
        "- `unit-tests` (required): **PASS** (exit 0, 125ms)",
        "- `lint` (optional): **FAIL** (exit 1, 40ms)",
      ].join("\n")
    );
    assert.equal(
      ctx.changed_files,
      "- `src/core/handoff-hooks.mjs`\n- `test/handoff-hooks.test.mjs`"
    );
    assert.equal(ctx.modified_tests, "- `test/validators.test.mjs`");
    assert.equal(ctx.date, "2026-12-14");
    assert.equal(ctx.timestamp, "2026-12-14T15:04:05.123Z");
  });

  it("caps long artificer attempt prose at 1500 chars and falls back to spec.md then issue_title", () => {
    const questDir = makeTempDir("guild-handoff-fallback-");
    const artifactsDir = path.join(questDir, "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });

    // 1. Long attempt summary gets capped at 1500 chars
    fs.writeFileSync(
      path.join(artifactsDir, "artificer-attempt-1.md"),
      "z".repeat(1600),
      "utf8"
    );
    const longCtx = buildHandoffTemplateContext({
      questDir,
      state: makeBaseState({ retryCounts: { artificerAttempts: 1 } }),
      gauntletReport: null,
      changedFiles: [],
      modifiedTests: [],
      now: new Date("2026-12-14T00:00:00.000Z"),
    });
    assert.equal(longCtx.pr_summary, `${"z".repeat(1500)}\n...[truncated]`);
    assert.equal(longCtx.gauntlet_verdict, "UNKNOWN");
    assert.equal(longCtx.gauntlet_results, "- **Verdict:** PASS");
    assert.equal(longCtx.changed_files, "- _None_");
    assert.equal(longCtx.modified_tests, "- _None_");

    // 2. Whitespace-only attempt file falls back to spec.md overview
    fs.writeFileSync(path.join(artifactsDir, "artificer-attempt-1.md"), "   \n\t  ", "utf8");
    fs.writeFileSync(
      path.join(questDir, "spec.md"),
      "# Approved Spec\r\n\r\nKey summary line.\r\n",
      "utf8"
    );
    const specFallbackCtx = buildHandoffTemplateContext({
      questDir,
      state: makeBaseState({ retryCounts: { artificerAttempts: 1 } }),
      gauntletReport: { verdict: "PASS", commands: [] },
      now: new Date("2026-12-14T00:00:00.000Z"),
    });
    assert.equal(specFallbackCtx.pr_summary, "# Approved Spec\nKey summary line.");
    assert.equal(specFallbackCtx.gauntlet_verdict, "PASS");
    assert.equal(specFallbackCtx.gauntlet_results, "- **Verdict:** PASS");

    // 3. Zero artificerAttempts skips attempt files even if present, falling back to spec.md
    fs.writeFileSync(path.join(artifactsDir, "artificer-attempt-0.md"), "Should not be read", "utf8");
    const zeroAttemptCtx = buildHandoffTemplateContext({
      questDir,
      state: makeBaseState({ retryCounts: { artificerAttempts: 0 } }),
      gauntletReport: { verdict: "FAIL", commands: [] },
      now: new Date("2026-12-14T00:00:00.000Z"),
    });
    assert.equal(zeroAttemptCtx.pr_summary, "# Approved Spec\nKey summary line.");
    assert.equal(zeroAttemptCtx.gauntlet_verdict, "FAIL");
    assert.equal(zeroAttemptCtx.gauntlet_results, "- **Verdict:** FAIL");

    // 4. Empty spec.md falls back to issue_title
    fs.writeFileSync(path.join(questDir, "spec.md"), "   \n  ", "utf8");
    const titleFallbackCtx = buildHandoffTemplateContext({
      questDir,
      state: makeBaseState({ retryCounts: { artificerAttempts: 0 } }),
      gauntletReport: null,
      now: new Date("2026-12-14T00:00:00.000Z"),
    });
    assert.equal(titleFallbackCtx.pr_summary, "Add declarative repository handoff-log hooks");
  });
});

describe("renderHandoffTemplate", () => {
  it("performs single-pass non-recursive substitution without interpreting $ patterns or prototype keys", () => {
    const template =
      "Title: {{issue_title}}\nResults: {{gauntlet_results}}\nUnknown: {{unknown_key}}\nProto: {{toString}}";
    const vars = {
      issue_title: "Handle {{gauntlet_results}} and $& literally",
      gauntlet_results: "- `npm test` (required): **PASS** (exit 0, 10ms)",
    };

    const rendered = renderHandoffTemplate(template, vars);
    assert.equal(
      rendered,
      [
        "Title: Handle {{gauntlet_results}} and $& literally",
        "Results: - `npm test` (required): **PASS** (exit 0, 10ms)",
        "Unknown: {{unknown_key}}",
        "Proto: {{toString}}",
      ].join("\n")
    );
  });

  it("redacts registered secret values and built-in secret patterns in rendered output", () => {
    const customSecret = "my-top-secret-token-value-99";
    const template = "## {{issue_title}}\n{{pr_summary}}\n{{gauntlet_results}}";
    const vars = {
      issue_title: `Fix leak ${customSecret} and ghp_AbCdEf0123456789GhIjKlMn`,
      pr_summary: "Auth header Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      gauntlet_results: "DB postgres://appuser:s3cr3tPass!@db.internal:5432/prod_db",
    };

    const rendered = renderHandoffTemplate(template, vars, [customSecret]);
    assert.ok(!rendered.includes(customSecret));
    assert.ok(!rendered.includes("ghp_AbCdEf0123456789GhIjKlMn"));
    assert.ok(!rendered.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
    assert.ok(!rendered.includes("s3cr3tPass!"));
    assert.ok(rendered.includes("Bearer [REDACTED]"));
    assert.ok(rendered.includes("postgres://[REDACTED]@db.internal:5432/prod_db"));
  });
});

describe("applyHandoffTransform", () => {
  it("prepends after first marker occurrence across multi-line, trailing-whitespace, EOF, and inline cases", () => {
    // Multi-line with trailing newline and duplicate marker (inserts after FIRST occurrence only)
    const multi = applyHandoffTransform({
      existingContent: "# Log\n<!-- GUILD:HANDOFF -->\n## Old\n<!-- GUILD:HANDOFF -->\n## Older\n",
      mode: "prepend_after_marker",
      marker: "<!-- GUILD:HANDOFF -->",
      renderedBlock: "## New\n- detail",
      hookName: "progress",
      targetPath: "docs/notes/progress.md",
    });
    assert.equal(multi.changed, true);
    assert.equal(
      multi.content,
      "# Log\n<!-- GUILD:HANDOFF -->\n## New\n- detail\n## Old\n<!-- GUILD:HANDOFF -->\n## Older\n"
    );

    // Marker followed by trailing spaces/tabs before newline preserves marker line break
    const trailingWs = applyHandoffTransform({
      existingContent: "<!-- GUILD:HANDOFF -->   \t\n- old item\n",
      mode: "prepend_after_marker",
      marker: "<!-- GUILD:HANDOFF -->",
      renderedBlock: "- new item",
      hookName: "progress",
      targetPath: "docs/notes/progress.md",
    });
    assert.equal(trailingWs.content, "<!-- GUILD:HANDOFF -->   \t\n- new item\n- old item\n");

    // Marker at EOF without trailing newline
    const atEof = applyHandoffTransform({
      existingContent: "# Progress\n<!-- GUILD:HANDOFF -->",
      mode: "prepend_after_marker",
      marker: "<!-- GUILD:HANDOFF -->",
      renderedBlock: "## First Entry\n",
      hookName: "progress",
      targetPath: "docs/notes/progress.md",
    });
    assert.equal(atEof.content, "# Progress\n<!-- GUILD:HANDOFF -->\n## First Entry\n");

    // Inline remainder on same line after marker
    const inline = applyHandoffTransform({
      existingContent: "Header\n<!-- GUILD:HANDOFF -->inline remainder\nNext\n",
      mode: "prepend_after_marker",
      marker: "<!-- GUILD:HANDOFF -->",
      renderedBlock: "Inserted block",
      hookName: "progress",
      targetPath: "docs/notes/progress.md",
    });
    assert.equal(
      inline.content,
      "Header\n<!-- GUILD:HANDOFF -->\nInserted block\ninline remainder\nNext\n"
    );
  });

  it("throws HANDOFF_MARKER_NOT_FOUND with metadata when marker is absent", () => {
    assert.throws(
      () =>
        applyHandoffTransform({
          existingContent: "# Progress\nNo marker here\n",
          mode: "prepend_after_marker",
          marker: "<!-- GUILD:HANDOFF -->",
          renderedBlock: "## Entry\n",
          hookName: "progress-log",
          targetPath: "docs/notes/progress.md",
        }),
      (err) => {
        assert.equal(err.code, "HANDOFF_MARKER_NOT_FOUND");
        assert.equal(err.hookName, "progress-log");
        assert.equal(err.targetPath, "docs/notes/progress.md");
        assert.equal(err.marker, "<!-- GUILD:HANDOFF -->");
        return true;
      }
    );
  });

  it("handles append on trailing-newline, no-trailing-newline, empty content, and preserves CRLF", () => {
    const withNl = applyHandoffTransform({
      existingContent: "# Changelog\n- v1\n",
      mode: "append",
      renderedBlock: "- v2",
      hookName: "changelog",
      targetPath: "CHANGELOG.md",
    });
    assert.equal(withNl.changed, true);
    assert.equal(withNl.content, "# Changelog\n- v1\n- v2\n");

    const withoutNl = applyHandoffTransform({
      existingContent: "# Changelog\n- v1",
      mode: "append",
      renderedBlock: "- v2\n",
      hookName: "changelog",
      targetPath: "CHANGELOG.md",
    });
    assert.equal(withoutNl.content, "# Changelog\n- v1\n- v2\n");

    const fromEmpty = applyHandoffTransform({
      existingContent: "",
      mode: "append",
      renderedBlock: "## Entry",
      hookName: "changelog",
      targetPath: "CHANGELOG.md",
    });
    assert.equal(fromEmpty.content, "## Entry\n");
    assert.equal(fromEmpty.changed, true);

    // CRLF preservation for both modes
    const crlfPrepend = applyHandoffTransform({
      existingContent: "# Log\r\n<!-- GUILD:HANDOFF -->\r\n## Old\r\n",
      mode: "prepend_after_marker",
      marker: "<!-- GUILD:HANDOFF -->",
      renderedBlock: "## New\n- line 2",
      hookName: "progress",
      targetPath: "docs/notes/progress.md",
    });
    assert.equal(
      crlfPrepend.content,
      "# Log\r\n<!-- GUILD:HANDOFF -->\r\n## New\r\n- line 2\r\n## Old\r\n"
    );
    assert.equal(crlfPrepend.content.replace(/\r\n/g, "").includes("\n"), false);

    const crlfAppend = applyHandoffTransform({
      existingContent: "# Log\r\nLine 1",
      mode: "append",
      renderedBlock: "Line 2\nLine 3",
      hookName: "changelog",
      targetPath: "CHANGELOG.md",
    });
    assert.equal(crlfAppend.content, "# Log\r\nLine 1\r\nLine 2\r\nLine 3\r\n");
    assert.equal(crlfAppend.content.replace(/\r\n/g, "").includes("\n"), false);
  });
});

describe("executeHandoffHooks", () => {
  const sampleContext = Object.freeze({
    quest_id: "q-3",
    issue_number: "3",
    issue_title: "Handoff hooks",
    issue_url: "https://github.com/acme/repo/issues/3",
    branch_name: "feature/issue-3",
    pr_title: "[Issue #3] Handoff hooks",
    pr_summary: "Summary with ghp_AbCdEf0123456789GhIjKlMn",
    gauntlet_verdict: "PASS",
    gauntlet_results: "- `npm test` (required): **PASS** (exit 0, 50ms)",
    changed_files: "- `src/core/handoff-hooks.mjs`",
    modified_tests: "- _None_",
    date: "2026-12-14",
    timestamp: "2026-12-14T12:00:00.000Z",
  });

  it("handles empty hooks cleanly and creates missing files/dirs only when createIfMissing is true", () => {
    const repoPath = makeTempDir("guild-hooks-repo-");

    const emptyRes = executeHandoffHooks({ repoPath, hooks: [], context: sampleContext });
    assert.deepEqual(emptyRes, { ok: true, results: [], targetPaths: [], changedPaths: [] });

    // append with createIfMissing: false fails with HANDOFF_TARGET_MISSING and creates no dirs
    assert.throws(
      () =>
        executeHandoffHooks({
          repoPath,
          hooks: [
            {
              name: "missing-append",
              path: "docs/nested/changelog.md",
              mode: "append",
              template: "## {{date}} #{{issue_number}}\n",
              createIfMissing: false,
            },
          ],
          context: sampleContext,
        }),
      { code: "HANDOFF_TARGET_MISSING" }
    );
    assert.equal(fs.existsSync(path.join(repoPath, "docs")), false);

    // prepend_after_marker on missing file fails with HANDOFF_TARGET_MISSING
    assert.throws(
      () =>
        executeHandoffHooks({
          repoPath,
          hooks: [
            {
              name: "missing-prepend",
              path: "docs/notes/progress.md",
              mode: "prepend_after_marker",
              marker: "<!-- GUILD:HANDOFF -->",
              template: "## {{date}}\n",
              createIfMissing: false,
            },
          ],
          context: sampleContext,
        }),
      { code: "HANDOFF_TARGET_MISSING" }
    );

    // append with createIfMissing: true creates nested directories and redacts secrets
    const res = executeHandoffHooks({
      repoPath,
      hooks: [
        {
          name: "create-changelog",
          path: "docs/nested/changelog.md",
          mode: "append",
          template: "## {{date}} — {{pr_title}}\n{{pr_summary}}\n",
          createIfMissing: true,
        },
      ],
      context: sampleContext,
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.targetPaths, ["docs/nested/changelog.md"]);
    assert.deepEqual(res.changedPaths, ["docs/nested/changelog.md"]);
    assert.deepEqual(res.results, [
      {
        name: "create-changelog",
        path: "docs/nested/changelog.md",
        mode: "append",
        changed: true,
        created: true,
      },
    ]);

    const written = fs.readFileSync(path.join(repoPath, "docs/nested/changelog.md"), "utf8");
    assert.equal(written, "## 2026-12-14 — [Issue #3] Handoff hooks\nSummary with [REDACTED]\n");
  });

  it("rejects non-regular targets (directories) with HANDOFF_TARGET_NOT_FILE", () => {
    const repoPath = makeTempDir("guild-hooks-dir-target-");
    fs.mkdirSync(path.join(repoPath, "docs", "progress-dir"), { recursive: true });

    assert.throws(
      () =>
        executeHandoffHooks({
          repoPath,
          hooks: [
            {
              name: "dir-target",
              path: "docs/progress-dir",
              mode: "append",
              template: "## {{date}}\n",
              createIfMissing: true,
            },
          ],
          context: sampleContext,
        }),
      (err) => {
        assert.equal(err.code, "HANDOFF_TARGET_NOT_FILE");
        assert.equal(err.targetPath, "docs/progress-dir");
        return true;
      }
    );
  });

  it("enforces transactional zero-write atomicity when a later hook fails", () => {
    const repoPath = makeTempDir("guild-hooks-tx-");
    const firstPath = path.join(repoPath, "docs", "first.md");
    const secondPath = path.join(repoPath, "docs", "second.md");
    fs.mkdirSync(path.dirname(firstPath), { recursive: true });
    const firstOriginal = "# First\n<!-- GUILD:HANDOFF -->\n## Existing\n";
    const secondOriginal = "# Second\nNo marker present\n";
    fs.writeFileSync(firstPath, firstOriginal, "utf8");
    fs.writeFileSync(secondPath, secondOriginal, "utf8");

    assert.throws(
      () =>
        executeHandoffHooks({
          repoPath,
          hooks: [
            {
              name: "hook-1-modify",
              path: "docs/first.md",
              mode: "prepend_after_marker",
              marker: "<!-- GUILD:HANDOFF -->",
              template: "## Entry from hook 1\n",
              createIfMissing: false,
            },
            {
              name: "hook-2-create",
              path: "docs/new-dir/created.md",
              mode: "append",
              template: "## Created entry\n",
              createIfMissing: true,
            },
            {
              name: "hook-3-fail",
              path: "docs/second.md",
              mode: "prepend_after_marker",
              marker: "<!-- MISSING -->",
              template: "## Will fail\n",
              createIfMissing: false,
            },
          ],
          context: sampleContext,
        }),
      { code: "HANDOFF_MARKER_NOT_FOUND" }
    );

    // Zero filesystem writes occurred for earlier hooks
    assert.equal(fs.readFileSync(firstPath, "utf8"), firstOriginal);
    assert.equal(fs.readFileSync(secondPath, "utf8"), secondOriginal);
    assert.equal(fs.existsSync(path.join(repoPath, "docs", "new-dir")), false);
  });

  it("composes multiple hooks sequentially on the same file (including mixed case on win32)", () => {
    const repoPath = makeTempDir("guild-hooks-compose-");
    const logPath = path.join(repoPath, "docs", "notes", "progress.md");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, "# Progress\n<!-- GUILD:HANDOFF -->\n## Earlier\n", "utf8");

    const secondPath =
      process.platform === "win32" ? "docs/Notes/Progress.md" : "docs/notes/progress.md";

    const res = executeHandoffHooks({
      repoPath,
      hooks: [
        {
          name: "first-prepend",
          path: "docs/notes/progress.md",
          mode: "prepend_after_marker",
          marker: "<!-- GUILD:HANDOFF -->",
          template: "## Issue #{{issue_number}} Entry 1\n",
          createIfMissing: false,
        },
        {
          name: "second-append",
          path: secondPath,
          mode: "append",
          template: "## Footer ({{quest_id}})\n",
          createIfMissing: false,
        },
      ],
      context: sampleContext,
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.targetPaths, ["docs/notes/progress.md"]);
    assert.deepEqual(res.changedPaths, ["docs/notes/progress.md"]);
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].changed, true);
    assert.equal(res.results[1].changed, true);

    assert.equal(
      fs.readFileSync(logPath, "utf8"),
      "# Progress\n<!-- GUILD:HANDOFF -->\n## Issue #3 Entry 1\n## Earlier\n## Footer (q-3)\n"
    );
  });

  it("rejects traversal, non-directory parents, and symlink/prefix-boundary escapes with HANDOFF_PATH_ESCAPE", () => {
    const tempRoot = makeTempDir("guild-hooks-escape-");
    const repoPath = path.join(tempRoot, "repo");
    // Sibling directory sharing exact string prefix with repoPath
    const evilRepoPath = path.join(tempRoot, "repo-evil");
    fs.mkdirSync(path.join(repoPath, "docs"), { recursive: true });
    fs.mkdirSync(evilRepoPath, { recursive: true });

    const evilFile = path.join(evilRepoPath, "log.md");
    fs.writeFileSync(evilFile, "# Evil\n", "utf8");

    // 1. Direct traversal attempt
    assert.throws(
      () =>
        executeHandoffHooks({
          repoPath,
          hooks: [
            {
              name: "traversal",
              path: "../repo-evil/log.md",
              mode: "append",
              template: "pwned\n",
              createIfMissing: false,
            },
          ],
          context: sampleContext,
        }),
      { code: "HANDOFF_PATH_ESCAPE" }
    );

    // 2. Non-directory intermediate component (regular file where a parent dir is expected)
    fs.writeFileSync(path.join(repoPath, "docs", "blocker"), "not a directory\n", "utf8");
    assert.throws(
      () =>
        executeHandoffHooks({
          repoPath,
          hooks: [
            {
              name: "file-as-parent",
              path: "docs/blocker/log.md",
              mode: "append",
              template: "entry\n",
              createIfMissing: true,
            },
          ],
          context: sampleContext,
        }),
      { code: "HANDOFF_PATH_ESCAPE" }
    );

    // 3. Parent directory symlink / NTFS junction pointing to sibling prefix-boundary directory `repo-evil`
    const dirLink = path.join(repoPath, "docs", "escape-dir");
    let dirLinkCreated = false;
    try {
      fs.symlinkSync(evilRepoPath, dirLink, process.platform === "win32" ? "junction" : "dir");
      dirLinkCreated = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") {
        throw err;
      }
    }
    if (dirLinkCreated) {
      assert.throws(
        () =>
          executeHandoffHooks({
            repoPath,
            hooks: [
              {
                name: "dir-symlink-escape",
                path: "docs/escape-dir/log.md",
                mode: "append",
                template: "escaped\n",
                createIfMissing: false,
              },
            ],
            context: sampleContext,
          }),
        { code: "HANDOFF_PATH_ESCAPE" }
      );
      // Confirm sibling file was never touched
      assert.equal(fs.readFileSync(evilFile, "utf8"), "# Evil\n");
    }

    // 4. Target file symlink (valid + broken) guarded for unprivileged Windows environments
    const fileLink = path.join(repoPath, "docs", "escape-file.md");
    const brokenLink = path.join(repoPath, "docs", "broken-link.md");
    let fileLinksCreated = false;
    try {
      fs.symlinkSync(evilFile, fileLink, "file");
      fs.symlinkSync(path.join(evilRepoPath, "does-not-exist.md"), brokenLink, "file");
      fileLinksCreated = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") {
        throw err;
      }
    }
    if (fileLinksCreated) {
      assert.throws(
        () =>
          executeHandoffHooks({
            repoPath,
            hooks: [
              {
                name: "file-symlink-escape",
                path: "docs/escape-file.md",
                mode: "append",
                template: "escaped\n",
                createIfMissing: false,
              },
            ],
            context: sampleContext,
          }),
        { code: "HANDOFF_PATH_ESCAPE" }
      );

      assert.throws(
        () =>
          executeHandoffHooks({
            repoPath,
            hooks: [
              {
                name: "broken-symlink-escape",
                path: "docs/broken-link.md",
                mode: "append",
                template: "escaped\n",
                createIfMissing: true,
              },
            ],
            context: sampleContext,
          }),
        { code: "HANDOFF_PATH_ESCAPE" }
      );

      assert.equal(fs.readFileSync(evilFile, "utf8"), "# Evil\n");
      assert.equal(fs.existsSync(path.join(evilRepoPath, "does-not-exist.md")), false);
    }
  });
});
