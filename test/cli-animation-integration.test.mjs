import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  createSignalHandler,
  formatHelpText,
  parseGuildCliArgs,
} from "../bin/guild.mjs";
import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { stripAnsi } from "../src/cli/animator.mjs";
import { runBardCommand } from "../src/commands/bard.mjs";
import { runDoctorCommand } from "../src/commands/doctor.mjs";
import { runQuestCommand } from "../src/commands/quest.mjs";
import { createRateLimitedRunner } from "../src/fsm/engine.mjs";
import { runArtificerAttempt } from "../src/roles/artificer.mjs";
import { readState } from "../src/core/store.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];
let savedEnv = {};

function makeTempDir(prefix = "guild-cli-anim-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rawGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeTestCmd(jsCode) {
  return [process.execPath, "-e", jsCode];
}

function createBufferStream({ isTTY = false, columns = 80 } = {}) {
  const emitter = new EventEmitter();
  emitter.isTTY = isTTY;
  emitter.columns = columns;
  emitter.chunks = [];
  emitter.hasColors = () => isTTY;
  emitter.write = (chunk) => {
    emitter.chunks.push(String(chunk));
    return true;
  };
  emitter.output = () => emitter.chunks.join("");
  return emitter;
}

function setupTestEnv({
  repoSlug = "sample-repo",
  manifestOverrides = {},
  localConfigOverrides = {},
} = {}) {
  const root = makeTempDir();
  const bareDir = path.join(root, "origin.git");
  const repoDir = path.join(root, "repo");
  const guildRoot = path.join(root, "guild-root");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(guildRoot, { recursive: true });

  rawGit(bareDir, ["init", "--bare"]);
  rawGit(bareDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  rawGit(repoDir, ["init"]);
  rawGit(repoDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  rawGit(repoDir, ["config", "core.autocrlf", "false"]);
  rawGit(repoDir, ["config", "user.name", "Test User"]);
  rawGit(repoDir, ["config", "user.email", "test@example.com"]);

  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.mjs"), "export function value() { return 1; }\n", "utf8");
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "test", "app.test.mjs"),
    'import { value } from "../app.mjs";\nif (value() !== 1) process.exit(1);\n',
    "utf8"
  );

  rawGit(repoDir, ["add", "."]);
  rawGit(repoDir, ["commit", "--no-verify", "-m", "chore: initial commit"]);
  rawGit(repoDir, ["remote", "add", "origin", bareDir]);
  rawGit(repoDir, ["push", "-u", "origin", "main"]);

  fs.cpSync(path.join(REPO_ROOT, "prompts"), path.join(guildRoot, "prompts"), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "schemas"), path.join(guildRoot, "schemas"), { recursive: true });

  const manifest = {
    schemaVersion: 1,
    name: repoSlug,
    baseBranch: "main",
    branchTemplate: "feature/issue-{issue_number}-{slug}",
    commitStyle: "conventional",
    defaultLenses: ["zoom-out", "design"],
    illusionistEnabled: false,
    paladinEnabled: false,
    contextFiles: ["README.md"],
    protectedPaths: [".github/workflows/**"],
    testFilePatterns: ["test/**"],
    retryLimits: {
      spec: 3,
      illusionist: 3,
      gauntlet: 2,
      paladin: 2,
      maxArtificerAttempts: 3,
    },
    timeoutsSec: {
      sage: 30,
      goldfish: 30,
      illusionist: 30,
      artificer: 30,
      paladin: 30,
      gauntlet: 30,
      bard: 30,
    },
    gauntlet: {
      commands: [
        {
          name: "lint-optional",
          cmd: makeTestCmd("console.error('optional lint warn'); process.exit(1);"),
          required: false,
        },
        {
          name: "test",
          cmd: makeTestCmd("import('./test/app.test.mjs');"),
          required: true,
        },
      ],
    },
    ...manifestOverrides,
  };

  fs.mkdirSync(path.join(guildRoot, "repos"), { recursive: true });
  fs.writeFileSync(
    path.join(guildRoot, "repos", `${repoSlug}.json`),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  const localConfig = {
    schemaVersion: 1,
    defaultAdapter: "mock",
    model: null,
    effort: null,
    secretEnvVars: ["TEST_GUILD_SECRET"],
    adapters: { mock: {} },
    repos: {
      [repoSlug]: {
        repoPath: repoDir,
        gitGlobalArgs: [],
      },
    },
    ...localConfigOverrides,
  };
  fs.writeFileSync(
    path.join(guildRoot, "guild.local.json"),
    JSON.stringify(localConfig, null, 2) + "\n",
    "utf8"
  );

  return { root, bareDir, repoDir, guildRoot, repoSlug, manifest, localConfig };
}

function makeFakeGithub(overrides = {}) {
  const defaultIssue = {
    number: 19,
    title: "CLI interface",
    body: "Add animated personas to CLI.",
    labels: ["boss"],
    state: "OPEN",
    url: "https://github.com/example/sample-repo/issues/19",
  };
  const state = {
    issue: { ...defaultIssue, ...(overrides.issue ?? {}) },
    openPr: overrides.openPr ?? null,
    prState: overrides.prState ?? "OPEN",
  };

  return {
    state,
    async checkAuth() {
      return { ok: true, details: "Logged in as test-user" };
    },
    async listOpenIssues() {
      return overrides.openIssues ?? [state.issue];
    },
    async viewIssue(_repoPath, num) {
      return { ...state.issue, number: Number(num) };
    },
    async findOpenPullRequest() {
      return state.openPr;
    },
    async createPullRequest({ base, head, title }) {
      const pr = {
        number: 109,
        url: "https://github.com/example/sample-repo/pull/109",
        base,
        head,
        title,
      };
      state.openPr = pr;
      return { number: pr.number, url: pr.url };
    },
    async viewPullRequestState(_repoPath, prNumber) {
      return {
        number: Number(prNumber),
        url: state.openPr?.url ?? "https://github.com/example/sample-repo/pull/109",
        state: state.prState,
      };
    },
    async commentOnIssue() {
      return { id: "c-1", url: "https://github.com/example/sample-repo/issues/19#comment-1" };
    },
  };
}

beforeEach(() => {
  resetMockScenario();
  savedEnv = {
    CI: process.env.CI,
    GUILD_NO_ANIM: process.env.GUILD_NO_ANIM,
    NO_COLOR: process.env.NO_COLOR,
    TERM: process.env.TERM,
    WT_SESSION: process.env.WT_SESSION,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    LC_CTYPE: process.env.LC_CTYPE,
    TEST_GUILD_SECRET: process.env.TEST_GUILD_SECRET,
  };
  delete process.env.CI;
  delete process.env.GUILD_NO_ANIM;
  delete process.env.NO_COLOR;
  delete process.env.LC_ALL;
  delete process.env.LC_CTYPE;
  process.env.LANG = "en_US.UTF-8";
  process.env.TERM = "xterm-256color";
  process.env.WT_SESSION = "test-wt-session";
});

afterEach(() => {
  resetMockScenario();
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CLI flags, help text, Usage errors, and signal cleanup ordering", () => {
  it("parses --no-anim, documents it in formatHelpText(), and includes it in command Usage errors", async () => {
    const parsed = parseGuildCliArgs(["quest", "start", "--issue", "19", "--no-anim"]);
    assert.equal(parsed.values["no-anim"], true);

    const help = formatHelpText();
    assert.ok(help.includes("guild doctor") && help.includes("[--no-anim]"));
    assert.ok(help.includes("guild quest start") && help.includes("[--no-anim]"));
    assert.ok(help.includes("guild quest revise") && help.includes("[--no-anim]"));
    assert.ok(help.includes("guild quest approve") && help.includes("[--no-anim]"));
    assert.ok(help.includes("guild quest resume") && help.includes("[--no-anim]"));
    assert.ok(help.includes("guild bard") && help.includes("[--no-anim]"));

    for (const sub of ["revise", "approve", "resume"]) {
      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const res = await runQuestCommand({
        guildRoot: REPO_ROOT,
        positionals: ["quest", sub],
        values: {},
        stdout,
        stderr,
      });
      assert.equal(res.exitCode, 1);
      assert.ok(
        stderr.output().includes("[--no-anim]"),
        `Usage message for quest ${sub} should include [--no-anim]`
      );
    }

    const bardStderr = createBufferStream();
    const bardRes = await runBardCommand({
      guildRoot: REPO_ROOT,
      positionals: ["bard"],
      values: {},
      stdout: createBufferStream(),
      stderr: bardStderr,
    });
    assert.equal(bardRes.exitCode, 1);
    assert.ok(bardStderr.output().includes("[--no-anim]"));
  });

  it("invokes signalContext.onCleanup immediately before killTree/cleanupDocker and stays re-entrant-safe", async () => {
    const order = [];
    let cleanupCalls = 0;
    const signalContext = {
      activePids: new Set([4242]),
      activeQuestId: "quest-sig-19",
      activeQuestDir: null,
      activeState: null,
      releaseLock: () => order.push("releaseLock"),
      onCleanup: () => {
        cleanupCalls += 1;
        order.push(`onCleanup-${cleanupCalls}`);
      },
    };

    const handler = createSignalHandler(signalContext, {
      killTree: async () => {
        order.push("killTree");
      },
      cleanupDocker: async () => {
        order.push("cleanupDocker");
      },
      exitFn: (code) => {
        order.push(`exit-${code}`);
      },
    });

    await Promise.all([handler(), handler()]);

    assert.equal(order[0], "onCleanup-1", "onCleanup must run before child-process/Docker teardown");
    assert.ok(order.indexOf("onCleanup-1") < order.indexOf("killTree"));
    assert.ok(order.indexOf("killTree") < order.indexOf("cleanupDocker"));
    assert.equal(order[order.length - 1], "exit-130");
    assert.equal(order.filter((x) => x === "exit-130").length, 1);
  });
});

describe("End-to-end CLI animation integration", () => {
  it("animates full quest lifecycle (start -> approve -> resume -> bard -> doctor) with ANSI-free stdout and secret redaction", async () => {
    const secret = "top-secret-api-key-987654321";
    process.env.TEST_GUILD_SECRET = secret;

    const { guildRoot, repoSlug } = setupTestEnv();
    const github = makeFakeGithub({
      issue: {
        number: 19,
        title: `CLI interface leak ${secret}`,
        body: "Build CLI persona animations.",
        labels: ["boss"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/19",
      },
    });

    const events = [];
    const stdout = createBufferStream({ isTTY: false });
    const stderr = createBufferStream({ isTTY: true, columns: 80 });

    setMockScenario([
      // Sage draft
      {
        status: "ok",
        durationMs: 120,
        resultText: "# Spec Draft\n\nDetailed initial specification draft for CLI persona animations.",
      },
      // Goldfish lens 1 (zoom-out)
      {
        status: "ok",
        durationMs: 80,
        resultText: "# Goldfish Zoom-Out\n\n- [NIT] Keep card compact and clean across terminals.",
      },
      // Goldfish lens 2 (design)
      {
        status: "ok",
        durationMs: 90,
        resultText: "# Goldfish Design\n\n- [MAJOR] Guard against zero-row cursor moves on resize.",
      },
      // Sage synthesize
      {
        status: "ok",
        durationMs: 110,
        resultText: "# Issue #19: CLI Interface\n\nSynthesized final specification ready for Illusionist design.",
      },
      // Illusionist design
      {
        status: "ok",
        durationMs: 100,
        resultText: "# Visual Design Spec\n\nClean 6-line RPG card with 4x16 persona sprites and HP bar.",
      },
    ]);

    const startRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "start"],
      values: {
        repo: repoSlug,
        issue: "19",
        "with-illusionist": true,
        "no-comments": true,
        verbose: true,
      },
      stdout,
      stderr,
      github,
      onProgress: (ev) => events.push(ev),
    });

    assert.equal(startRes.exitCode, 0);
    assert.equal(/\x1b/.test(stdout.output()), false, "stdout must remain 100% ANSI-free");
    assert.ok(stdout.output().includes("Quest started:"));
    assert.ok(stdout.output().includes("State: AWAITING_SPEC_APPROVAL"));
    assert.equal(stderr.output().includes(secret), false, "Secret in issue title must be redacted on stderr");
    assert.ok(stderr.output().includes("\x1b[?25l"));
    assert.ok(stderr.output().includes("\x1b[?25h"));

    const questId = startRes.result.questId;

    // Approve with Paladin + optional failing gauntlet command + required passing command
    setMockScenario([
      // Artificer attempt 1
      {
        status: "ok",
        durationMs: 150,
        resultText: "Implemented CLI animations cleanly.",
        mutateFiles: {
          "app.mjs": "export function value() { return 1; }\nexport const animated = true;\n",
        },
      },
      // Paladin review
      {
        status: "ok",
        durationMs: 95,
        structuredOutput: {
          verdict: "APPROVE",
          summary: "Clean implementation with strong tests.",
          findings: [],
        },
      },
    ]);

    const approveStdout = createBufferStream({ isTTY: false });
    const approveStderr = createBufferStream({ isTTY: true, columns: 80 });
    const approveRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "approve", questId],
      values: {
        "with-paladin": true,
        "no-comments": true,
      },
      stdout: approveStdout,
      stderr: approveStderr,
      github,
      onProgress: (ev) => events.push(ev),
    });

    assert.equal(approveRes.exitCode, 0);
    assert.equal(/\x1b/.test(approveStdout.output()), false);
    assert.ok(approveStdout.output().includes(`Quest ${questId} reached AWAITING_PR_APPROVAL`));
    assert.ok(
      stripAnsi(approveStderr.output()).includes("lint-optional (optional) failed"),
      "Optional failing gauntlet command should render non-fatal soft-failure milestone"
    );

    // Resume to mark PR MERGED -> COMPLETED
    github.state.prState = "MERGED";
    const resumeStdout = createBufferStream({ isTTY: false });
    const resumeStderr = createBufferStream({ isTTY: true, columns: 80 });
    const resumeRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "resume", questId],
      values: { "no-comments": true },
      stdout: resumeStdout,
      stderr: resumeStderr,
      github,
      onProgress: (ev) => events.push(ev),
    });
    assert.equal(resumeRes.exitCode, 0);
    assert.equal(/\x1b/.test(resumeStdout.output()), false);

    // Bard chronicle generation (verify single Bard milestone, no duplicates)
    setMockScenario([
      {
        status: "ok",
        durationMs: 70,
        resultText: "# How We Built CLI Animations\n\nA deep dive into zero-dependency ANSI terminal rendering.",
      },
    ]);
    const bardStdout = createBufferStream({ isTTY: false });
    const bardStderr = createBufferStream({ isTTY: true, columns: 80 });
    const bardRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", questId],
      values: { lang: "en" },
      stdout: bardStdout,
      stderr: bardStderr,
      onProgress: (ev) => events.push(ev),
    });

    assert.equal(bardRes.exitCode, 0);
    assert.equal(/\x1b/.test(bardStdout.output()), false);
    assert.ok(bardStdout.output().includes("Bard draft written:"));
    const bardCompletedMatches =
      stripAnsi(bardStderr.output()).match(/Bard — Drafted drafts\/article-en\.md/g) ?? [];
    assert.equal(bardCompletedMatches.length, 1, "Bard should emit exactly one completion milestone");

    // Verify all 8 personas were observed across the lifecycle
    const observedPersonas = new Set(events.map((e) => e.persona));
    for (const expected of [
      "guild",
      "sage",
      "goldfish",
      "illusionist",
      "artificer",
      "gauntlet",
      "paladin",
      "bard",
    ]) {
      assert.ok(observedPersonas.has(expected), `Expected progress events from persona "${expected}"`);
    }

    // Verify optional gauntlet failure event carried required: false
    const optFailEvent = events.find(
      (e) => e.type === "step_failed" && e.step === "gauntlet:lint-optional"
    );
    assert.ok(optFailEvent);
    assert.equal(optFailEvent.required, false);

    // Verify --no-anim emits zero ANSI escapes on TTY stderr
    setMockScenario([
      {
        status: "ok",
        durationMs: 25,
        resultText: "# Article Without Animation\n\nClean ANSI-free stderr verification draft content.",
      },
    ]);
    const noAnimStderr = createBufferStream({ isTTY: true, columns: 80 });
    const noAnimRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", questId],
      values: { lang: "pt-BR", "no-anim": true },
      stdout: createBufferStream(),
      stderr: noAnimStderr,
    });
    assert.equal(noAnimRes.exitCode, 0);
    assert.equal(/\x1b/.test(noAnimStderr.output()), false, "--no-anim must emit zero ANSI escapes");
  });

  it("emits rate_limit_wait with normalized persona followed by step_retry recovery after sleepFn", async () => {
    const { guildRoot, manifest, localConfig } = setupTestEnv();
    const events = [];
    const sleeps = [];

    setMockScenario([
      { status: "rate_limited", exitCode: 1, error: "429 Too Many Requests" },
      { status: "ok", exitCode: 0, resultText: "# Recovered\n\nBackoff recovery succeeded." },
    ]);

    const invoke = createRateLimitedRunner({
      guildRoot,
      questDir: null,
      state: { adapter: "mock" },
      manifest,
      localConfig,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      onProgress: (ev) => events.push(ev),
    });

    const res = await invoke({ role: "agent", step: "test-step" });
    assert.equal(res.status, "ok");
    assert.equal(sleeps.length, 1);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "rate_limit_wait");
    assert.equal(events[0].persona, "guild", 'Unknown role "agent" must normalize to "guild"');
    assert.equal(events[0].retryAttempt, 1);
    assert.equal(events[1].type, "step_retry");
    assert.equal(events[1].persona, "guild");
  });

  it("routes doctor verbose lines cleanly, emits both repo checks, and cleans up if loadLocalConfigSafe throws", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const github = makeFakeGithub();
    const doctorEvents = [];
    const stdout = createBufferStream({ isTTY: false });
    const stderr = createBufferStream({ isTTY: true, columns: 80 });

    const res = await runDoctorCommand({
      guildRoot,
      values: { repo: repoSlug, verbose: true },
      stdout,
      stderr,
      github,
      onProgress: (ev) => doctorEvents.push(ev),
    });

    assert.equal(res.exitCode, 0);
    assert.equal(/\x1b/.test(stdout.output()), false);
    assert.ok(stdout.output().includes("Guild Doctor Preflight"));

    const checkSteps = doctorEvents
      .filter((e) => e.type === "doctor_check_started")
      .map((e) => e.step);
    assert.ok(checkSteps.includes("git"));
    assert.ok(checkSteps.includes("gh_auth"));
    assert.ok(checkSteps.includes("repo_working_tree"));
    assert.ok(checkSteps.includes("base_branch_sync"));
    assert.ok(checkSteps.includes("adapter:mock"));

    // Invalid guild.local.json throws in loadLocalConfigSafe after git check activated animator -> cursor restored
    const brokenRoot = makeTempDir("guild-broken-doctor-");
    fs.writeFileSync(path.join(brokenRoot, "guild.local.json"), "{ invalid-json", "utf8");
    const brokenStderr = createBufferStream({ isTTY: true, columns: 80 });
    const signalContext = { onCleanup: null };

    await assert.rejects(() =>
      runDoctorCommand({
        guildRoot: brokenRoot,
        values: {},
        stdout: createBufferStream(),
        stderr: brokenStderr,
        github,
        signalContext,
      })
    );

    assert.equal(signalContext.onCleanup, null, "signalContext.onCleanup must be cleared in finally");
    assert.ok(
      brokenStderr.output().includes("\x1b[?25h"),
      "Cursor must be restored if loadLocalConfigSafe throws after animation started"
    );
  });

  it("routes Artificer zero-diff warnings through onWarning instead of raw process.stderr.write", async () => {
    const { guildRoot, repoDir, manifest } = setupTestEnv();
    const questDir = path.join(guildRoot, "quests", "sample-repo", "issue-19", "q-zero");
    fs.mkdirSync(path.join(questDir, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(questDir, "logs"), { recursive: true });
    fs.writeFileSync(path.join(questDir, "spec.md"), "# Spec\n\nMake a change.\n", "utf8");

    const headSha = rawGit(repoDir, ["rev-parse", "HEAD"]);
    const state = {
      questId: "q-zero",
      repoSlug: "sample-repo",
      adapter: "mock",
      branchName: "main",
      baseSha: headSha,
      lastCheckpointSha: headSha,
      issueSnapshot: { number: 19, title: "CLI interface", body: "Test", labels: [] },
      retryCounts: { spec: 0, illusionist: 0, gauntlet: 0, paladin: 0, artificerAttempts: 0 },
      grantedRetries: {},
    };

    const warnings = [];
    const progressEvents = [];
    const origStderrWrite = process.stderr.write;
    let rawStderrCalled = false;
    process.stderr.write = (...args) => {
      rawStderrCalled = true;
      return origStderrWrite.apply(process.stderr, args);
    };

    try {
      const res = await runArtificerAttempt({
        guildRoot,
        questDir,
        state,
        manifest,
        repoPath: repoDir,
        invokeAdapter: async () => ({
          status: "ok",
          exitCode: 0,
          durationMs: 12,
          resultText: "Did nothing.",
        }),
        onWarning: (msg) => warnings.push(msg),
        onProgress: (ev) => progressEvents.push(ev),
      });

      assert.equal(res.ok, false);
      assert.equal(res.zeroDiff, true);
      assert.equal(rawStderrCalled, false, "Zero-diff warning must not call raw process.stderr.write");
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes("produced zero file changes"));
      assert.ok(progressEvents.some((e) => e.type === "step_started" && e.persona === "artificer"));
      assert.ok(progressEvents.some((e) => e.type === "step_failed" && e.persona === "artificer"));
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  it("emits zero ANSI bytes on fast-failing commands (bard invalid state, revise ZERO_SPEC_DIFF)", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const github = makeFakeGithub();

    setMockScenario([
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Spec Draft\n\nInitial specification draft text with plenty of verified implementation details.",
      },
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Goldfish Zoom-Out Review\n\n- [NIT] Specification architecture looks solid and well scoped overall.",
      },
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Goldfish Design Review\n\n- [NIT] Error handling and terminal boundaries are ready to proceed.",
      },
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Synthesized Specification\n\nFinal checkpoint 1 specification without any unresolved human decisions.",
      },
    ]);

    const startRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "start"],
      values: { repo: repoSlug, issue: "19", "no-comments": true, "no-anim": true },
      stdout: createBufferStream(),
      stderr: createBufferStream(),
      github,
    });
    const questId = startRes.result.questId;

    // 1) Bard on AWAITING_SPEC_APPROVAL (invalid state) must not flash any frame or emit ANSI
    const bardStderr = createBufferStream({ isTTY: true, columns: 80 });
    const bardRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", questId],
      values: { lang: "en" },
      stdout: createBufferStream(),
      stderr: bardStderr,
    });
    assert.equal(bardRes.exitCode, 3);
    assert.equal(/\x1b/.test(bardStderr.output()), false, "Fast-failing bard must emit zero ANSI bytes");

    // 2) Revise with ZERO_SPEC_DIFF must throw without flashing any frame or emitting ANSI
    const reviseStderr = createBufferStream({ isTTY: true, columns: 80 });
    await assert.rejects(
      () =>
        runQuestCommand({
          guildRoot,
          positionals: ["quest", "revise", questId],
          values: { "no-comments": true },
          stdout: createBufferStream(),
          stderr: reviseStderr,
          github,
        }),
      (err) => err?.code === "ZERO_SPEC_DIFF"
    );
    assert.equal(/\x1b/.test(reviseStderr.output()), false, "ZERO_SPEC_DIFF must emit zero ANSI bytes");
  });

  it("pauses listOpenIssues spinner before interactive readline prompt and resumes for startQuest", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const github = makeFakeGithub();

    setMockScenario([
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Interactive Spec Draft\n\nInitial interactive specification draft text with complete technical scope.",
      },
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Goldfish Zoom-Out Review\n\n- [NIT] Clean zoom-out review with no major scope issues detected.",
      },
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Goldfish Design Review\n\n- [NIT] Clean design review confirming safe interactive readline handoff.",
      },
      {
        status: "ok",
        durationMs: 10,
        resultText: "# Interactive Synthesized Spec\n\nFinal interactive specification ready for Checkpoint 1 human review.",
      },
    ]);

    const stdin = new PassThrough();
    const stderr = createBufferStream({ isTTY: true, columns: 80 });
    let cursorRestoredBeforePrompt = false;
    let promptSeen = false;
    const stdoutChunks = [];

    const stdout = new Writable({
      write(chunk, _encoding, callback) {
        const str = chunk.toString("utf8");
        stdoutChunks.push(str);
        if (str.includes("Open GitHub Issues:")) {
          // Animator must have paused and restored cursor BEFORE interactive list prints!
          cursorRestoredBeforePrompt =
            stderr.output().includes("\x1b[?25l") && stderr.output().includes("\x1b[?25h");
        }
        if (!promptSeen && str.includes("Select issue")) {
          promptSeen = true;
          stdin.write("1\n");
        }
        callback();
      },
    });

    const res = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "start"],
      values: { repo: repoSlug, "no-comments": true },
      stdin,
      stdout,
      stderr,
      isTTY: true,
      github,
    });

    assert.equal(res.exitCode, 0);
    assert.equal(promptSeen, true);
    assert.equal(
      cursorRestoredBeforePrompt,
      true,
      "Spinner must pause and restore cursor before readline prints issue list"
    );
    const hideMatches = stderr.output().match(/\x1b\[\?25l/g) ?? [];
    const showMatches = stderr.output().match(/\x1b\[\?25h/g) ?? [];
    assert.ok(hideMatches.length >= 2, "Animator should activate for listOpenIssues and resume for startQuest");
    assert.equal(showMatches.length, hideMatches.length, "Every cursor hide must be paired with a restore");
    const state = readState(res.result.questDir);
    assert.equal(state.issueSnapshot.number, 19);
  });

  it("seeds initialGold on quest_init across start -> approve -> bard, renders live Gold with zero double-counting, and prints plain stdout Gold summaries", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const github = makeFakeGithub({
      issue: {
        number: 18,
        title: "Include token counting as gold",
        body: "Track tokens as gold across all personas.",
        labels: ["boss"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/18",
      },
    });

    // 1. startQuest: Sage draft (with 1 invalid retry) + 2 Goldfish lenses + Sage synthesize
    const startEvents = [];
    const startStdout = createBufferStream({ isTTY: false });
    const startStderr = createBufferStream({ isTTY: true, columns: 80 });
    setMockScenario([
      {
        status: "ok",
        durationMs: 30,
        resultText: "bad",
        usage: { inputTokens: 150, outputTokens: 50, totalTokens: 200, estimated: false },
      },
      {
        status: "ok",
        durationMs: 60,
        resultText: "# Spec Draft\n\nDetailed specification draft for token counting as gold.",
        usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000, estimated: false },
      },
      {
        status: "ok",
        durationMs: 40,
        resultText: "# Goldfish Zoom-Out\n\n- [NIT] Looks clean and minimal.",
        usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500, estimated: false },
      },
      {
        status: "ok",
        durationMs: 45,
        resultText: "# Goldfish Design\n\n- [NIT] Clear layout hierarchy.",
        usage: { inputTokens: 450, outputTokens: 150, totalTokens: 600, estimated: false },
      },
      {
        status: "ok",
        durationMs: 55,
        resultText: "# Final Spec\n\nSynthesized final specification with zero unresolved checkpoints.",
        usage: { inputTokens: 600, outputTokens: 200, totalTokens: 800, estimated: false },
      },
    ]);

    const startRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "start"],
      values: { repo: repoSlug, issue: "18", "no-comments": true },
      stdout: startStdout,
      stderr: startStderr,
      github,
      onProgress: (ev) => startEvents.push(ev),
    });
    assert.equal(startRes.exitCode, 0);
    assert.equal(/\x1b/.test(startStdout.output()), false);
    assert.ok(startStdout.output().includes("Gold spent: 3,100 gold"));

    const startQuestInit = startEvents.find((e) => e.type === "quest_init");
    assert.ok(startQuestInit);
    assert.equal(startQuestInit.questMeta.initialGold, 0);
    assert.equal(startQuestInit.questMeta.goldEstimated, false);

    // Sum single-invocation progress usage deltas from startQuest -> must equal 3,100 (zero double-counting!)
    const startDeltaSum = startEvents
      .filter(
        (e) =>
          (e.type === "step_completed" && !e.cached) ||
          e.type === "step_failed" ||
          e.type === "step_retry" ||
          e.type === "rate_limit_wait"
      )
      .reduce((sum, e) => sum + (e.usage?.totalTokens ?? 0), 0);
    assert.equal(startDeltaSum, 3100);

    const startPlainStderr = stripAnsi(startStderr.output());
    assert.ok(startPlainStderr.includes("1,200 gold"), "Milestone for retried sage-draft should display cumulative stepUsage (200 + 1000)");
    assert.ok(startPlainStderr.includes("Gold: "), "Rich card Line 6 should render live Gold counter");

    const questId = startRes.result.questId;

    // 2. approveSpec: quest_init seeds initialGold = 3,100; Artificer burns 2,400 -> total 5,500
    const approveEvents = [];
    const approveStdout = createBufferStream({ isTTY: false });
    const approveStderr = createBufferStream({ isTTY: true, columns: 80 });
    setMockScenario([
      {
        status: "ok",
        durationMs: 120,
        resultText: "Implemented gold tracking.",
        mutateFiles: {
          "app.mjs": "export function value() { return 1; }\nexport const gold = true;\n",
        },
        usage: { inputTokens: 1600, outputTokens: 800, totalTokens: 2400, estimated: false },
      },
    ]);

    const approveRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "approve", questId],
      values: { "no-comments": true },
      stdout: approveStdout,
      stderr: approveStderr,
      github,
      onProgress: (ev) => approveEvents.push(ev),
    });
    assert.equal(approveRes.exitCode, 0);
    assert.equal(/\x1b/.test(approveStdout.output()), false);
    assert.ok(approveStdout.output().includes("Gold spent: 5,500 gold"));

    const approveInit = approveEvents.find((e) => e.type === "quest_init");
    assert.ok(approveInit);
    assert.equal(approveInit.questMeta.initialGold, 3100);
    assert.equal(approveInit.questMeta.goldEstimated, false);

    const approveDeltaSum = approveEvents
      .filter(
        (e) =>
          (e.type === "step_completed" && !e.cached) ||
          e.type === "step_failed" ||
          e.type === "step_retry" ||
          e.type === "rate_limit_wait"
      )
      .reduce((sum, e) => sum + (e.usage?.totalTokens ?? 0), 0);
    assert.equal(approveDeltaSum, 2400);
    assert.equal(approveInit.questMeta.initialGold + approveDeltaSum, 5500);

    // 3. Bard: quest_init seeds initialGold = 5,500; Bard burns 900 -> quest total 6,400
    const bardEvents = [];
    const bardStdout = createBufferStream({ isTTY: false });
    const bardStderr = createBufferStream({ isTTY: true, columns: 80 });
    setMockScenario([
      {
        status: "ok",
        durationMs: 65,
        resultText: "# Counting Gold in The Guild\n\nChronicle of lossless token accounting across personas.",
        usage: { inputTokens: 600, outputTokens: 300, totalTokens: 900, estimated: false },
      },
    ]);

    const bardRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", questId],
      values: { lang: "en" },
      stdout: bardStdout,
      stderr: bardStderr,
      onProgress: (ev) => bardEvents.push(ev),
    });
    assert.equal(bardRes.exitCode, 0);
    assert.equal(/\x1b/.test(bardStdout.output()), false);
    assert.ok(bardStdout.output().includes("Bard gold: 900 gold (quest total: 6,400 gold)"));

    const bardInit = bardEvents.find((e) => e.type === "quest_init");
    assert.ok(bardInit);
    assert.equal(bardInit.questMeta.initialGold, 5500);
    assert.equal(bardInit.questMeta.goldEstimated, false);

    const bardDeltaSum = bardEvents
      .filter(
        (e) =>
          (e.type === "step_completed" && !e.cached) ||
          e.type === "step_failed" ||
          e.type === "step_retry" ||
          e.type === "rate_limit_wait"
      )
      .reduce((sum, e) => sum + (e.usage?.totalTokens ?? 0), 0);
    assert.equal(bardDeltaSum, 900);
    assert.equal(bardInit.questMeta.initialGold + bardDeltaSum, 6400);

    const finalState = readState(startRes.result.questDir);
    assert.equal(finalState.tokenUsage.totals.totalTokens, 6400);
  });

  it("attaches usage to rate_limit_wait only when rate-limit burned tokens and omits usage on step_retry", async () => {
    const { guildRoot, manifest, localConfig } = setupTestEnv();
    const events = [];

    setMockScenario([
      {
        status: "rate_limited",
        exitCode: 1,
        error: "429 Too Many Requests",
        usage: { inputTokens: 250, outputTokens: 70, totalTokens: 320, estimated: false },
      },
      {
        status: "ok",
        exitCode: 0,
        resultText: "# Recovered\n\nRecovered cleanly after rate limit.",
        usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500, estimated: false },
      },
    ]);

    const invoke = createRateLimitedRunner({
      guildRoot,
      questDir: null,
      state: { adapter: "mock" },
      manifest,
      localConfig,
      sleepFn: async () => {},
      onProgress: (ev) => events.push(ev),
    });

    const res = await invoke({ role: "sage", step: "sage-draft" });
    assert.equal(res.status, "ok");
    assert.equal(res.usage?.totalTokens, 500);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "rate_limit_wait");
    assert.equal(events[0].usage?.totalTokens, 320);
    assert.equal(events[1].type, "step_retry");
    assert.equal(events[1].usage, undefined);
  });
});
