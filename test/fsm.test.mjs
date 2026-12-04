import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { createSignalHandler, parseGuildCliArgs } from "../bin/guild.mjs";
import { runBardCommand } from "../src/commands/bard.mjs";
import { runDoctorCommand } from "../src/commands/doctor.mjs";
import { mapStateToExitCode, runQuestCommand } from "../src/commands/quest.mjs";
import { getCurrentBranch, getHeadSha } from "../src/core/git.mjs";
import {
  readCheckoutLease,
  readEvents,
  readState,
} from "../src/core/store.mjs";
import {
  abortQuest,
  approveSpec,
  createRateLimitedRunner,
  resumeQuest,
  reviseSpec,
  startQuest,
} from "../src/fsm/engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-fsm-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetMockScenario();
});

afterEach(() => {
  resetMockScenario();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rawGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initMainRepo(dir) {
  rawGit(dir, ["init"]);
  rawGit(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  rawGit(dir, ["config", "core.autocrlf", "false"]);
  rawGit(dir, ["config", "user.name", "Test User"]);
  rawGit(dir, ["config", "user.email", "test@example.com"]);
}

function makeTestCmd(jsCode) {
  return [process.execPath, "-e", jsCode];
}

function setupTestEnv({
  repoSlug = "sample-repo",
  manifestOverrides = {},
  localConfigOverrides = {},
  preExistingEnv = false,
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

  initMainRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n*.log\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.mjs"), "export function value() { return 1; }\n", "utf8");
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "test", "app.test.mjs"),
    'import { value } from "../app.mjs";\nif (value() !== 1) process.exit(1);\n',
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, ".env.example"), "TOKEN=\n", "utf8");
  fs.mkdirSync(path.join(repoDir, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

  if (preExistingEnv) {
    fs.writeFileSync(path.join(repoDir, ".env"), "PREEXISTING=keep-me\n", "utf8");
  }

  rawGit(repoDir, ["add", "."]);
  rawGit(repoDir, ["commit", "--no-verify", "-m", "chore: initial commit"]);
  rawGit(repoDir, ["remote", "add", "origin", bareDir]);
  rawGit(repoDir, ["push", "-u", "origin", "main"]);

  // Copy prompts & schemas into temp guildRoot so role modules resolve templates cleanly
  fs.cpSync(path.join(REPO_ROOT, "prompts"), path.join(guildRoot, "prompts"), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "schemas"), path.join(guildRoot, "schemas"), { recursive: true });

  const manifest = {
    schemaVersion: 1,
    name: repoSlug,
    baseBranch: "main",
    branchTemplate: "feature/issue-{issue_number}-{slug}",
    commitStyle: "conventional",
    defaultLenses: ["zoom-out", "design", "readiness"],
    paladinEnabled: false,
    contextFiles: ["README.md"],
    protectedPaths: [".github/workflows/**", "Makefile"],
    testFilePatterns: ["test/**", "*.test.*"],
    retryLimits: {
      spec: 5,
      gauntlet: 3,
      paladin: 2,
      maxArtificerAttempts: 5,
    },
    timeoutsSec: {
      sage: 30,
      goldfish: 30,
      artificer: 30,
      paladin: 30,
      gauntlet: 30,
      bard: 30,
    },
    gauntlet: {
      commands: [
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
    secretEnvVars: [],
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

  return { root, bareDir, repoDir, guildRoot, repoSlug, manifest };
}

function makeFakeGithub(overrides = {}) {
  const defaultIssue = {
    number: 42,
    title: "Implement Phase Four Feature",
    body: "Please update value() to return 2 and ensure tests pass.",
    labels: ["enhancement"],
    state: "OPEN",
    url: "https://github.com/example/sample-repo/issues/42",
  };
  const state = {
    issue: { ...defaultIssue, ...(overrides.issue ?? {}) },
    openPr: overrides.openPr ?? null,
    prState: overrides.prState ?? "OPEN",
    createdPrs: [],
    pushCount: 0,
  };

  const api = {
    async checkAuth() {
      if (overrides.authOk === false) {
        return { ok: false, details: "not logged in" };
      }
      return { ok: true, details: "Logged in as test-user" };
    },
    async listOpenIssues() {
      return overrides.openIssues ?? [state.issue];
    },
    async viewIssue(_repoPath, num) {
      return { ...state.issue, number: Number(num) };
    },
    async findOpenPullRequest() {
      if (overrides.findPrError) {
        throw new Error(overrides.findPrError);
      }
      return state.openPr;
    },
    async createPullRequest({ base, head, title, bodyFile }) {
      if (overrides.createPrError) {
        throw new Error(overrides.createPrError);
      }
      const bodyText = fs.readFileSync(bodyFile, "utf8");
      const pr = {
        number: 101,
        url: "https://github.com/example/sample-repo/pull/101",
        base,
        head,
        title,
        bodyText,
      };
      state.createdPrs.push(pr);
      state.openPr = { number: pr.number, url: pr.url };
      return { number: pr.number, url: pr.url };
    },
    async viewPullRequestState(_repoPath, prNumber) {
      return {
        number: Number(prNumber),
        url: state.openPr?.url ?? "https://github.com/example/sample-repo/pull/101",
        state: state.prState,
      };
    },
  };

  return { api, state };
}

const VALID_SPEC_WITH_CHECKPOINT = [
  "# Battle Plan — Issue #42",
  "",
  "## Overview",
  "Update `app.mjs` so `value()` returns `2`, and update `test/app.test.mjs`.",
  "",
  "## Open Decisions",
  "- 🛑 Should `value()` return `2` synchronously?",
  "",
  "## Post-PR DM Checklist",
  "- 🛑 Verify runtime docs manually after merge.",
  "",
].join("\n");

const VALID_SPEC_RESOLVED = [
  "# Battle Plan — Issue #42",
  "",
  "## Overview",
  "Update `app.mjs` so `value()` returns `2`, and update `test/app.test.mjs`.",
  "",
  "## Post-PR DM Checklist",
  "- 🛑 Verify runtime docs manually after merge.",
  "",
].join("\n");

const VALID_GOLDFISH = [
  "# Goldfish Review (combined)",
  "",
  "- [MAJOR] Clarify return value contract in app.mjs.",
  "- [NIT] Keep test assertions crisp.",
  "",
].join("\n");

describe("FSM and CLI integration tests (scenarios a-l)", () => {
  it("(a) happy path with revise (--re-audit), zero-diff rejection, direct edit approve (🛑 & --force), Gauntlet, optional Paladin, PR publishing & PR sync", async () => {
    const { guildRoot, repoDir, repoSlug, bareDir } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Initial analysis (1 combined lens for non-boss issue): sage-draft, goldfish-combined, sage-synthesize
    setMockScenario([
      { resultText: "# Draft Spec\n\nInitial draft plan for updating app.mjs to return 2." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_WITH_CHECKPOINT },
    ]);

    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      github: gh.api,
      sleepFn,
    });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(startRes.unresolvedCheckpoints.length, 1);
    assert.deepEqual(startRes.state.lenses, ["combined"]);

    // Verify repo untouched during analysis
    const headBefore = rawGit(repoDir, ["rev-parse", "HEAD"]);
    assert.equal(rawGit(repoDir, ["status", "--porcelain"]), "");

    // Zero-diff revise must reject cleanly without changing state or revision
    await assert.rejects(
      () => reviseSpec({ guildRoot, questId: startRes.questId, sleepFn }),
      (err) => err.code === "ZERO_SPEC_DIFF"
    );
    assert.equal(readState(startRes.questDir).specRevision, 1);

    // Revise with DM edit + --re-audit
    const specPath = path.join(startRes.questDir, "spec.md");
    fs.writeFileSync(
      specPath,
      VALID_SPEC_WITH_CHECKPOINT + "\n<!-- REVIEW: Please confirm synchronous return 2 -->\n",
      "utf8"
    );

    setMockScenario([
      { resultText: "# Revised Draft Spec\n\nUpdated draft incorporating DM review note." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_WITH_CHECKPOINT.replace("## Overview", "## Overview (Rev 2)") },
    ]);

    const revRes = await reviseSpec({
      guildRoot,
      questId: startRes.questId,
      reAudit: true,
      sleepFn,
    });
    assert.equal(revRes.ok, true);
    assert.equal(revRes.state.specRevision, 2);
    assert.equal(revRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "spec-rev-1.md")));
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "spec-diff.patch")));

    // Approve should block on unresolved 🛑
    await assert.rejects(
      () => approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn }),
      (err) => err.code === "UNRESOLVED_CHECKPOINTS"
    );

    // Direct DM edit resolving 🛑 (note Post-PR DM Checklist 🛑 is ignored by validator)
    fs.writeFileSync(specPath, VALID_SPEC_RESOLVED, "utf8");

    // Simulate issue body drift -> blocks without --force
    gh.state.issue.body = "Modified issue body after start";
    await assert.rejects(
      () => approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn }),
      (err) => err.code === "ISSUE_DRIFT"
    );

    // Simulate base branch advancing on origin -> blocks without --force
    gh.state.issue.body = "Please update value() to return 2 and ensure tests pass.";
    const extraDir = makeTempDir("guild-remote-adv-");
    rawGit(extraDir, ["clone", bareDir, "."]);
    rawGit(extraDir, ["config", "user.name", "Other"]);
    rawGit(extraDir, ["config", "user.email", "other@example.com"]);
    fs.writeFileSync(path.join(extraDir, "NOTES.md"), "remote change\n", "utf8");
    rawGit(extraDir, ["add", "NOTES.md"]);
    rawGit(extraDir, ["commit", "--no-verify", "-m", "chore: advance origin main"]);
    rawGit(extraDir, ["push", "origin", "main"]);

    await assert.rejects(
      () => approveSpec({ guildRoot, questId: startRes.questId, force: false, github: gh.api, sleepFn }),
      (err) => err.code === "BASE_BRANCH_DRIFT"
    );

    // Approve with --force and --with-paladin
    setMockScenario([
      {
        resultText: "Updated app.mjs and test/app.test.mjs to return 2.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
      {
        structuredOutput: {
          verdict: "APPROVE",
          summary: "Clean implementation matching spec and passing Gauntlet.",
          findings: [],
        },
      },
    ]);

    const appRes = await approveSpec({
      guildRoot,
      questId: startRes.questId,
      withPaladin: true,
      force: true,
      github: gh.api,
      sleepFn,
    });
    assert.equal(appRes.ok, true);
    assert.equal(appRes.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(appRes.state.paladinEnabled, true);
    assert.equal(appRes.state.checkpoint1.manualDiffPath, "artifacts/manual-diff.patch");
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "manual-diff.patch")));
    assert.equal(readCheckoutLease(guildRoot, repoSlug), null);
    assert.equal(gh.state.createdPrs.length, 1);
    const prBody = gh.state.createdPrs[0].bodyText;
    assert.ok(prBody.includes("Gauntlet Verification Summary"));
    assert.ok(prBody.includes("test/app.test.mjs"));
    assert.ok(gh.state.createdPrs[0].title.startsWith("[Issue #42]"));
    assert.notEqual(rawGit(repoDir, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(rawGit(repoDir, ["log", "-1", "--pretty=%s"]).startsWith("feat(issue-42): "), true);

    // Sync PR MERGED -> COMPLETED
    gh.state.prState = "MERGED";
    const syncRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.state.state, "COMPLETED");

    const eventTypes = new Set(readEvents(startRes.questDir).map((e) => e.eventType));
    for (const expected of [
      "quest_started",
      "goldfish_completed",
      "spec_ready",
      "spec_revised",
      "spec_approved",
      "attempt_started",
      "attempt_checkpointed",
      "gauntlet_passed",
      "paladin_reviewed",
      "pr_squashed",
      "pr_pushed",
      "pr_opened",
      "quest_terminal",
    ]) {
      assert.ok(eventTypes.has(expected), `Missing eventType ${expected} in chronicle`);
    }
  });

  it("(b) Gauntlet failure -> incremental Attempt 2 on top of Attempt 1 -> pass", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      { resultText: "# Draft\n\nPlan for issue 42 with enough details to pass validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(startRes.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");

    // Attempt 1 breaks test; Attempt 2 fixes test on top of Attempt 1
    setMockScenario([
      {
        resultText: "Attempt 1 updated app.mjs only.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
        },
      },
      {
        resultText: "Attempt 2 updated test/app.test.mjs to match value() === 2.",
        mutateFiles: {
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);

    const res = await approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(res.ok, true);
    assert.equal(res.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(res.state.retryCounts.artificerAttempts, 2);
    assert.equal(res.state.retryCounts.gauntlet, 1);
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "attempt-1.patch")));
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "attempt-2.patch")));
  });

  it("(c) Attempt 2 quota pause -> external archive + rollback preserving Attempt 1 -> resume --adapter", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      { resultText: "# Draft\n\nPlan for issue 42 with enough details to pass validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(startRes.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");

    // Attempt 1 succeeds (creates file) but fails Gauntlet; Attempt 2 writes partial edit then hits quota_exhausted
    setMockScenario([
      {
        resultText: "Attempt 1 updated app.mjs.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
        },
      },
      {
        status: "quota_exhausted",
        resultText: "",
        mutateFiles: {
          "partial-scratch.txt": "wip lost on rollback\n",
        },
      },
    ]);

    const appRes = await approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(appRes.ok, false);
    assert.equal(appRes.state.state, "PAUSED_QUOTA");
    assert.equal(appRes.state.interruptedState, "IMPLEMENTING");
    assert.ok(appRes.state.escalation.archiveDir);
    assert.ok(fs.existsSync(appRes.state.escalation.archiveDir));
    // Attempt 1 is preserved in git, partial-scratch.txt rolled back
    assert.equal(fs.existsSync(path.join(repoDir, "partial-scratch.txt")), false);
    assert.ok(fs.readFileSync(path.join(repoDir, "app.mjs"), "utf8").includes("return 2"));

    // Resume on mock adapter completing Attempt 2
    setMockScenario([
      {
        resultText: "Fixed test/app.test.mjs.",
        mutateFiles: {
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);

    const resRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      adapter: "mock",
      github: gh.api,
      sleepFn,
    });
    assert.equal(resRes.ok, true);
    assert.equal(resRes.state.state, "AWAITING_PR_APPROVAL");
  });

  it("(d) Sage sub-step and --re-audit crash/quota pause -> resume preserves substeps[rev].mode and skips completed steps", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    let callCount = 0;
    setMockScenario([
      () => {
        callCount += 1;
        return { resultText: "# Draft\n\nBoss draft plan with sufficient length for validation." };
      },
      () => {
        callCount += 1;
        return { resultText: "# Goldfish Review (zoom-out)\n\n- [NIT] Looks concise." };
      },
      () => {
        callCount += 1;
        return { status: "quota_exhausted", resultText: "" };
      },
    ]);

    gh.state.issue.labels = ["boss"];
    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    assert.equal(startRes.ok, false);
    assert.equal(startRes.state.state, "PAUSED_QUOTA");
    assert.equal(startRes.state.interruptedState, "ANALYZING");
    assert.equal(callCount, 3);

    // Resume should skip sage-draft and zoom-out, only calling design, readiness, and sage-synthesize (3 calls)
    let resumeCalls = 0;
    setMockScenario([
      () => { resumeCalls += 1; return { resultText: "# Goldfish Review (design)\n\n- [NIT] Solid design." }; },
      () => { resumeCalls += 1; return { resultText: "# Goldfish Review (readiness)\n\n- [NIT] Verified." }; },
      () => { resumeCalls += 1; return { resultText: VALID_SPEC_RESOLVED }; },
    ]);

    const res1 = await resumeQuest({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(res1.ok, true);
    assert.equal(res1.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(resumeCalls, 3);

    // Now test --re-audit pause & resume preserving mode === "re_audit"
    fs.writeFileSync(
      path.join(startRes.questDir, "spec.md"),
      VALID_SPEC_RESOLVED + "\n<!-- REVIEW: tweak -->\n",
      "utf8"
    );
    setMockScenario([
      { resultText: "# Revised Draft\n\nUpdated draft for re-audit with sufficient length." },
      { status: "quota_exhausted", resultText: "" },
    ]);
    const revPause = await reviseSpec({
      guildRoot,
      questId: startRes.questId,
      reAudit: true,
      sleepFn,
    });
    assert.equal(revPause.ok, false);
    assert.equal(revPause.state.state, "PAUSED_QUOTA");
    assert.equal(revPause.state.substeps["2"].mode, "re_audit");

    let reAuditResumeCalls = 0;
    setMockScenario([
      () => { reAuditResumeCalls += 1; return { resultText: "# Goldfish Review (zoom-out)\n\n- [NIT] ok." }; },
      () => { reAuditResumeCalls += 1; return { resultText: "# Goldfish Review (design)\n\n- [NIT] ok." }; },
      () => { reAuditResumeCalls += 1; return { resultText: "# Goldfish Review (readiness)\n\n- [NIT] ok." }; },
      () => { reAuditResumeCalls += 1; return { resultText: VALID_SPEC_RESOLVED }; },
    ]);
    const res2 = await resumeQuest({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(res2.ok, true);
    assert.equal(res2.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(res2.state.substeps["2"].mode, "re_audit");
    assert.equal(reAuditResumeCalls, 4);
  });

  it("(e) transient rate_limited backoff (<= 3 retries, <= 60s budget, instant via sleepFn)", async () => {
    const { guildRoot, repoSlug, manifest } = setupTestEnv();
    const sleeps = [];
    const sleepFn = async (ms) => {
      sleeps.push(ms);
    };

    const runner = createRateLimitedRunner({
      guildRoot,
      questDir: makeTempDir("quest-dir-"),
      state: { adapter: "mock", model: null, effort: null },
      manifest,
      localConfig: { defaultAdapter: "mock", adapters: { mock: {} }, secretEnvVars: [] },
      sleepFn,
    });

    // 3 rate_limited followed by ok -> succeeds
    setMockScenario([
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      { status: "ok", resultText: "Recovered after 3 retries" },
    ]);
    const okRes = await runner({ role: "sage", promptFile: "p.md", cwd: guildRoot, permissionMode: "read_only" });
    assert.equal(okRes.status, "ok");
    assert.equal(sleeps.length, 3);
    const totalDelay = sleeps.reduce((a, b) => a + b, 0);
    assert.ok(totalDelay > 0 && totalDelay <= 60000);

    // 4 rate_limited responses -> escalates to quota_exhausted
    sleeps.length = 0;
    setMockScenario([
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
    ]);
    const quotaRes = await runner({ role: "sage", promptFile: "p.md", cwd: guildRoot, permissionMode: "read_only" });
    assert.equal(quotaRes.status, "quota_exhausted");
    assert.equal(sleeps.length, 3);
  });

  it("(f) malformed Markdown retries -> BLOCKED_DM -> resume --grant-retries 1", async () => {
    const { guildRoot, repoSlug } = setupTestEnv({
      manifestOverrides: {
        retryLimits: { spec: 2, gauntlet: 3, paladin: 2, maxArtificerAttempts: 5 },
      },
    });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      { resultText: "too short" },
      { resultText: "still invalid no heading" },
    ]);

    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    assert.equal(startRes.ok, false);
    assert.equal(startRes.state.state, "BLOCKED_DM");
    assert.equal(startRes.state.retryCounts.spec, 2);

    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);

    const resRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      grantRetries: 1,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resRes.ok, true);
    assert.equal(resRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(resRes.state.grantedRetries.spec, 1);
  });

  it("(g) crash/push/PR failure mid-PR_PUBLISHING (adopt unpersisted squash, push fail -> BLOCKED_DM -> resume, adopt existing PR, remote SHA divergence)", async () => {
    const { guildRoot, repoDir, bareDir, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub({ createPrError: "GitHub API 502" });
    const sleepFn = async () => {};

    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(startRes.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");

    setMockScenario([
      {
        resultText: "Updated app and test.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);

    const failPrRes = await approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(failPrRes.ok, false);
    assert.equal(failPrRes.state.state, "BLOCKED_DM");
    assert.equal(failPrRes.state.interruptedState, "PR_PUBLISHING");
    assert.ok(failPrRes.state.publishing.squashedSha);
    assert.ok(failPrRes.state.publishing.pushedSha);

    // Simulate existing open PR on GitHub -> resume adopts it cleanly
    const ghAdopt = makeFakeGithub({
      openPr: { number: 202, url: "https://github.com/example/sample-repo/pull/202" },
    });
    const adoptedRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      github: ghAdopt.api,
      sleepFn,
    });
    assert.equal(adoptedRes.ok, true);
    assert.equal(adoptedRes.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(adoptedRes.state.pr.number, 202);

    // Also test detectUnpersistedSquash crash recovery mid-PR_PUBLISHING before squashedSha was saved
    const { guildRoot: g2, repoDir: r2, bareDir: b2, repoSlug: s2 } = setupTestEnv({ repoSlug: "repo2" });
    const gh2 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const st2 = await startQuest({ guildRoot: g2, repoArg: s2, issueNumber: 42, github: gh2.api, sleepFn });
    fs.writeFileSync(path.join(st2.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");
    setMockScenario([
      {
        resultText: "Updated app and test.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);
    // Fail PR creation first, then wipe publishing.squashedSha/pushedSha in state.json to simulate crash right after git update-ref
    gh2.state.openPr = null;
    const gh2Fail = makeFakeGithub({ createPrError: "network down" });
    const res2 = await approveSpec({ guildRoot: g2, questId: st2.questId, github: gh2Fail.api, sleepFn });
    assert.equal(res2.state.state, "BLOCKED_DM");

    const crashedState = readState(st2.questDir);
    const squashedSha = crashedState.publishing.squashedSha;
    crashedState.state = "PR_PUBLISHING";
    crashedState.interruptedState = null;
    crashedState.publishing = { squashedSha: null, pushedSha: null, prNumber: null, prUrl: null };
    fs.writeFileSync(path.join(st2.questDir, "state.json"), JSON.stringify(crashedState, null, 2));

    // Delete remote branch so pushBranch sees fresh remote (or keeps matching sha) and resume adopts squash
    rawGit(r2, ["push", "origin", `:${crashedState.branchName}`]);
    const resAdoptSquash = await resumeQuest({ guildRoot: g2, questId: st2.questId, github: gh2.api, sleepFn });
    assert.equal(resAdoptSquash.ok, true);
    assert.equal(resAdoptSquash.state.publishing.squashedSha, squashedSha);
    assert.equal(resAdoptSquash.state.state, "AWAITING_PR_APPROVAL");

    // Verify remote SHA divergence halts without force-pushing
    const { guildRoot: g3, repoDir: r3, repoSlug: s3 } = setupTestEnv({ repoSlug: "repo3" });
    const gh3Fail = makeFakeGithub({ createPrError: "first fail" });
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const st3 = await startQuest({ guildRoot: g3, repoArg: s3, issueNumber: 42, github: gh3Fail.api, sleepFn });
    fs.writeFileSync(path.join(st3.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");
    setMockScenario([
      {
        resultText: "Updated app and test.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);
    await approveSpec({ guildRoot: g3, questId: st3.questId, github: gh3Fail.api, sleepFn });
    const divState = readState(st3.questDir);
    divState.publishing.pushedSha = null; // force pushBranch check against origin
    fs.writeFileSync(path.join(st3.questDir, "state.json"), JSON.stringify(divState, null, 2));
    // Push a different commit to origin branch
    rawGit(r3, ["commit", "--allow-empty", "--no-verify", "-m", "remote diverge"]);
    rawGit(r3, ["push", "--force", "origin", divState.branchName]);
    rawGit(r3, ["reset", "--hard", divState.publishing.squashedSha]);

    const divRes = await resumeQuest({ guildRoot: g3, questId: st3.questId, github: makeFakeGithub().api, sleepFn });
    assert.equal(divRes.ok, false);
    assert.equal(divRes.state.state, "BLOCKED_DM");
    assert.ok(divRes.reason.includes("Refusing to force-push"));
    void bareDir;
    void b2;
  });

  it("(h) SIGKILL crash mid-IMPLEMENTING -> resume reclaiming dead .proc.lock and rolling back dirty tree", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(startRes.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");

    // Run until Gauntlet fails once (Attempt 1 checkpointed), then pause at quota on Attempt 2
    setMockScenario([
      {
        resultText: "Attempt 1",
        mutateFiles: { "app.mjs": "export function value() { return 2; }\n" },
      },
      { status: "quota_exhausted", resultText: "" },
    ]);
    await approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });

    // Simulate SIGKILL crash while in IMPLEMENTING with dirty repo and stale .proc.lock
    const crashed = readState(startRes.questDir);
    crashed.state = "IMPLEMENTING";
    crashed.interruptedState = null;
    fs.writeFileSync(path.join(startRes.questDir, "state.json"), JSON.stringify(crashed, null, 2));
    fs.writeFileSync(path.join(repoDir, "dirty-crash.txt"), "uncommitted crash edit\n", "utf8");
    const lockPath = path.join(guildRoot, "quests", repoSlug, ".proc.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, startedAtUtc: "2020-01-01T00:00:00.000Z", questId: startRes.questId }),
      "utf8"
    );

    setMockScenario([
      {
        resultText: "Clean recovery attempt",
        mutateFiles: {
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);

    const res = await resumeQuest({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(res.ok, true);
    assert.equal(res.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(fs.existsSync(path.join(repoDir, "dirty-crash.txt")), false);
    assert.equal(fs.existsSync(lockPath), false);
  });

  it("(i) GAUNTLET retry cap -> BLOCKED_DM -> resume --grant-retries 1 increments both gauntlet and artificerAttempts", async () => {
    const { guildRoot, repoSlug } = setupTestEnv({
      manifestOverrides: {
        retryLimits: { spec: 5, gauntlet: 1, paladin: 2, maxArtificerAttempts: 1 },
      },
    });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(startRes.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");

    setMockScenario([
      {
        resultText: "Attempt 1 broken",
        mutateFiles: { "app.mjs": "export function value() { return 2; }\n" },
      },
    ]);

    const blockedRes = await approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.state.state, "BLOCKED_DM");
    assert.equal(blockedRes.state.interruptedState, "GAUNTLET");

    setMockScenario([
      {
        resultText: "Attempt 2 fixes test",
        mutateFiles: {
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);

    const resumed = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      grantRetries: 1,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(resumed.state.grantedRetries.gauntlet, 1);
    assert.equal(resumed.state.grantedRetries.artificerAttempts, 1);
  });

  it("(j) zero-diff exit, read-only mutation, .env creation (preserving pre-existing .env), and unauthorized commit -> rollback", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      preExistingEnv: true,
      manifestOverrides: {
        retryLimits: { spec: 1, gauntlet: 3, paladin: 2, maxArtificerAttempts: 2 },
      },
    });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Read-only mutation during Sage -> BLOCKED_DM and repo rolled back? (assertUnchangedRepo throws violation)
    setMockScenario([
      {
        resultText: "# Draft\n\nValid draft spec with sufficient content length for validation.",
        mutateFiles: { "README.md": "illegal read-only mutation\n" },
      },
    ]);
    const roRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    assert.equal(roRes.ok, false);
    assert.equal(roRes.state.state, "BLOCKED_DM");
    assert.equal(fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), "# Sample Repo\n");

    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(q.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");

    // Attempt 1: zero-diff -> increments artificerAttempts; Attempt 2: creates .env.local secret -> archived & deleted while pre-existing .env preserved
    setMockScenario([
      { resultText: "Did nothing" },
      {
        resultText: "Created secret",
        mutateFiles: { "app.mjs": "export function value() { return 2; }\n" },
        createEnvFile: ".env.local",
      },
    ]);
    const envBlock = await approveSpec({ guildRoot, questId: q.questId, github: gh.api, sleepFn });
    assert.equal(envBlock.ok, false);
    assert.equal(envBlock.state.state, "BLOCKED_DM");
    assert.equal(fs.existsSync(path.join(repoDir, ".env.local")), false);
    assert.equal(fs.existsSync(path.join(repoDir, ".env")), true);
    assert.equal(fs.existsSync(path.join(repoDir, ".env.example")), true);

    // Grant retries and test unauthorized commit -> BLOCKED_DM
    setMockScenario([
      {
        resultText: "Committed directly",
        mutateFiles: { "app.mjs": "export function value() { return 2; }\n" },
        createGitCommit: "chore: rogue commit",
      },
    ]);
    const commitBlock = await resumeQuest({
      guildRoot,
      questId: q.questId,
      grantRetries: 1,
      github: gh.api,
      sleepFn,
    });
    assert.equal(commitBlock.ok, false);
    assert.equal(commitBlock.state.state, "BLOCKED_DM");
    assert.ok(commitBlock.reason.toLowerCase().includes("commit"));
  });

  it("(k) abort --to-base (active lease vs pre-branch ANALYZING/AWAITING_SPEC_APPROVAL safe skip)", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Pre-branch abort from AWAITING_SPEC_APPROVAL skips Git mutations
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q1 = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    const headBefore = await getHeadSha(repoDir, { guildRoot });
    const abortPre = await abortQuest({ guildRoot, questId: q1.questId, toBase: true });
    assert.equal(abortPre.state.state, "ABORTED");
    assert.equal(await getCurrentBranch(repoDir, { guildRoot }), "main");
    assert.equal(await getHeadSha(repoDir, { guildRoot }), headBefore);

    // Active lease abort --to-base archives, rolls back, switches to main, and releases lease
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q2 = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(q2.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");
    setMockScenario([
      {
        resultText: "Attempt 1",
        mutateFiles: { "app.mjs": "export function value() { return 2; }\n" },
      },
      { status: "quota_exhausted", resultText: "" },
    ]);
    const paused = await approveSpec({ guildRoot, questId: q2.questId, github: gh.api, sleepFn });
    assert.equal(paused.state.state, "PAUSED_QUOTA");
    assert.equal(await getCurrentBranch(repoDir, { guildRoot }), paused.state.branchName);
    assert.ok(readCheckoutLease(guildRoot, repoSlug));

    const abortActive = await abortQuest({ guildRoot, questId: q2.questId, toBase: true });
    assert.equal(abortActive.state.state, "ABORTED");
    assert.equal(await getCurrentBranch(repoDir, { guildRoot }), "main");
    assert.equal(readCheckoutLease(guildRoot, repoSlug), null);
  });

  it("(l) bard on COMPLETED and early-ABORTED quests (pt-BR and en)", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Completed quest -> Bard en
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    fs.writeFileSync(path.join(q.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");
    setMockScenario([
      {
        resultText: "Implemented change.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);
    await approveSpec({ guildRoot, questId: q.questId, github: gh.api, sleepFn });
    gh.state.prState = "MERGED";
    await resumeQuest({ guildRoot, questId: q.questId, github: gh.api, sleepFn });

    setMockScenario([
      { resultText: "# How We Built Issue #42\n\nA detailed technical walkthrough grounded in events and patches." },
    ]);
    let bardOut = "";
    const bardCompleted = await runBardCommand({
      guildRoot,
      positionals: ["bard", q.questId],
      values: { lang: "en" },
      stdout: { write: (s) => { bardOut += s; } },
      stderr: { write: () => {} },
      sleepFn,
    });
    assert.equal(bardCompleted.exitCode, 0);
    assert.ok(fs.existsSync(path.join(q.questDir, "drafts", "article-en.md")));
    assert.ok(bardOut.includes("article-en.md"));

    // Early-ABORTED quest -> Bard pt-BR (switch repo back to main first)
    rawGit(repoDir, ["checkout", "main"]);
    setMockScenario([
      { resultText: "# Draft\n\nEarly draft spec for aborted quest test with sufficient length." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const qAborted = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 43, github: gh.api, sleepFn });
    await abortQuest({ guildRoot, questId: qAborted.questId });

    setMockScenario([
      { resultText: "# Lições de uma Quest Abortada\n\nAnálise técnica da especificação antes da implementação." },
    ]);
    const bardAborted = await runBardCommand({
      guildRoot,
      positionals: ["bard", qAborted.questId],
      values: { lang: "pt-BR" },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      sleepFn,
    });
    assert.equal(bardAborted.exitCode, 0);
    assert.ok(fs.existsSync(path.join(qAborted.questDir, "drafts", "article-pt-BR.md")));
  });

  it("strips agy-style conversational preambles across Sage, Goldfish, and Bard artifacts on disk", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      {
        resultText: [
          "I will start by reading README.md and app.mjs to draft the specification.",
          "Let me organize the proposed plan below.",
          "",
          "# Draft Spec — Issue #42",
          "",
          "Initial draft plan for updating app.mjs to return 2 with complete test coverage.",
        ].join("\n"),
      },
      {
        resultText: [
          "I will read spec.draft.md and audit it against the codebase.",
          "Here are the review findings:",
          "",
          "# Goldfish Review (combined)",
          "",
          "- [BLOCKER] Verify error handling for invalid inputs in app.mjs.",
          "- [MAJOR] Clarify return value contract and add regression coverage.",
          "- [MAJOR] Document edge cases in the specification.",
          "",
        ].join("\n"),
      },
      {
        resultText: [
          "I have reviewed the draft and Goldfish summary and will now synthesize the final spec.",
          "",
          "# Battle Plan — Issue #42",
          "",
          "## Overview",
          "Update `app.mjs` so `value()` returns `2`, and update `test/app.test.mjs` with regression coverage.",
          "",
          "## Post-PR DM Checklist",
          "- 🛑 Verify runtime docs manually after merge.",
          "",
        ].join("\n"),
      },
    ]);

    const q = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      github: gh.api,
      sleepFn,
    });
    assert.equal(q.ok, true);
    assert.equal(q.state.state, "AWAITING_SPEC_APPROVAL");

    const draftText = fs.readFileSync(
      path.join(q.questDir, "artifacts", "spec.draft.md"),
      "utf8"
    );
    assert.ok(draftText.startsWith("# Draft Spec — Issue #42"));
    assert.equal(draftText.includes("I will start by reading"), false);

    const goldfishText = fs.readFileSync(
      path.join(q.questDir, "artifacts", "goldfish-combined.md"),
      "utf8"
    );
    assert.ok(goldfishText.startsWith("# Goldfish Review (combined)"));
    assert.equal(goldfishText.includes("I will read spec.draft.md"), false);

    const summaryText = fs.readFileSync(
      path.join(q.questDir, "artifacts", "goldfish-summary.md"),
      "utf8"
    );
    assert.ok(summaryText.startsWith("# Goldfish Review Summary"));
    assert.equal(summaryText.includes("I will read spec.draft.md"), false);
    assert.ok(summaryText.includes("| combined | 1 | 2 | 0 |"));
    assert.ok(summaryText.includes("| **Total** | **1** | **2** | **0** |"));

    const specText = fs.readFileSync(path.join(q.questDir, "spec.md"), "utf8");
    assert.ok(specText.startsWith("# Battle Plan — Issue #42"));
    assert.equal(specText.includes("I have reviewed the draft"), false);

    const aborted = await abortQuest({ guildRoot, questId: q.questId });
    assert.equal(aborted.state.state, "ABORTED");

    setMockScenario([
      {
        resultText: [
          "Vou começar lendo events.jsonl e os artefatos da quest para redigir o artigo.",
          "Segue o artigo completo em Markdown:",
          "",
          "```markdown",
          "# Crônica Técnica da Quest #42",
          "",
          "Análise detalhada das decisões de arquitetura e da validação determinística no The Guild.",
          "```",
        ].join("\n"),
      },
    ]);

    const bardRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", q.questId],
      values: { lang: "pt-BR" },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      sleepFn,
    });
    assert.equal(bardRes.exitCode, 0);

    const articlePath = path.join(q.questDir, "drafts", "article-pt-BR.md");
    assert.ok(fs.existsSync(articlePath));
    const articleText = fs.readFileSync(articlePath, "utf8");
    assert.ok(articleText.startsWith("# Crônica Técnica da Quest #42"));
    assert.equal(articleText.includes("Vou começar lendo"), false);
    assert.equal(articleText.includes("```markdown"), false);
  });

  it("CLI parseArgs, doctor, quest status/TTY guard, exit codes, and re-entrant signal handler", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();

    const parsed = parseGuildCliArgs([
      "quest",
      "approve",
      "q-1",
      "--with-paladin",
      "--allow-open-checkpoints",
      "--force",
      "--verbose",
    ]);
    assert.deepEqual(parsed.positionals, ["quest", "approve", "q-1"]);
    assert.equal(parsed.values["with-paladin"], true);
    assert.equal(parsed.values["allow-open-checkpoints"], true);
    assert.equal(parsed.values.force, true);
    assert.equal(parsed.values.verbose, true);
    assert.throws(() => parseGuildCliArgs(["doctor", "--unknown-flag"]));

    assert.equal(mapStateToExitCode("AWAITING_SPEC_APPROVAL"), 0);
    assert.equal(mapStateToExitCode("PAUSED_QUOTA"), 2);
    assert.equal(mapStateToExitCode("BLOCKED_DM"), 3);
    assert.equal(mapStateToExitCode("FAILED"), 1);

    let docOut = "";
    const docRes = await runDoctorCommand({
      guildRoot,
      values: { repo: repoSlug },
      stdout: { write: (s) => { docOut += s; } },
      stderr: { write: () => {} },
      github: gh.api,
    });
    assert.equal(docRes.exitCode, 0);
    assert.ok(docOut.includes("[PASS] node >= 22"));

    // Non-TTY quest start without --issue must fail with exitCode 1
    let errOut = "";
    const nonTtyRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "start"],
      values: { repo: repoSlug },
      isTTY: false,
      stdout: { write: () => {} },
      stderr: { write: (s) => { errOut += s; } },
      github: gh.api,
    });
    assert.equal(nonTtyRes.exitCode, 1);
    assert.ok(errOut.includes("--issue <N> is required"));

    // Re-entrant SIGINT handler runs cleanup once and exits 130
    const calls = [];
    const signalContext = {
      activePids: new Set([1234]),
      activeQuestId: "q-sig",
      activeQuestDir: null,
      activeState: null,
      releaseLock: () => calls.push("lock"),
    };
    const handler = createSignalHandler(signalContext, {
      killTree: async (pid) => { calls.push(`kill:${pid}`); },
      cleanupDocker: async (qid) => { calls.push(`docker:${qid}`); return { removed: [] }; },
      flushState: () => calls.push("flush"),
      exitFn: (code) => calls.push(`exit:${code}`),
    });
    await Promise.all([handler(), handler()]);
    assert.deepEqual(calls, ["kill:1234", "docker:q-sig", "lock", "exit:130"]);
  });
});
