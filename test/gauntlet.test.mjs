import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  injectDockerQuestLabel,
  distillFailureExcerpt,
  runPreflight,
  runGauntlet,
} from "../src/core/gauntlet.mjs";
import {
  checkAuth,
  listOpenIssues,
  viewIssue,
  findOpenPullRequest,
  createPullRequest,
  viewPullRequestState,
  commentOnIssue,
} from "../src/core/github.mjs";

function makeTempDir(prefix = "guild-gauntlet-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeNodeCmd(code) {
  return [process.execPath, "-e", code];
}

test("injectDockerQuestLabel splices --label at index 3 for docker compose run without mutating input", () => {
  const original = ["docker", "compose", "run", "--rm", "-e", "MIX_ENV=test", "api", "mix", "test"];
  const snapshot = [...original];

  const labeled = injectDockerQuestLabel(original, "ticket-rush-issue-4-20261202-150012-a1b2");
  assert.deepEqual(original, snapshot);
  assert.deepEqual(labeled, [
    "docker",
    "compose",
    "run",
    "--label",
    "guild.quest=ticket-rush-issue-4-20261202-150012-a1b2",
    "--rm",
    "-e",
    "MIX_ENV=test",
    "api",
    "mix",
    "test",
  ]);

  const execCmd = ["docker", "compose", "exec", "-T", "db", "pg_isready"];
  const execResult = injectDockerQuestLabel(execCmd, "q-123");
  assert.deepEqual(execResult, execCmd);
  assert.notEqual(execResult, execCmd);

  const nonDocker = ["npm", "test"];
  assert.deepEqual(injectDockerQuestLabel(nonDocker, "q-123"), ["npm", "test"]);

  assert.deepEqual(injectDockerQuestLabel(original, null), original);
  assert.deepEqual(injectDockerQuestLabel(original, ""), original);
});

test("distillFailureExcerpt allocates equal shares keeping tail lines within maxBytes", () => {
  assert.equal(distillFailureExcerpt([], 12288), "");

  const bigOut1 = Array.from({ length: 400 }, (_, i) => `test-line-${i + 1}: ${"x".repeat(40)}`).join("\n");
  const bigOut2 = Array.from({ length: 400 }, (_, i) => `compile-warn-${i + 1}: ${"y".repeat(40)}`).join("\n");

  const excerpt = distillFailureExcerpt(
    [
      { name: "test", exitCode: 1, output: bigOut1 },
      { name: "compile-strict", exitCode: 2, output: bigOut2 },
    ],
    12288
  );

  assert.ok(Buffer.byteLength(excerpt, "utf8") <= 12288);
  assert.ok(excerpt.includes("[command: test exit=1]"));
  assert.ok(excerpt.includes("[command: compile-strict exit=2]"));

  // Tail lines are preserved while early lines are dropped
  assert.ok(excerpt.includes("test-line-400:"));
  assert.ok(!excerpt.includes("test-line-1:"));
  assert.ok(excerpt.includes("compile-warn-400:"));
  assert.ok(!excerpt.includes("compile-warn-1:"));

  const [firstPart, secondPart] = excerpt.split("\n\n");
  assert.ok(Buffer.byteLength(firstPart, "utf8") <= 6144);
  assert.ok(Buffer.byteLength(secondPart, "utf8") <= 6144);
});

test("runPreflight returns ok on success, redacts secrets, and reports failure/timeout cleanly", async () => {
  const tmpDir = makeTempDir();
  try {
    const logFile = path.join(tmpDir, "logs", "preflight.log");
    const secret = "super-secret-pg-pass-1234";

    const okRes = await runPreflight({
      preflightCmd: makeNodeCmd(`console.log("db ok token=${secret}");`),
      repoPath: tmpDir,
      logFile,
      secretValues: [secret],
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.ok(!okRes.stdoutText.includes(secret));
    assert.ok(okRes.stdoutText.includes("[REDACTED]"));
    const logText = fs.readFileSync(logFile, "utf8");
    assert.ok(!logText.includes(secret));
    assert.ok(logText.includes("[REDACTED]"));

    const failRes = await runPreflight({
      preflightCmd: makeNodeCmd(`console.error("pg_isready failed ${secret}"); process.exit(2);`),
      repoPath: tmpDir,
      secretValues: [secret],
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 2);
    assert.ok(!failRes.stderrText.includes(secret));
    assert.ok(!failRes.summary.includes(secret));
    assert.ok(failRes.summary.includes("exit 2"));

    const timeoutRes = await runPreflight({
      preflightCmd: makeNodeCmd("setTimeout(() => {}, 5000);"),
      repoPath: tmpDir,
      timeoutMs: 150,
    });
    assert.equal(timeoutRes.ok, false);
    assert.ok(timeoutRes.summary.includes("timed out"));

    const unconfigured = await runPreflight({
      preflightCmd: null,
      repoPath: tmpDir,
    });
    assert.equal(unconfigured.ok, true);
    assert.equal(unconfigured.exitCode, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runGauntlet routes preflight failure without running commands and writes report", async () => {
  const tmpDir = makeTempDir();
  try {
    const reportOutPath = path.join(tmpDir, "artifacts", "gauntlet-report-1.json");
    const logFile = path.join(tmpDir, "logs", "gauntlet-1.log");
    const markerFile = path.join(tmpDir, "should-not-exist.txt");

    const manifest = {
      timeoutsSec: { gauntlet: 30 },
      gauntlet: {
        preflightCmd: makeNodeCmd('console.error("db down"); process.exit(1);'),
        commands: [
          {
            name: "test",
            cmd: makeNodeCmd(`require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran");`),
            required: true,
          },
        ],
      },
    };

    const report = await runGauntlet({
      manifest,
      repoPath: tmpDir,
      questId: "q-preflight-fail",
      attempt: 1,
      logFile,
      reportOutPath,
    });

    assert.equal(report.schemaVersion, 1);
    assert.equal(report.attempt, 1);
    assert.equal(report.verdict, "FAIL");
    assert.equal(report.preflightOk, false);
    assert.deepEqual(report.commands, []);
    assert.ok(report.excerpt.includes("[command: preflight exit=1]"));
    assert.ok(report.excerpt.includes("db down"));
    assert.equal(report.logPath, logFile);
    assert.equal(fs.existsSync(markerFile), false);

    const diskReport = JSON.parse(fs.readFileSync(reportOutPath, "utf8"));
    assert.deepEqual(diskReport, report);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runGauntlet honors continueOnFail, stops immediately when false, and preserves PASS for required: false", async () => {
  const tmpDir = makeTempDir();
  try {
    // 1. continueOnFail: true runs subsequent command and collects both excerpts
    const secret = "ghp_1234567890abcdefghijklmn";
    const verboseLines = [];
    const report1Path = path.join(tmpDir, "report1.json");
    const log1Path = path.join(tmpDir, "gauntlet1.log");

    const manifestContinue = {
      timeoutsSec: { gauntlet: 30 },
      gauntlet: {
        commands: [
          {
            name: "test",
            cmd: makeNodeCmd(`console.log("line1"); console.error("test failed ${secret}"); process.exit(1);`),
            required: true,
            continueOnFail: true,
          },
          {
            name: "compile-strict",
            cmd: makeNodeCmd('console.error("warning treated as error"); process.exit(2);'),
            required: true,
            continueOnFail: false,
          },
          {
            name: "format-check",
            cmd: makeNodeCmd('console.log("should not run after compile-strict");'),
            required: false,
          },
        ],
      },
    };

    const report1 = await runGauntlet({
      manifest: manifestContinue,
      repoPath: tmpDir,
      questId: "q-1",
      attempt: 1,
      logFile: log1Path,
      reportOutPath: report1Path,
      secretValues: [secret],
      onVerboseLine: (line, stream) => verboseLines.push({ line, stream }),
    });

    assert.equal(report1.verdict, "FAIL");
    assert.equal(report1.preflightOk, true);
    assert.equal(report1.commands.length, 2);
    assert.equal(report1.commands[0].name, "test");
    assert.equal(report1.commands[0].passed, false);
    assert.equal(report1.commands[0].exitCode, 1);
    assert.equal(report1.commands[1].name, "compile-strict");
    assert.equal(report1.commands[1].passed, false);
    assert.equal(report1.commands[1].exitCode, 2);
    assert.ok(report1.excerpt.includes("[command: test exit=1]"));
    assert.ok(report1.excerpt.includes("[command: compile-strict exit=2]"));
    assert.ok(!report1.excerpt.includes(secret));
    assert.ok(report1.excerpt.includes("[REDACTED]"));

    const log1 = fs.readFileSync(log1Path, "utf8");
    assert.ok(!log1.includes(secret));
    assert.ok(verboseLines.some((v) => v.line.includes("[REDACTED]")));

    // 2. required: false failure keeps verdict PASS
    const report2Path = path.join(tmpDir, "report2.json");
    const manifestOptionalFail = {
      timeoutsSec: { gauntlet: 30 },
      gauntlet: {
        commands: [
          {
            name: "test",
            cmd: makeNodeCmd('console.log("all tests pass");'),
            required: true,
          },
          {
            name: "format-check",
            cmd: makeNodeCmd('console.error("needs formatting"); process.exit(1);'),
            required: false,
          },
        ],
      },
    };

    const report2 = await runGauntlet({
      manifest: manifestOptionalFail,
      repoPath: tmpDir,
      questId: "q-2",
      attempt: 2,
      reportOutPath: report2Path,
    });

    assert.equal(report2.verdict, "PASS");
    assert.equal(report2.preflightOk, true);
    assert.equal(report2.commands.length, 2);
    assert.equal(report2.commands[0].passed, true);
    assert.equal(report2.commands[1].required, false);
    assert.equal(report2.commands[1].passed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runGauntlet splices docker quest label and forwards gauntlet timeout", async () => {
  const calls = [];
  const manifest = {
    timeoutsSec: { gauntlet: 120 },
    gauntlet: {
      preflightCmd: ["docker", "compose", "exec", "-T", "db", "pg_isready"],
      commands: [
        {
          name: "test",
          cmd: ["docker", "compose", "run", "--rm", "api", "mix", "test"],
          required: true,
        },
      ],
    },
  };

  const report = await runGauntlet({
    manifest,
    repoPath: "/tmp/repo",
    questId: "ticket-rush-issue-4-20261202-150012-abcd",
    attempt: 1,
    exec: async ({ command, args, cwd, timeoutMs }) => {
      calls.push({ command, args, cwd, timeoutMs });
      return { exitCode: 0, durationMs: 10, timedOut: false, stdoutText: "ok", stderrText: "" };
    },
  });

  assert.equal(report.verdict, "PASS");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ["compose", "exec", "-T", "db", "pg_isready"]);
  assert.deepEqual(calls[1].args, [
    "compose",
    "run",
    "--label",
    "guild.quest=ticket-rush-issue-4-20261202-150012-abcd",
    "--rm",
    "api",
    "mix",
    "test",
  ]);
  assert.equal(calls[1].cwd, "/tmp/repo");
  assert.equal(calls[1].timeoutMs, 120000);
});

test("github wrapper invokes exact gh CLI arguments and parses responses", async () => {
  const calls = [];
  const makeExec = (handler) => async (req) => {
    calls.push({ command: req.command, args: req.args, cwd: req.cwd });
    return handler(req);
  };

  // checkAuth success + redaction
  const authOk = await checkAuth({
    exec: makeExec(() => ({
      exitCode: 0,
      timedOut: false,
      stdoutText: "",
      stderrText: "Logged in to github.com using token ghp_1234567890abcdefghijklmn",
    })),
  });
  assert.equal(authOk.ok, true);
  assert.ok(!authOk.details.includes("ghp_123456"));
  assert.ok(authOk.details.includes("[REDACTED]"));
  assert.deepEqual(calls.at(-1).args, ["auth", "status"]);

  // checkAuth missing binary via real spawnProcess path
  const authMissing = await checkAuth({ ghBin: "nonexistent-gh-cli-binary-xyz" });
  assert.equal(authMissing.ok, false);
  assert.ok(authMissing.details.length > 0);

  // listOpenIssues
  const issues = await listOpenIssues("/repos/demo", {
    exec: makeExec(() => ({
      exitCode: 0,
      timedOut: false,
      stdoutText: JSON.stringify([
        {
          number: 4,
          title: "Phase 4 Boss",
          labels: [{ name: "boss" }, { name: "otp" }],
          state: "OPEN",
          url: "https://github.com/org/demo/issues/4",
          updatedAt: "2026-12-02T10:00:00Z",
        },
      ]),
      stderrText: "",
    })),
  });
  assert.deepEqual(calls.at(-1), {
    command: "gh",
    args: [
      "issue",
      "list",
      "--state",
      "open",
      "--limit",
      "50",
      "--json",
      "number,title,labels,state,url,updatedAt",
    ],
    cwd: "/repos/demo",
  });
  assert.deepEqual(issues, [
    {
      number: 4,
      title: "Phase 4 Boss",
      labels: ["boss", "otp"],
      state: "OPEN",
      url: "https://github.com/org/demo/issues/4",
      updatedAt: "2026-12-02T10:00:00Z",
    },
  ]);

  // viewIssue
  const issue = await viewIssue("/repos/demo", 4, {
    exec: makeExec(() => ({
      exitCode: 0,
      timedOut: false,
      stdoutText: JSON.stringify({
        number: 4,
        title: "Phase 4 Boss",
        body: "Implement EventArbiter",
        labels: [{ name: "boss" }],
        state: "OPEN",
        url: "https://github.com/org/demo/issues/4",
      }),
      stderrText: "",
    })),
  });
  assert.deepEqual(calls.at(-1).args, [
    "issue",
    "view",
    "4",
    "--json",
    "number,title,body,labels,state,url",
  ]);
  assert.equal(issue.body, "Implement EventArbiter");
  assert.deepEqual(issue.labels, ["boss"]);

  // findOpenPullRequest: empty -> null, non-empty -> { number, url }
  const noPr = await findOpenPullRequest("/repos/demo", "feature/issue-4", {
    exec: makeExec(() => ({ exitCode: 0, timedOut: false, stdoutText: "[]", stderrText: "" })),
  });
  assert.equal(noPr, null);
  assert.deepEqual(calls.at(-1).args, [
    "pr",
    "list",
    "--state",
    "open",
    "--head",
    "feature/issue-4",
    "--json",
    "number,url",
  ]);

  const foundPr = await findOpenPullRequest("/repos/demo", "feature/issue-4", {
    exec: makeExec(() => ({
      exitCode: 0,
      timedOut: false,
      stdoutText: JSON.stringify([{ number: 12, url: "https://github.com/org/demo/pull/12" }]),
      stderrText: "",
    })),
  });
  assert.deepEqual(foundPr, { number: 12, url: "https://github.com/org/demo/pull/12" });

  // createPullRequest
  const createdPr = await createPullRequest(
    {
      repoPath: "/repos/demo",
      base: "main",
      head: "feature/issue-4",
      title: "[Issue #4] Phase 4 Boss",
      bodyFile: "/tmp/pr-body.md",
    },
    {
      exec: makeExec(() => ({
        exitCode: 0,
        timedOut: false,
        stdoutText: "https://github.com/org/demo/pull/19\n",
        stderrText: "",
      })),
    }
  );
  assert.deepEqual(calls.at(-1).args, [
    "pr",
    "create",
    "--base",
    "main",
    "--head",
    "feature/issue-4",
    "--title",
    "[Issue #4] Phase 4 Boss",
    "--body-file",
    "/tmp/pr-body.md",
  ]);
  assert.deepEqual(createdPr, { number: 19, url: "https://github.com/org/demo/pull/19" });

  // viewPullRequestState
  const prState = await viewPullRequestState("/repos/demo", 19, {
    exec: makeExec(() => ({
      exitCode: 0,
      timedOut: false,
      stdoutText: JSON.stringify({
        number: 19,
        url: "https://github.com/org/demo/pull/19",
        state: "MERGED",
      }),
      stderrText: "",
    })),
  });
  assert.deepEqual(calls.at(-1).args, [
    "pr",
    "view",
    "19",
    "--json",
    "number,url,state",
  ]);
  assert.deepEqual(prState, {
    number: 19,
    url: "https://github.com/org/demo/pull/19",
    state: "MERGED",
  });

  // commentOnIssue: parses URL and passes exact gh CLI arguments
  const postedComment = await commentOnIssue(
    {
      repoPath: "/repos/demo",
      issueNumber: 12,
      bodyFile: "/tmp/comment.md",
    },
    {
      exec: makeExec(() => ({
        exitCode: 0,
        timedOut: false,
        stdoutText: "https://github.com/org/demo/issues/12#issuecomment-999\n",
        stderrText: "",
      })),
    }
  );
  assert.deepEqual(calls.at(-1), {
    command: "gh",
    args: ["issue", "comment", "12", "--body-file", "/tmp/comment.md"],
    cwd: "/repos/demo",
  });
  assert.deepEqual(postedComment, {
    number: 12,
    url: "https://github.com/org/demo/issues/12#issuecomment-999",
  });

  // commentOnIssue: empty stdout returns empty url cleanly
  const commentNoUrl = await commentOnIssue(
    {
      repoPath: "/repos/demo",
      issueNumber: 12,
      bodyFile: "/tmp/comment.md",
    },
    {
      exec: makeExec(() => ({
        exitCode: 0,
        timedOut: false,
        stdoutText: "ok\n",
        stderrText: "",
      })),
    }
  );
  assert.deepEqual(commentNoUrl, { number: 12, url: "" });

  // commentOnIssue: validates arguments with TypeError
  await assert.rejects(
    () => commentOnIssue({ repoPath: "", issueNumber: 12, bodyFile: "/tmp/c.md" }),
    TypeError
  );
  await assert.rejects(
    () => commentOnIssue({ repoPath: "/repos/demo", issueNumber: 0, bodyFile: "/tmp/c.md" }),
    TypeError
  );
  await assert.rejects(
    () => commentOnIssue({ repoPath: "/repos/demo", issueNumber: 1.5, bodyFile: "/tmp/c.md" }),
    TypeError
  );
  await assert.rejects(
    () => commentOnIssue({ repoPath: "/repos/demo", issueNumber: 12, bodyFile: "  " }),
    TypeError
  );

  // commentOnIssue: redacts secrets on failure and handles timeouts
  const secretToken = "ghp_secretcommenttoken1234567890";
  await assert.rejects(
    () =>
      commentOnIssue(
        { repoPath: "/repos/demo", issueNumber: 12, bodyFile: "/tmp/c.md" },
        {
          secretValues: ["custom-secret-value-xyz"],
          exec: makeExec(() => ({
            exitCode: 1,
            timedOut: false,
            stdoutText: "",
            stderrText: `HTTP 401 with ${secretToken} and custom-secret-value-xyz`,
          })),
        }
      ),
    (err) => {
      assert.match(err.message, /gh issue comment 12 failed \(exit 1\)/);
      assert.equal(err.message.includes(secretToken), false);
      assert.equal(err.message.includes("custom-secret-value-xyz"), false);
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    }
  );

  await assert.rejects(
    () =>
      commentOnIssue(
        { repoPath: "/repos/demo", issueNumber: 12, bodyFile: "/tmp/c.md" },
        {
          exec: makeExec(() => ({
            exitCode: null,
            timedOut: true,
            stdoutText: "",
            stderrText: "",
          })),
        }
      ),
    /gh issue comment 12 timed out/
  );
});

test("runGauntlet populates failureSummary from real node --test subprocess and > 12 KB logs with strict JSON round-trip", async () => {
  const tmpDir = makeTempDir("guild-gauntlet-summary-");
  try {
    fs.mkdirSync(path.join(tmpDir, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "test", "real-fail.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        "",
        'test("computes sum accurately", () => {',
        "  assert.strictEqual(1 + 1, 3);",
        "});",
        "",
      ].join("\n"),
      "utf8"
    );

    const reportOutPath = path.join(tmpDir, "artifacts", "gauntlet-report-1.json");
    const report = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 30 },
        gauntlet: {
          commands: [
            {
              name: "test",
              cmd: [process.execPath, "--test", "test/real-fail.test.mjs"],
              required: true,
            },
          ],
        },
      },
      repoPath: tmpDir,
      questId: "q-real-node-test",
      attempt: 1,
      reportOutPath,
    });

    assert.equal(report.verdict, "FAIL");
    assert.ok(report.failureSummary);
    assert.equal(report.failureSummary.failures.length, 1);
    assert.equal(report.failureSummary.failures[0].name, "computes sum accurately");
    assert.equal(report.failureSummary.failures[0].file, "test/real-fail.test.mjs");
    assert.equal(report.failureSummary.failures[0].line, 4);
    assert.ok(report.failureSummary.failures[0].reason.includes("2 !== 3"));
    assert.equal(report.failureSummary.fallbackExcerpt, "");

    const diskReport = JSON.parse(fs.readFileSync(reportOutPath, "utf8"));
    assert.deepEqual(diskReport, report);

    // Simulated > 12 KB log where the failing test appears at the very beginning before tail truncation
    const hugeTrailingNoise = Array.from(
      { length: 400 },
      (_, i) => `    at noiseFrame${i} (node:internal/test_runner/test:${1000 + i}:7) ${"x".repeat(30)}`
    ).join("\n");
    assert.ok(Buffer.byteLength(hugeTrailingNoise, "utf8") > 12288);

    const earlyFailOutput = [
      "ℹ tests 50",
      "ℹ pass 49",
      "ℹ fail 1",
      "",
      "✖ failing tests:",
      "",
      `test at ${path.join(tmpDir, "test", "early.test.mjs")}:9:1`,
      "✖ early test before huge noise (1.0ms)",
      "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
      "",
      "  'a' !== 'b'",
      "",
      hugeTrailingNoise,
    ].join("\n");

    const bigReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 30 },
        gauntlet: {
          commands: [{ name: "test", cmd: ["node", "--test"], required: true }],
        },
      },
      repoPath: tmpDir,
      questId: "q-big-log",
      attempt: 1,
      exec: async () => ({
        exitCode: 1,
        durationMs: 50,
        timedOut: false,
        stdoutText: earlyFailOutput,
        stderrText: "",
      }),
    });

    assert.equal(bigReport.verdict, "FAIL");
    assert.equal(bigReport.excerpt.includes("early test before huge noise"), false);
    assert.equal(bigReport.failureSummary.failures.length, 1);
    assert.equal(bigReport.failureSummary.failures[0].name, "early test before huge noise");
    assert.equal(bigReport.failureSummary.failures[0].file, "test/early.test.mjs");
    assert.equal(bigReport.failureSummary.failures[0].line, 9);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runGauntlet combines test failure + compiler failure under continueOnFail, redacts secrets, and omits failureSummary on clean PASS", async () => {
  const tmpDir = makeTempDir("guild-gauntlet-multi-");
  try {
    const secret = "ghp_secretgauntletvalue12345678";
    const multiReportPath = path.join(tmpDir, "artifacts", "multi-report.json");

    const multiReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 30 },
        gauntlet: {
          commands: [
            { name: "test", cmd: ["node", "--test"], required: true, continueOnFail: true },
            { name: "compile-strict", cmd: ["mix", "compile"], required: true },
          ],
        },
      },
      repoPath: tmpDir,
      questId: "q-multi",
      attempt: 1,
      reportOutPath: multiReportPath,
      secretValues: [secret],
      exec: async ({ command }) => {
        if (command === "node") {
          return {
            exitCode: 1,
            durationMs: 40,
            timedOut: false,
            stdoutText: [
              "ℹ tests 4",
              "ℹ pass 3",
              "ℹ fail 1",
              "✖ failing tests:",
              "test at test/auth.test.mjs:12:1",
              `✖ rejects token ${secret} (1.0ms)`,
              `  AssertionError: leaked ${secret}`,
            ].join("\n"),
            stderrText: "",
          };
        }
        return {
          exitCode: 2,
          durationMs: 25,
          timedOut: false,
          stdoutText: "",
          stderrText: `error: unused variable while checking ${secret}`,
        };
      },
    });

    assert.equal(multiReport.verdict, "FAIL");
    assert.equal(multiReport.failureSummary.failures.length, 1);
    assert.equal(multiReport.failureSummary.failures[0].command, "test");
    assert.ok(multiReport.failureSummary.fallbackExcerpt.includes("[command: compile-strict exit=2]"));
    assert.ok(multiReport.failureSummary.fallbackExcerpt.includes("error: unused variable"));

    const jsonText = JSON.stringify(multiReport);
    assert.equal(jsonText.includes(secret), false);
    assert.ok(jsonText.includes("[REDACTED]"));
    assert.deepEqual(JSON.parse(fs.readFileSync(multiReportPath, "utf8")), multiReport);

    // Clean pass omits failureSummary completely
    const passReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 30 },
        gauntlet: {
          commands: [{ name: "test", cmd: ["node", "--test"], required: true }],
        },
      },
      repoPath: tmpDir,
      questId: "q-pass",
      attempt: 1,
      exec: async () => ({
        exitCode: 0,
        durationMs: 10,
        timedOut: false,
        stdoutText: "ok",
        stderrText: "",
      }),
    });

    assert.equal(passReport.verdict, "PASS");
    assert.equal(Object.hasOwn(passReport, "failureSummary"), false);
    assert.equal(Object.hasOwn(passReport, "failureKind"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runPreflight and runGauntlet classify timedOut and failureKind accurately across preflight, timeout, mixed, and optional failures", async () => {
  const tmpDir = makeTempDir("guild-gauntlet-kind-");
  try {
    // 1. runPreflight reports timedOut: false when unconfigured and timedOut: true on timeout
    const unconfiguredPreflight = await runPreflight({
      preflightCmd: null,
      repoPath: tmpDir,
    });
    assert.equal(unconfiguredPreflight.ok, true);
    assert.equal(unconfiguredPreflight.timedOut, false);

    const timedOutPreflight = await runPreflight({
      preflightCmd: ["node", "-e", "setTimeout(() => {}, 5000)"],
      repoPath: tmpDir,
      timeoutMs: 100,
      exec: async () => ({
        exitCode: null,
        durationMs: 100,
        timedOut: true,
        stdoutText: "",
        stderrText: "",
      }),
    });
    assert.equal(timedOutPreflight.ok, false);
    assert.equal(timedOutPreflight.timedOut, true);

    // 2. Preflight failure -> failureKind: "preflight"
    const preflightFailReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 10 },
        gauntlet: {
          preflightCmd: ["db-check"],
          commands: [{ name: "test", cmd: ["node", "--test"], required: true }],
        },
      },
      repoPath: tmpDir,
      attempt: 1,
      exec: async () => ({
        exitCode: 1,
        durationMs: 15,
        timedOut: false,
        stdoutText: "",
        stderrText: "db unavailable",
      }),
    });
    assert.equal(preflightFailReport.verdict, "FAIL");
    assert.equal(preflightFailReport.preflightOk, false);
    assert.equal(preflightFailReport.failureKind, "preflight");

    // 3. Required command timeout -> failureKind: "timeout" & commands[0].timedOut === true
    const timeoutReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 1 },
        gauntlet: {
          commands: [{ name: "slow-tests", cmd: ["node", "--test"], required: true }],
        },
      },
      repoPath: tmpDir,
      attempt: 1,
      exec: async () => ({
        exitCode: null,
        durationMs: 1000,
        timedOut: true,
        stdoutText: "hanging...",
        stderrText: "",
      }),
    });
    assert.equal(timeoutReport.verdict, "FAIL");
    assert.equal(timeoutReport.failureKind, "timeout");
    assert.equal(timeoutReport.commands[0].timedOut, true);
    assert.equal(timeoutReport.commands[0].passed, false);

    // 4. Non-zero exit code -> failureKind: "command_failure"
    const exitFailReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 10 },
        gauntlet: {
          commands: [{ name: "test", cmd: ["node", "--test"], required: true }],
        },
      },
      repoPath: tmpDir,
      attempt: 1,
      exec: async () => ({
        exitCode: 1,
        durationMs: 25,
        timedOut: false,
        stdoutText: "assertion failed",
        stderrText: "",
      }),
    });
    assert.equal(exitFailReport.verdict, "FAIL");
    assert.equal(exitFailReport.failureKind, "command_failure");
    assert.equal(exitFailReport.commands[0].timedOut, false);

    // 5. Mixed failures under continueOnFail: true (required exit failure + required timeout) -> "command_failure"
    let callIdx = 0;
    const mixedReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 10 },
        gauntlet: {
          commands: [
            { name: "unit", cmd: ["node", "unit"], required: true, continueOnFail: true },
            { name: "e2e", cmd: ["node", "e2e"], required: true },
          ],
        },
      },
      repoPath: tmpDir,
      attempt: 1,
      exec: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return { exitCode: 1, durationMs: 20, timedOut: false, stdoutText: "unit failed", stderrText: "" };
        }
        return { exitCode: null, durationMs: 1000, timedOut: true, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(mixedReport.verdict, "FAIL");
    assert.equal(mixedReport.failureKind, "command_failure");
    assert.equal(mixedReport.commands[0].timedOut, false);
    assert.equal(mixedReport.commands[1].timedOut, true);

    // 6. Optional exit failure + required timeout -> failureKind: "timeout"
    let optIdx = 0;
    const optPlusTimeout = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 10 },
        gauntlet: {
          commands: [
            { name: "lint", cmd: ["node", "lint"], required: false },
            { name: "test", cmd: ["node", "test"], required: true },
          ],
        },
      },
      repoPath: tmpDir,
      attempt: 1,
      exec: async () => {
        optIdx += 1;
        if (optIdx === 1) {
          return { exitCode: 1, durationMs: 15, timedOut: false, stdoutText: "lint warn", stderrText: "" };
        }
        return { exitCode: null, durationMs: 1000, timedOut: true, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(optPlusTimeout.verdict, "FAIL");
    assert.equal(optPlusTimeout.failureKind, "timeout");
    assert.equal(optPlusTimeout.commands[0].timedOut, false);
    assert.equal(optPlusTimeout.commands[1].timedOut, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runGauntlet and runPreflight apply composeContext startupCmd, -p/-f args, and secret redaction", async () => {
  const tmpDir = makeTempDir("guild-gauntlet-compose-");
  try {
    const executed = [];
    const progressEvents = [];
    const logFile = path.join(tmpDir, "logs", "gauntlet-compose.log");
    const reportOutPath = path.join(tmpDir, "artifacts", "gauntlet-report-1.json");
    const composeSecret = "super-secret-compose-db-pass-9999";

    const composeContext = {
      projectName: "demo-q2",
      composeFiles: ["/wt/docker-compose.yml", "/runtime/compose/abcd1234/docker-compose.guild.override.yml"],
      env: {
        COMPOSE_PROJECT_NAME: "demo-q2",
        DATABASE_PASSWORD: composeSecret,
        POSTGRES_PORT: "5632",
      },
      startupCmd: ["docker", "compose", "up", "-d", "db"],
    };

    const report = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 30 },
        gauntlet: {
          preflightCmd: ["docker", "compose", "exec", "-T", "db", "pg_isready"],
          commands: [
            {
              name: "test",
              cmd: ["docker", "compose", "run", "--rm", "api", "npm", "test"],
              required: true,
            },
          ],
        },
      },
      repoPath: tmpDir,
      questId: "demo-issue-6-20261222-120000-abcd",
      attempt: 1,
      logFile,
      reportOutPath,
      composeContext,
      onProgress: (ev) => progressEvents.push(ev),
      exec: async ({ command, args, env }) => {
        executed.push({ command, args, env });
        return {
          exitCode: 0,
          durationMs: 12,
          timedOut: false,
          stdoutText: `ok secret=${composeSecret}`,
          stderrText: "",
        };
      },
    });

    assert.equal(report.verdict, "PASS");
    assert.equal(executed.length, 3);

    // 1) startupCmd runs first with -p and -f injected
    assert.equal(executed[0].command, "docker");
    assert.deepEqual(executed[0].args, [
      "compose",
      "-p",
      "demo-q2",
      "-f",
      "/wt/docker-compose.yml",
      "-f",
      "/runtime/compose/abcd1234/docker-compose.guild.override.yml",
      "up",
      "-d",
      "db",
    ]);
    assert.equal(executed[0].env.POSTGRES_PORT, "5632");

    // 2) preflightCmd gets -p and -f
    assert.deepEqual(executed[1].args, [
      "compose",
      "-p",
      "demo-q2",
      "-f",
      "/wt/docker-compose.yml",
      "-f",
      "/runtime/compose/abcd1234/docker-compose.guild.override.yml",
      "exec",
      "-T",
      "db",
      "pg_isready",
    ]);

    // 3) docker compose run preserves --label after run AND has -p/-f before run
    assert.deepEqual(executed[2].args, [
      "compose",
      "-p",
      "demo-q2",
      "-f",
      "/wt/docker-compose.yml",
      "-f",
      "/runtime/compose/abcd1234/docker-compose.guild.override.yml",
      "run",
      "--label",
      "guild.quest=demo-issue-6-20261222-120000-abcd",
      "--rm",
      "api",
      "npm",
      "test",
    ]);

    // Progress step emitted for startup
    assert.ok(progressEvents.some((e) => e.type === "step_started" && e.step === "gauntlet:startup"));
    assert.ok(progressEvents.some((e) => e.type === "step_completed" && e.step === "gauntlet:startup"));

    // Secret from composeContext.env is redacted in logs
    const logText = fs.readFileSync(logFile, "utf8");
    assert.ok(!logText.includes(composeSecret));

    // Startup command failure aborts before preflight and returns failureKind: "preflight"
    let failCalls = 0;
    const failReport = await runGauntlet({
      manifest: {
        timeoutsSec: { gauntlet: 30 },
        gauntlet: {
          preflightCmd: ["docker", "compose", "exec", "-T", "db", "pg_isready"],
          commands: [{ name: "test", cmd: ["node", "-v"], required: true }],
        },
      },
      repoPath: tmpDir,
      questId: "demo-issue-6-20261222-120000-abcd",
      attempt: 1,
      composeContext,
      exec: async () => {
        failCalls += 1;
        return {
          exitCode: 1,
          durationMs: 15,
          timedOut: false,
          stdoutText: "",
          stderrText: `startup exploded with ${composeSecret}`,
        };
      },
    });

    assert.equal(failCalls, 1);
    assert.equal(failReport.verdict, "FAIL");
    assert.equal(failReport.preflightOk, false);
    assert.equal(failReport.failureKind, "preflight");
    assert.ok(!failReport.excerpt.includes(composeSecret));
    assert.ok(failReport.excerpt.includes("[REDACTED]"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
