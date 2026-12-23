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
import { canonicalizePath } from "../src/config/manifest.mjs";
import { getCurrentBranch, getHeadSha } from "../src/core/git.mjs";
import {
  acquireProcessLock,
  createInitialState,
  initQuestStore,
  readCheckoutLease,
  readEvents,
  readState,
  writeArtifact,
  writeState,
} from "../src/core/store.mjs";
import {
  abortQuest,
  approveSpec,
  createRateLimitedRunner,
  resumeQuest,
  reviseSpec,
  startQuest,
} from "../src/fsm/engine.mjs";
import {
  buildQuestViewModel,
  projectReplayViewModel,
} from "../src/observer/public/viewmodel.js";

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
    issueComments: [],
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
    async commentOnIssue({ repoPath, issueNumber, bodyFile }) {
      if (overrides.commentError) {
        throw new Error(overrides.commentError);
      }
      const bodyText = fs.readFileSync(bodyFile, "utf8");
      const entry = {
        repoPath,
        issueNumber: Number(issueNumber),
        bodyFile,
        bodyText,
      };
      if (typeof overrides.onComment === "function") {
        await overrides.onComment(entry);
      }
      state.issueComments.push(entry);
      return {
        number: Number(issueNumber),
        url: `https://github.com/example/sample-repo/issues/${issueNumber}#issuecomment-${state.issueComments.length}`,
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
      () => reviseSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn }),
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
      github: gh.api,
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
      github: gh.api,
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
    const { guildRoot, repoSlug: _repoSlug, manifest } = setupTestEnv();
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
    const { guildRoot, repoDir: _repoDir, bareDir, repoSlug } = setupTestEnv();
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

  it("posts ordered persona comments across lifecycle, persists Sage state first, and matches artifacts/state", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const observedStatesOnSageComment = [];
    const gh = makeFakeGithub({
      onComment: (entry) => {
        if (entry.bodyText.includes(":sage-rev1 -->")) {
          const qDir = path.resolve(path.dirname(entry.bodyFile), "..", "..");
          observedStatesOnSageComment.push(readState(qDir).state);
        }
      },
    });
    const sleepFn = async () => {};

    // Rev 1: startQuest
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
    assert.deepEqual(observedStatesOnSageComment, ["AWAITING_SPEC_APPROVAL"]);

    // Rev 2: reviseSpec --re-audit
    const specPath = path.join(startRes.questDir, "spec.md");
    fs.writeFileSync(
      specPath,
      VALID_SPEC_WITH_CHECKPOINT + "\n<!-- REVIEW: confirm return value -->\n",
      "utf8"
    );
    setMockScenario([
      { resultText: "# Revised Draft Spec\n\nUpdated draft incorporating DM review note." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const revRes = await reviseSpec({
      guildRoot,
      questId: startRes.questId,
      reAudit: true,
      github: gh.api,
      sleepFn,
    });
    assert.equal(revRes.ok, true);

    // Approve with Paladin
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
      github: gh.api,
      sleepFn,
    });
    assert.equal(appRes.ok, true);
    assert.equal(appRes.state.state, "AWAITING_PR_APPROVAL");

    const expectedKeys = [
      "goldfish-rev1",
      "sage-rev1",
      "goldfish-rev2",
      "sage-rev2",
      "artificer-attempt-1",
      "gauntlet-attempt-1",
      "paladin-attempt-1",
    ];
    assert.equal(gh.state.issueComments.length, expectedKeys.length);

    const finalState = readState(startRes.questDir);
    for (let i = 0; i < expectedKeys.length; i += 1) {
      const key = expectedKeys[i];
      const posted = gh.state.issueComments[i];
      assert.ok(
        posted.bodyText.includes(`<!-- guild-comment: ${startRes.questId}:${key} -->`),
        `Expected comment #${i} to be ${key}, got:\n${posted.bodyText}`
      );
      const record = finalState.postedComments[key];
      assert.ok(record, `Missing state.postedComments[${key}]`);
      assert.equal(record.artifactPath, `artifacts/comments/${key}.md`);
      const diskArtifact = fs.readFileSync(path.join(startRes.questDir, record.artifactPath), "utf8");
      assert.equal(diskArtifact, posted.bodyText);
    }
  });

  it("separates Gauntlet preflight failure comment key from resumed trial comment key", async () => {
    const flagDir = makeTempDir("guild-preflight-flag-");
    const preflightFlag = path.join(flagDir, "ready.flag");
    const { guildRoot, repoSlug } = setupTestEnv({
      manifestOverrides: {
        gauntlet: {
          preflightCmd: makeTestCmd(
            `const fs = require("node:fs"); if (!fs.existsSync(${JSON.stringify(preflightFlag)})) { console.error("db down"); process.exit(1); }`
          ),
          commands: [
            {
              name: "test",
              cmd: makeTestCmd("import('./test/app.test.mjs');"),
              required: true,
            },
          ],
        },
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

    setMockScenario([
      {
        resultText: "Updated app and tests.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);
    const blockedRes = await approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.state.state, "BLOCKED_DM");
    assert.equal(blockedRes.state.interruptedState, "GAUNTLET");

    // Fix preflight condition and resume -> runs Gauntlet attempt 1 again and passes
    fs.writeFileSync(preflightFlag, "ok", "utf8");
    const resumed = await resumeQuest({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");

    const finalState = readState(startRes.questDir);
    assert.ok(finalState.postedComments["gauntlet-attempt-1-preflight"]);
    assert.ok(finalState.postedComments["gauntlet-attempt-1"]);

    const preflightComment = gh.state.issueComments.find((c) =>
      c.bodyText.includes(":gauntlet-attempt-1-preflight -->")
    );
    const trialComment = gh.state.issueComments.find((c) =>
      c.bodyText.includes(":gauntlet-attempt-1 -->")
    );
    assert.ok(preflightComment);
    assert.ok(preflightComment.bodyText.includes("Preflight Failed (Attempt #1)"));
    assert.ok(trialComment);
    assert.ok(trialComment.bodyText.includes("Trial Passed (Attempt #1)"));
  });

  it("posts escalation wording when Paladin REQUEST_CHANGES hits retry cap, deduplicates Goldfish on ANALYZING resume, and treats comment errors as non-fatal", async () => {
    const sleepFn = async () => {};

    // 1. Paladin retry-cap REQUEST_CHANGES -> BLOCKED_DM posts escalation wording
    const env1 = setupTestEnv({
      manifestOverrides: {
        retryLimits: { spec: 5, gauntlet: 3, paladin: 1, maxArtificerAttempts: 5 },
      },
    });
    const gh1 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q1 = await startQuest({ guildRoot: env1.guildRoot, repoArg: env1.repoSlug, issueNumber: 42, github: gh1.api, sleepFn });
    setMockScenario([
      {
        resultText: "Attempt 1 edits.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
      {
        structuredOutput: {
          verdict: "REQUEST_CHANGES",
          summary: "Missing edge-case guard.",
          findings: [
            {
              severity: "blocker",
              file: "app.mjs",
              line: 1,
              issue: "Guard missing",
              fix: "Add guard",
            },
          ],
        },
      },
    ]);
    const palBlocked = await approveSpec({
      guildRoot: env1.guildRoot,
      questId: q1.questId,
      withPaladin: true,
      github: gh1.api,
      sleepFn,
    });
    assert.equal(palBlocked.ok, false);
    assert.equal(palBlocked.state.state, "BLOCKED_DM");
    const palComment = gh1.state.issueComments.find((c) =>
      c.bodyText.includes(":paladin-attempt-1 -->")
    );
    assert.ok(palComment);
    assert.ok(palComment.bodyText.includes("retry limits are exhausted — escalating to the Dungeon Master"));
    assert.equal(palComment.bodyText.includes("sent the work back to the forge"), false);

    // 2. ANALYZING quota pause after Goldfish -> resume does not duplicate Goldfish comment, posts Sage once
    const env2 = setupTestEnv({ repoSlug: "repo-resume-idemp" });
    const gh2 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { status: "quota_exhausted", resultText: "" },
    ]);
    const q2Paused = await startQuest({ guildRoot: env2.guildRoot, repoArg: env2.repoSlug, issueNumber: 42, github: gh2.api, sleepFn });
    assert.equal(q2Paused.ok, false);
    assert.equal(q2Paused.state.state, "PAUSED_QUOTA");
    assert.equal(gh2.state.issueComments.length, 1);
    assert.ok(gh2.state.issueComments[0].bodyText.includes(":goldfish-rev1 -->"));

    setMockScenario([{ resultText: VALID_SPEC_RESOLVED }]);
    const q2Resumed = await resumeQuest({ guildRoot: env2.guildRoot, questId: q2Paused.questId, github: gh2.api, sleepFn });
    assert.equal(q2Resumed.ok, true);
    assert.equal(q2Resumed.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(gh2.state.issueComments.length, 2);
    assert.ok(gh2.state.issueComments[1].bodyText.includes(":sage-rev1 -->"));

    // 3. Non-fatal comment failure: quest still reaches AWAITING_SPEC_APPROVAL and AWAITING_PR_APPROVAL
    const env3 = setupTestEnv({ repoSlug: "repo-comment-err" });
    const gh3 = makeFakeGithub({ commentError: "GitHub 503 Service Unavailable" });
    const warnLines = [];
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q3Start = await startQuest({
      guildRoot: env3.guildRoot,
      repoArg: env3.repoSlug,
      issueNumber: 42,
      github: gh3.api,
      onVerboseLine: (line) => warnLines.push(line),
      sleepFn,
    });
    assert.equal(q3Start.ok, true);
    assert.equal(q3Start.state.state, "AWAITING_SPEC_APPROVAL");
    assert.ok(warnLines.some((l) => l.includes("GitHub 503 Service Unavailable")));

    setMockScenario([
      {
        resultText: "Updated app and tests.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);
    const q3App = await approveSpec({
      guildRoot: env3.guildRoot,
      questId: q3Start.questId,
      github: gh3.api,
      onVerboseLine: (line) => warnLines.push(line),
      sleepFn,
    });
    assert.equal(q3App.ok, true);
    assert.equal(q3App.state.state, "AWAITING_PR_APPROVAL");

    // 4. --no-comments CLI flag and manifest issueComments: false suppress all commentOnIssue calls
    const parsedNoComments = parseGuildCliArgs(["quest", "start", "--repo", "demo", "--issue", "12", "--no-comments"]);
    assert.equal(parsedNoComments.values["no-comments"], true);

    const env4 = setupTestEnv({
      repoSlug: "repo-no-comments-manifest",
      manifestOverrides: { issueComments: false },
    });
    const gh4 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q4 = await startQuest({ guildRoot: env4.guildRoot, repoArg: env4.repoSlug, issueNumber: 42, github: gh4.api, sleepFn });
    assert.equal(q4.ok, true);
    assert.equal(gh4.state.issueComments.length, 0);

    const env5 = setupTestEnv({ repoSlug: "repo-no-comments-cli" });
    const gh5 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const q5 = await startQuest({
      guildRoot: env5.guildRoot,
      repoArg: env5.repoSlug,
      issueNumber: 42,
      comments: false,
      github: gh5.api,
      sleepFn,
    });
    assert.equal(q5.ok, true);
    assert.equal(gh5.state.issueComments.length, 0);
  });
});

const VALID_DESIGN_WITH_CHECKPOINT = [
  "# Visual & UX Design Spec — Issue #42: Implement Phase Four Feature",
  "",
  "## Information Architecture & Wireframes",
  "```text",
  "+--------------------------+",
  "| Header                   |",
  "| [Main View]              |",
  "+--------------------------+",
  "```",
  "",
  "## Open UX Decisions",
  "- 🛑 Should the action bar be sticky on mobile? — Options: (A) Sticky, (B) Inline",
  "",
].join("\n");

const VALID_DESIGN_RESOLVED = [
  "# Visual & UX Design Spec — Issue #42: Implement Phase Four Feature",
  "",
  "## Information Architecture & Wireframes",
  "```text",
  "+--------------------------+",
  "| Header                   |",
  "| [Main View]              |",
  "+--------------------------+",
  "```",
  "",
  "## Open UX Decisions",
  "None.",
  "",
].join("\n");

describe("Illusionist (DESIGNING) FSM and CLI integration tests", () => {
  it("keeps default opt-out behavior and prevents legacy state.json from inheriting manifest.illusionistEnabled", async () => {
    const { guildRoot, repoSlug, manifest } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Default start without --with-illusionist never enters DESIGNING
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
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
    assert.equal(startRes.state.illusionistEnabled, false);
    assert.equal(startRes.designPath, undefined);
    assert.equal(fs.existsSync(path.join(startRes.questDir, "design.md")), false);

    // Simulate a legacy pre-Issue-#5 state.json (missing illusionistEnabled, retryCounts.illusionist, etc.)
    // while manifest later enables illusionistEnabled: true
    fs.writeFileSync(
      path.join(guildRoot, "repos", `${repoSlug}.json`),
      JSON.stringify({ ...manifest, illusionistEnabled: true }, null, 2) + "\n",
      "utf8"
    );
    const legacyState = readState(startRes.questDir);
    delete legacyState.illusionistEnabled;
    delete legacyState.retryCounts.illusionist;
    delete legacyState.grantedRetries.illusionist;
    delete legacyState.checkpoint1.designSha256;
    delete legacyState.checkpoint1.designManualDiffPath;
    delete legacyState.substeps["1"].runIllusionist;
    writeState(startRes.questDir, legacyState);

    // Revise on legacy state must NOT invoke Illusionist even though manifest has illusionistEnabled: true
    fs.writeFileSync(
      path.join(startRes.questDir, "spec.md"),
      VALID_SPEC_RESOLVED + "\n<!-- DM edit -->\n",
      "utf8"
    );
    setMockScenario([{ resultText: VALID_SPEC_RESOLVED }]);
    const revRes = await reviseSpec({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(revRes.ok, true);
    assert.equal(revRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(fs.existsSync(path.join(startRes.questDir, "design.md")), false);

    // Approve on legacy state succeeds without design.md and writes full checkpoint1 schema with nulls
    setMockScenario([
      {
        resultText: "Updated app and tests.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
    ]);
    const appRes = await approveSpec({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(appRes.ok, true);
    assert.equal(appRes.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(appRes.state.checkpoint1.designSha256, null);
    assert.equal(appRes.state.checkpoint1.designManualDiffPath, null);
    const events = readEvents(startRes.questDir).map((e) => e.eventType);
    assert.equal(events.includes("illusionist_completed"), false);

    // Legacy state on resumeQuest and abortQuest also stays opt-out (does not inherit manifest.illusionistEnabled)
    const preResumeState = readState(startRes.questDir);
    delete preResumeState.illusionistEnabled;
    writeState(startRes.questDir, preResumeState);
    const legacyResume = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(legacyResume.ok, true);
    assert.equal(legacyResume.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(fs.existsSync(path.join(startRes.questDir, "design.md")), false);

    const legacyAbort = await abortQuest({
      guildRoot,
      questId: startRes.questId,
    });
    assert.equal(legacyAbort.ok, true);
    assert.equal(legacyAbort.state.state, "ABORTED");
  });

  it("runs opt-in Illusionist happy path (--with-illusionist and manifest), source-attributed checkpoints, manual design diff, and downstream prompt injection", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    const headBefore = rawGit(repoDir, ["rev-parse", "HEAD"]);
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
      { resultText: VALID_DESIGN_WITH_CHECKPOINT },
    ]);
    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      withIllusionist: true,
      github: gh.api,
      sleepFn,
    });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(startRes.state.illusionistEnabled, true);
    assert.ok(startRes.designPath && fs.existsSync(startRes.designPath));
    assert.equal(startRes.unresolvedCheckpoints.length, 1);

    // Repo untouched during ANALYZING and DESIGNING
    assert.equal(rawGit(repoDir, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(rawGit(repoDir, ["status", "--porcelain"]), "");

    // Ordered comments: goldfish-rev1, sage-rev1 (handoff wording), illusionist-rev1
    assert.equal(gh.state.issueComments.length, 3);
    assert.ok(gh.state.issueComments[0].bodyText.includes(":goldfish-rev1 -->"));
    assert.ok(gh.state.issueComments[1].bodyText.includes(":sage-rev1 -->"));
    assert.ok(gh.state.issueComments[1].bodyText.includes("Illusionist"));
    assert.equal(gh.state.issueComments[1].bodyText.includes("guild quest approve"), false);
    assert.ok(gh.state.issueComments[2].bodyText.includes(":illusionist-rev1 -->"));

    // Source-attributed UNRESOLVED_CHECKPOINTS for design.md only
    await assert.rejects(
      () => approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn }),
      (err) =>
        err.code === "UNRESOLVED_CHECKPOINTS" &&
        err.message.includes("in design.md") &&
        err.specUnresolved.length === 0 &&
        err.designUnresolved.length === 1
    );

    // Source-attributed UNRESOLVED_CHECKPOINTS for both spec.md and design.md
    fs.writeFileSync(path.join(startRes.questDir, "spec.md"), VALID_SPEC_WITH_CHECKPOINT, "utf8");
    await assert.rejects(
      () => approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn }),
      (err) =>
        err.code === "UNRESOLVED_CHECKPOINTS" &&
        err.message.includes("in spec.md and design.md") &&
        err.specUnresolved.length === 1 &&
        err.designUnresolved.length === 1
    );

    // Resolve checkpoints directly in spec.md and design.md (manual DM edit to design.md)
    fs.writeFileSync(path.join(startRes.questDir, "spec.md"), VALID_SPEC_RESOLVED, "utf8");
    const manuallyEditedDesign = VALID_DESIGN_RESOLVED + "\n<!-- DM manual tweak: use compact spacing -->\n";
    fs.writeFileSync(path.join(startRes.questDir, "design.md"), manuallyEditedDesign, "utf8");

    setMockScenario([
      {
        resultText: "Implemented feature and UI changes.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
      },
      {
        structuredOutput: {
          verdict: "APPROVE",
          summary: "Matches both spec.md and design.md.",
          findings: [],
        },
      },
    ]);
    const appRes = await approveSpec({
      guildRoot,
      questId: startRes.questId,
      withPaladin: true,
      github: gh.api,
      sleepFn,
    });
    assert.equal(appRes.ok, true);
    assert.equal(appRes.state.state, "AWAITING_PR_APPROVAL");
    assert.ok(appRes.state.checkpoint1.designSha256);
    assert.equal(appRes.state.checkpoint1.designManualDiffPath, "artifacts/design-manual-diff.patch");
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "design-manual-diff.patch")));

    // Verify design.md injected into Artificer and Paladin prompts
    const artificerPrompt = fs.readFileSync(
      path.join(startRes.questDir, "logs", "prompt-artificer-1.md"),
      "utf8"
    );
    assert.ok(artificerPrompt.includes("Visual & UX Design Spec — Issue #42"));
    assert.ok(artificerPrompt.includes("use compact spacing"));

    const paladinPrompt = fs.readFileSync(
      path.join(startRes.questDir, "logs", "prompt-paladin-1.md"),
      "utf8"
    );
    assert.ok(paladinPrompt.includes("Visual & UX Design Spec — Issue #42"));
    assert.ok(paladinPrompt.includes("use compact spacing"));

    // Verify Bard also receives design.md
    setMockScenario([
      { resultText: "# Technical Chronicle\n\nDetailed chronicle covering Sage, Illusionist, and Artificer milestones." },
    ]);
    const bardRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", startRes.questId],
      values: { lang: "en" },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      sleepFn,
    });
    assert.equal(bardRes.exitCode, 0);
    const bardPrompt = fs.readFileSync(
      path.join(startRes.questDir, "logs", "prompt-bard-en.md"),
      "utf8"
    );
    assert.ok(bardPrompt.includes("Visual & UX Design Spec — Issue #42"));

    // Verify illusionist_completed and spec_approved design artifactRef in events.jsonl
    const events = readEvents(startRes.questDir);
    const illuEvent = events.find((e) => e.eventType === "illusionist_completed");
    assert.ok(illuEvent);
    assert.equal(illuEvent.fromState, "DESIGNING");
    assert.equal(illuEvent.toState, "AWAITING_SPEC_APPROVAL");
    const specReadyEvent = events.find((e) => e.eventType === "spec_ready");
    assert.equal(specReadyEvent.toState, "DESIGNING");
    const approvedEvent = events.find((e) => e.eventType === "spec_approved");
    assert.ok(approvedEvent.artifactRefs.some((r) => r.name === "design" && r.path === "design.md"));

    // Manifest illusionistEnabled: true enables Illusionist without CLI flag
    const envManifest = setupTestEnv({
      repoSlug: "ui-manifest-repo",
      manifestOverrides: { illusionistEnabled: true },
    });
    const ghManifest = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
      { resultText: VALID_DESIGN_RESOLVED },
    ]);
    const manifestStart = await startQuest({
      guildRoot: envManifest.guildRoot,
      repoArg: envManifest.repoSlug,
      issueNumber: 42,
      github: ghManifest.api,
      sleepFn,
    });
    assert.equal(manifestStart.ok, true);
    assert.equal(manifestStart.state.illusionistEnabled, true);
    assert.ok(fs.existsSync(path.join(manifestStart.questDir, "design.md")));
  });

  it("handles revise interaction: zero-diff rejection, spec-only -> Sage + Illusionist, and design-only -> Illusionist directly", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
      { resultText: VALID_DESIGN_RESOLVED },
    ]);
    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      withIllusionist: true,
      github: gh.api,
      sleepFn,
    });
    assert.equal(startRes.ok, true);

    // 1. Neither spec.md nor design.md edited -> ZERO_SPEC_DIFF
    await assert.rejects(
      () => reviseSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn }),
      (err) => err.code === "ZERO_SPEC_DIFF"
    );

    // 2. Spec-only edit -> re-runs Sage then Illusionist (rev 2)
    fs.writeFileSync(
      path.join(startRes.questDir, "spec.md"),
      VALID_SPEC_RESOLVED + "\n## Extra Requirement\nSupport keyboard shortcut.\n",
      "utf8"
    );
    const rolesRev2 = [];
    setMockScenario([
      (req) => {
        rolesRev2.push(req.role);
        return { resultText: VALID_SPEC_RESOLVED + "\n## Extra Requirement\nSupport keyboard shortcut.\n" };
      },
      (req) => {
        rolesRev2.push(req.role);
        return { resultText: VALID_DESIGN_RESOLVED + "\n## Keyboard Shortcuts\nPress Enter.\n" };
      },
    ]);
    const rev2 = await reviseSpec({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(rev2.ok, true);
    assert.equal(rev2.state.specRevision, 2);
    assert.deepEqual(rolesRev2, ["sage", "illusionist"]);
    assert.ok(rev2.designPath);

    // 3. Design-only edit -> skips Sage, persists design-rev-2.md + design-diff.patch, runs Illusionist directly (mode: design_only)
    fs.writeFileSync(
      path.join(startRes.questDir, "design.md"),
      VALID_DESIGN_RESOLVED + "\n## Keyboard Shortcuts\nPress Enter or Space.\n<!-- REVIEW: enlarge CTA button -->\n",
      "utf8"
    );
    const rolesRev3 = [];
    setMockScenario([
      (req) => {
        rolesRev3.push(req.role);
        return { resultText: VALID_DESIGN_RESOLVED + "\n## Keyboard Shortcuts\nLarge CTA button + Enter/Space.\n" };
      },
    ]);
    const rev3 = await reviseSpec({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(rev3.ok, true);
    assert.equal(rev3.state.specRevision, 3);
    assert.equal(rev3.state.substeps["3"].mode, "design_only");
    assert.deepEqual(rolesRev3, ["illusionist"]);
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "design-rev-2.md")));
    assert.ok(fs.existsSync(path.join(startRes.questDir, "artifacts", "design-diff.patch")));
    assert.ok(rev3.archivedDesignPath);
    const promptRev3 = fs.readFileSync(
      path.join(startRes.questDir, "logs", "prompt-illusionist-rev3.md"),
      "utf8"
    );
    assert.ok(promptRev3.includes("enlarge CTA button"));
  });

  it("recovers cleanly from quota pause, validation-cap BLOCKED_DM, crash in DESIGNING, and pause in ANALYZING", async () => {
    const sleepFn = async () => {};

    // 1. Quota pause in DESIGNING -> resume enters DESIGNING directly without re-running Sage/Goldfish or duplicating comments
    const env1 = setupTestEnv({ repoSlug: "repo-design-quota" });
    const gh1 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_WITH_CHECKPOINT },
      { status: "quota_exhausted", resultText: "" },
    ]);
    const q1 = await startQuest({
      guildRoot: env1.guildRoot,
      repoArg: env1.repoSlug,
      issueNumber: 42,
      withIllusionist: true,
      github: gh1.api,
      sleepFn,
    });
    assert.equal(q1.ok, false);
    assert.equal(q1.state.state, "PAUSED_QUOTA");
    assert.equal(q1.state.interruptedState, "DESIGNING");
    assert.equal(gh1.state.issueComments.length, 2); // goldfish-rev1 + sage-rev1

    const resumeRoles1 = [];
    setMockScenario([
      (req) => {
        resumeRoles1.push(req.role);
        return { resultText: VALID_DESIGN_WITH_CHECKPOINT };
      },
    ]);
    const res1 = await resumeQuest({
      guildRoot: env1.guildRoot,
      questId: q1.questId,
      github: gh1.api,
      sleepFn,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.state.state, "AWAITING_SPEC_APPROVAL");
    assert.deepEqual(resumeRoles1, ["illusionist"]);
    assert.ok(res1.designPath);
    assert.equal(res1.unresolvedCheckpoints.length, 2); // 1 from spec.md + 1 from design.md
    assert.equal(gh1.state.issueComments.length, 3); // added illusionist-rev1 only, no duplicates

    // 2. Validation-cap BLOCKED_DM in DESIGNING -> resume grants retries to grantedRetries.illusionist
    const env2 = setupTestEnv({
      repoSlug: "repo-design-valcap",
      manifestOverrides: {
        retryLimits: { spec: 5, illusionist: 1, gauntlet: 3, paladin: 2, maxArtificerAttempts: 5 },
      },
    });
    const gh2 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
      { resultText: "too short invalid" },
    ]);
    const q2 = await startQuest({
      guildRoot: env2.guildRoot,
      repoArg: env2.repoSlug,
      issueNumber: 42,
      withIllusionist: true,
      github: gh2.api,
      sleepFn,
    });
    assert.equal(q2.ok, false);
    assert.equal(q2.state.state, "BLOCKED_DM");
    assert.equal(q2.state.interruptedState, "DESIGNING");
    assert.equal(q2.state.retryCounts.illusionist, 1);

    setMockScenario([{ resultText: VALID_DESIGN_RESOLVED }]);
    const res2 = await resumeQuest({
      guildRoot: env2.guildRoot,
      questId: q2.questId,
      github: gh2.api,
      sleepFn,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(res2.state.grantedRetries.illusionist, 1);

    // 3. Crash recovery with state.json stuck in DESIGNING (no checkout lease)
    const crashedState = readState(q2.questDir);
    crashedState.state = "DESIGNING";
    delete crashedState.substeps["1"].illusionist;
    writeState(q2.questDir, crashedState);
    assert.equal(readCheckoutLease(env2.guildRoot, env2.repoSlug), null);

    setMockScenario([{ resultText: VALID_DESIGN_RESOLVED }]);
    const resCrash = await resumeQuest({
      guildRoot: env2.guildRoot,
      questId: q2.questId,
      github: gh2.api,
      sleepFn,
    });
    assert.equal(resCrash.ok, true);
    assert.equal(resCrash.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(readCheckoutLease(env2.guildRoot, env2.repoSlug), null);

    // 4. Pause during ANALYZING on Illusionist-enabled quest -> resume completes ANALYZING and chains into DESIGNING
    const env3 = setupTestEnv({ repoSlug: "repo-analyze-chain" });
    const gh3 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { status: "quota_exhausted", resultText: "" },
    ]);
    const q3 = await startQuest({
      guildRoot: env3.guildRoot,
      repoArg: env3.repoSlug,
      issueNumber: 42,
      withIllusionist: true,
      github: gh3.api,
      sleepFn,
    });
    assert.equal(q3.ok, false);
    assert.equal(q3.state.state, "PAUSED_QUOTA");
    assert.equal(q3.state.interruptedState, "ANALYZING");
    assert.equal(q3.state.substeps["1"].runIllusionist, true);

    const chainRoles = [];
    setMockScenario([
      (req) => { chainRoles.push(req.role); return { resultText: VALID_GOLDFISH }; },
      (req) => { chainRoles.push(req.role); return { resultText: VALID_SPEC_RESOLVED }; },
      (req) => { chainRoles.push(req.role); return { resultText: VALID_DESIGN_RESOLVED }; },
    ]);
    const res3 = await resumeQuest({
      guildRoot: env3.guildRoot,
      questId: q3.questId,
      github: gh3.api,
      sleepFn,
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.state.state, "AWAITING_SPEC_APPROVAL");
    assert.deepEqual(chainRoles, ["goldfish", "sage", "illusionist"]);
    assert.ok(res3.designPath && fs.existsSync(res3.designPath));
  });

  it("blocks on read-only repo violation in DESIGNING (including new gitignored file), supports abort in DESIGNING, and exposes CLI flags/output", async () => {
    const sleepFn = async () => {};

    // 1. Read-only violation (newly created .env) in DESIGNING -> BLOCKED_DM, rolled back, archived
    const env1 = setupTestEnv({ repoSlug: "repo-design-violation" });
    const gh1 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
      { resultText: VALID_DESIGN_RESOLVED, createEnvFile: true },
    ]);
    const violRes = await startQuest({
      guildRoot: env1.guildRoot,
      repoArg: env1.repoSlug,
      issueNumber: 42,
      withIllusionist: true,
      github: gh1.api,
      sleepFn,
    });
    assert.equal(violRes.ok, false);
    assert.equal(violRes.state.state, "BLOCKED_DM");
    assert.equal(violRes.state.interruptedState, "DESIGNING");
    assert.ok(violRes.state.escalation.archiveDir && fs.existsSync(violRes.state.escalation.archiveDir));
    assert.equal(fs.existsSync(path.join(env1.repoDir, ".env")), false);

    // 2. Abort directly from DESIGNING skips repo Git mutations and marks ABORTED
    const stateDesigning = readState(violRes.questDir);
    stateDesigning.state = "DESIGNING";
    writeState(violRes.questDir, stateDesigning);
    const headBeforeAbort = rawGit(env1.repoDir, ["rev-parse", "HEAD"]);
    const abortRes = await abortQuest({
      guildRoot: env1.guildRoot,
      questId: violRes.questId,
    });
    assert.equal(abortRes.ok, true);
    assert.equal(abortRes.state.state, "ABORTED");
    assert.equal(rawGit(env1.repoDir, ["rev-parse", "HEAD"]), headBeforeAbort);

    // 3. CLI surface: --with-illusionist parsing and start/revise/resume/status output
    const parsed = parseGuildCliArgs([
      "quest",
      "start",
      "--repo",
      "demo",
      "--issue",
      "5",
      "--with-illusionist",
    ]);
    assert.equal(parsed.values["with-illusionist"], true);

    const env2 = setupTestEnv({ repoSlug: "repo-design-cli" });
    const gh2 = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient content length for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
      { resultText: VALID_DESIGN_RESOLVED },
    ]);
    let startOut = "";
    const cliStart = await runQuestCommand({
      guildRoot: env2.guildRoot,
      positionals: ["quest", "start"],
      values: { repo: env2.repoSlug, issue: "42", "with-illusionist": true },
      stdout: { write: (s) => { startOut += s; } },
      stderr: { write: () => {} },
      github: gh2.api,
    });
    assert.equal(cliStart.exitCode, 0);
    assert.ok(startOut.includes("Design:"));

    // CLI status shows Design Path and illusionist retry counter
    let statusOut = "";
    const cliStatus = await runQuestCommand({
      guildRoot: env2.guildRoot,
      positionals: ["quest", "status", cliStart.result.questId],
      values: {},
      stdout: { write: (s) => { statusOut += s; } },
      stderr: { write: () => {} },
      github: gh2.api,
    });
    assert.equal(cliStatus.exitCode, 0);
    assert.ok(statusOut.includes("illusionist=0"));
    assert.ok(statusOut.includes("Design Path:"));

    // CLI revise (design-only) prints Design:
    fs.writeFileSync(
      path.join(cliStart.result.questDir, "design.md"),
      VALID_DESIGN_RESOLVED + "\n<!-- tweak -->\n",
      "utf8"
    );
    setMockScenario([{ resultText: VALID_DESIGN_RESOLVED + "\n<!-- revised -->\n" }]);
    let reviseOut = "";
    const cliRevise = await runQuestCommand({
      guildRoot: env2.guildRoot,
      positionals: ["quest", "revise", cliStart.result.questId],
      values: {},
      stdout: { write: (s) => { reviseOut += s; } },
      stderr: { write: () => {} },
      github: gh2.api,
    });
    assert.equal(cliRevise.exitCode, 0);
    assert.ok(reviseOut.includes("Design:"));

    // CLI resume from DESIGNING prints Spec: and Design:
    const pausedDesigning = readState(cliStart.result.questDir);
    pausedDesigning.state = "PAUSED_QUOTA";
    pausedDesigning.interruptedState = "DESIGNING";
    delete pausedDesigning.substeps[String(pausedDesigning.specRevision)].illusionist;
    writeState(cliStart.result.questDir, pausedDesigning);
    setMockScenario([{ resultText: VALID_DESIGN_RESOLVED }]);
    let resumeOut = "";
    const cliResume = await runQuestCommand({
      guildRoot: env2.guildRoot,
      positionals: ["quest", "resume", cliStart.result.questId],
      values: {},
      stdout: { write: (s) => { resumeOut += s; } },
      stderr: { write: () => {} },
      github: gh2.api,
    });
    assert.equal(cliResume.exitCode, 0);
    assert.ok(resumeOut.includes("Spec:"));
    assert.ok(resumeOut.includes("Design:"));
  });
});

describe("Gold / token usage accounting, 1-to-1 reconciliation, CLI status, comments & Bard lock", () => {
  const VALID_DESIGN_MD = [
    "# Visual & UX Design Spec — Issue #42",
    "",
    "## Design Goals & User Flows",
    "Render the updated value cleanly with zero visual regressions across desktop and mobile.",
    "",
    "## Open UX Decisions",
    "None.",
    "",
  ].join("\n");

  it("accumulates Gold across all personas + retries + Bard, reconciles Live vs Replay 1-to-1, formats comments/PR/status, and enforces Bard process lock", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      repoSlug: "gold-e2e-repo",
      manifestOverrides: {
        defaultLenses: ["zoom-out", "design"],
        illusionistEnabled: true,
        paladinEnabled: true,
      },
    });
    const gh = makeFakeGithub({
      issue: {
        number: 42,
        title: "Track Gold end-to-end",
        body: "Track token counting as gold across every persona.",
        labels: ["boss"],
        state: "OPEN",
        url: "https://github.com/example/gold-e2e-repo/issues/42",
      },
    });
    const sleepFn = async () => {};

    // 1. startQuest: Sage draft (with 1 invalid Markdown retry burning 300 tokens!) + 2 Goldfish lenses + Sage synthesize + Illusionist
    setMockScenario([
      // Sage draft attempt 1: invalid markdown -> invocation_failed (300 tokens)
      {
        resultText: "too short",
        usage: { inputTokens: 200, outputTokens: 100, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 300, estimated: false },
      },
      // Sage draft attempt 2: valid (1,500 tokens)
      {
        resultText: "# Draft Spec\n\nDetailed initial specification draft with sufficient length for validation.",
        usage: { inputTokens: 800, outputTokens: 300, thinkingTokens: 100, cacheReadTokens: 300, totalTokens: 1500, estimated: false },
      },
      // Goldfish zoom-out (900 tokens)
      {
        resultText: "# Goldfish Zoom-Out\n\n- [NIT] Scope looks clear and cohesive for this quest.",
        usage: { inputTokens: 500, outputTokens: 200, thinkingTokens: 50, cacheReadTokens: 150, totalTokens: 900, estimated: false },
      },
      // Goldfish design (1,100 tokens)
      {
        resultText: "# Goldfish Design\n\n- [MAJOR] Ensure strict reconciliation between Live and Replay.",
        usage: { inputTokens: 600, outputTokens: 250, thinkingTokens: 50, cacheReadTokens: 200, totalTokens: 1100, estimated: false },
      },
      // Sage synthesize (1,200 tokens)
      {
        resultText: VALID_SPEC_RESOLVED,
        usage: { inputTokens: 600, outputTokens: 250, thinkingTokens: 100, cacheReadTokens: 250, totalTokens: 1200, estimated: false },
      },
      // Illusionist design (1,400 tokens)
      {
        resultText: VALID_DESIGN_MD,
        usage: { inputTokens: 700, outputTokens: 350, thinkingTokens: 150, cacheReadTokens: 200, totalTokens: 1400, estimated: false },
      },
    ]);

    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      withIllusionist: true,
      withPaladin: true,
      github: gh.api,
      sleepFn,
    });
    assert.equal(startRes.ok, true, startRes.reason);
    assert.equal(startRes.state.state, "AWAITING_SPEC_APPROVAL");

    // 2. approveSpec: Artificer single-mode (4,000 tokens) + Paladin approve (1,000 tokens)
    setMockScenario([
      {
        resultText: "Updated app.mjs and test/app.test.mjs.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
        usage: { inputTokens: 2000, outputTokens: 800, thinkingTokens: 400, cacheReadTokens: 800, totalTokens: 4000, estimated: false },
      },
      {
        structuredOutput: {
          verdict: "APPROVE",
          summary: "Implementation and tests look solid.",
          findings: [],
        },
        usage: { inputTokens: 500, outputTokens: 200, thinkingTokens: 100, cacheReadTokens: 200, totalTokens: 1000, estimated: false },
      },
    ]);

    const appRes = await approveSpec({
      guildRoot,
      questId: startRes.questId,
      withPaladin: true,
      github: gh.api,
      sleepFn,
    });
    assert.equal(appRes.ok, true, appRes.reason);
    assert.equal(appRes.state.state, "AWAITING_PR_APPROVAL");

    // Verify PR body includes ## Gold & Token Usage table and bottleneck callout
    assert.equal(gh.state.createdPrs.length, 1);
    const prBody = gh.state.createdPrs[0].bodyText;
    assert.ok(prBody.includes("## Gold & Token Usage"));
    assert.ok(prBody.includes("| Persona | Calls | Input | Output | Thinking | Cache Read | Gold | Share |"));
    assert.ok(prBody.includes("| Artificer | 1 | 2,000 | 800 | 400 | 800 | 4,000 gold |"));
    assert.ok(prBody.includes("| **Total** | **8** | **5,900** | **2,450** | **950** | **2,100** | **11,400 gold** | **100.0%** |"));
    assert.ok(prBody.includes("- **Top Bottleneck Task:** `artificer-1` (Artificer — 4,000 gold,"));

    // Verify posted persona comments include Gold breakdowns
    const gfComment = gh.state.issueComments.find((c) => c.bodyText.includes(":goldfish-rev1 -->"));
    assert.ok(gfComment);
    assert.ok(gfComment.bodyText.includes("| Lens | BLOCKER | MAJOR | NIT | Gold |"));
    assert.ok(gfComment.bodyText.includes("900 gold"));
    assert.ok(gfComment.bodyText.includes("1,100 gold"));
    assert.ok(gfComment.bodyText.includes("Gold: 2,000 gold"));

    const sageComment = gh.state.issueComments.find((c) => c.bodyText.includes(":sage-rev1 -->"));
    assert.ok(sageComment);
    assert.ok(sageComment.bodyText.includes("- **Gold by Task:**"));
    assert.ok(sageComment.bodyText.includes("Gold: 3,000 gold"));

    const illusComment = gh.state.issueComments.find((c) => c.bodyText.includes(":illusionist-rev1 -->"));
    assert.ok(illusComment);
    assert.ok(illusComment.bodyText.includes("Gold: 1,400 gold"));

    const artComment = gh.state.issueComments.find((c) => c.bodyText.includes(":artificer-attempt-1 -->"));
    assert.ok(artComment);
    assert.ok(artComment.bodyText.includes("Gold: 4,000 gold"));

    const palComment = gh.state.issueComments.find((c) => c.bodyText.includes(":paladin-attempt-1 -->"));
    assert.ok(palComment);
    assert.ok(palComment.bodyText.includes("Gold: 1,000 gold"));

    // 3. Sync PR MERGED -> COMPLETED
    gh.state.prState = "MERGED";
    const syncRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.state.state, "COMPLETED");

    // 4. Bard process lock contention check: active lock blocks bard cleanly with exitCode 1
    const externalLock = await acquireProcessLock(
      guildRoot,
      repoSlug,
      canonicalizePath(repoDir),
      "external-holder-quest"
    );
    try {
      let lockErrOut = "";
      const blockedBard = await runBardCommand({
        guildRoot,
        positionals: ["bard", startRes.questId],
        values: { lang: "en", "no-anim": true },
        stdout: { write: () => {} },
        stderr: { write: (s) => { lockErrOut += s; } },
        sleepFn,
      });
      assert.equal(blockedBard.exitCode, 1);
      assert.ok(lockErrOut.includes("process lock"), `Expected lock error in stderr, got: ${lockErrOut}`);
    } finally {
      externalLock.release();
    }

    // 5. Run Bard after lock release (1,600 tokens)
    setMockScenario([
      {
        resultText: "# Gold Tracking Chronicle\n\nDetailed chronicle explaining lossless 1-to-1 Gold tracking.",
        usage: { inputTokens: 900, outputTokens: 400, thinkingTokens: 100, cacheReadTokens: 200, totalTokens: 1600, estimated: false },
      },
    ]);
    let bardOut = "";
    const bardRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", startRes.questId],
      values: { lang: "en", "no-anim": true },
      stdout: { write: (s) => { bardOut += s; } },
      stderr: { write: () => {} },
      sleepFn,
    });
    assert.equal(bardRes.exitCode, 0);
    assert.equal(/\x1b/.test(bardOut), false);
    assert.ok(bardOut.includes("Bard gold: 1,600 gold (quest total: 13,000 gold)"));

    // 6. Strict 1-to-1 Live vs Replay reconciliation across all 6 personas (9 invocations = 13,000 tokens)
    const finalState = readState(startRes.questDir);
    const events = readEvents(startRes.questDir);
    assert.equal(finalState.tokenUsage.totals.totalTokens, 13000);
    assert.equal(finalState.tokenUsage.totals.calls, 9);
    assert.equal(finalState.tokenUsage.totals.estimatedCalls, 0);

    const eventsWithUsage = events.filter((e) => e.usage && e.usage.totalTokens > 0);
    assert.equal(eventsWithUsage.length, 9);
    const sumEventTokens = eventsWithUsage.reduce((acc, e) => acc + e.usage.totalTokens, 0);
    assert.equal(sumEventTokens, finalState.tokenUsage.totals.totalTokens);
    assert.ok(events.some((e) => e.eventType === "invocation_failed" && e.step === "sage-draft" && e.usage?.totalTokens === 300));
    assert.ok(events.some((e) => e.eventType === "bard_completed" && e.step === "bard-en" && e.usage?.totalTokens === 1600));

    const liveVm = buildQuestViewModel({ state: finalState, events });
    const replayVm = projectReplayViewModel({
      baseViewModel: liveVm,
      events,
      upToIndex: events.length - 1,
    });
    assert.equal(liveVm.gold.total, 13000);
    assert.equal(replayVm.gold.total, liveVm.gold.total);
    assert.equal(replayVm.gold.calls, liveVm.gold.calls);
    assert.deepEqual(
      replayVm.gold.personas.map((p) => ({
        id: p.id,
        totalTokens: p.totalTokens,
        tasks: p.tasks.map((t) => ({ task: t.task, totalTokens: t.totalTokens })),
      })),
      liveVm.gold.personas.map((p) => ({
        id: p.id,
        totalTokens: p.totalTokens,
        tasks: p.tasks.map((t) => ({ task: t.task, totalTokens: t.totalTokens })),
      }))
    );

    // 7. Verify `guild quest status <id>` and `guild quest status` list view (plus legacy quest)
    let detailOut = "";
    const detailRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "status", startRes.questId],
      values: {},
      stdout: { write: (s) => { detailOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(detailRes.exitCode, 0);
    assert.ok(detailOut.includes("Gold (Tokens): 13,000 gold (in=6,800, out=2,850, think=1,050, cache=2,300, calls=9)"));
    assert.ok(detailOut.includes("Bottleneck: Artificer (30.8%) -> artificer-1 (4,000 gold)"));
    assert.ok(detailOut.includes("- Artificer: 4,000 gold (30.8%, 1 call) [artificer-1: 4,000]"));
    assert.ok(detailOut.includes("- Sage: 3,000 gold (23.1%, 3 calls) [sage-draft: 1,800 | sage-synthesize: 1,200]"));
    assert.ok(detailOut.includes("- Bard: 1,600 gold (12.3%, 1 call) [bard-en: 1,600]"));

    // Create a legacy quest on disk without state.tokenUsage
    const legacyDir = path.join(guildRoot, "quests", repoSlug, "issue-99", "legacy-quest-99");
    fs.mkdirSync(legacyDir, { recursive: true });
    writeState(legacyDir, {
      schemaVersion: 1,
      questId: "legacy-quest-99",
      repoSlug,
      state: "COMPLETED",
      adapter: "mock",
      branchName: "feature/issue-99-legacy",
      baseBranch: "main",
      specRevision: 1,
      retryCounts: {},
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
    });

    let listOut = "";
    const listRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "status"],
      values: {},
      stdout: { write: (s) => { listOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(listRes.exitCode, 0);
    assert.ok(listOut.includes(`${startRes.questId} | ${repoSlug} | COMPLETED |`) && listOut.includes("| 13.0k g"));
    const legacyLine = listOut.split("\n").find((l) => l.includes("legacy-quest-99"));
    assert.ok(legacyLine);
    assert.equal(legacyLine.split(" | ").length, 4, "Legacy quest without Gold should omit trailing Gold column");

    let legacyDetailOut = "";
    const legacyDetailRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "status", "legacy-quest-99"],
      values: {},
      stdout: { write: (s) => { legacyDetailOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(legacyDetailRes.exitCode, 0);
    assert.ok(legacyDetailOut.includes("Gold (Tokens): 0 gold (not recorded)"));
  });

  it("reconciles PAUSED_QUOTA -> resumeQuest with zero-diff and partial-usage failures 1-to-1", async () => {
    const { guildRoot, repoSlug } = setupTestEnv({ repoSlug: "gold-pause-resume" });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    setMockScenario([
      {
        resultText: "# Draft\n\nValid draft specification with enough characters to pass validation.",
        usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400, estimated: false },
      },
      {
        resultText: VALID_GOLDFISH,
        usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300, estimated: false },
      },
      {
        resultText: VALID_SPEC_RESOLVED,
        usage: { inputTokens: 350, outputTokens: 150, totalTokens: 500, estimated: false },
      },
    ]);
    const startRes = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: gh.api, sleepFn });
    assert.equal(startRes.ok, true);

    // Attempt 1: zero-diff burning 600 tokens -> retry burns 450 tokens and hits quota_exhausted -> PAUSED_QUOTA
    setMockScenario([
      {
        status: "ok",
        resultText: "No files changed.",
        usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600, estimated: false },
      },
      {
        status: "quota_exhausted",
        resultText: "",
        error: "Quota reached mid-attempt",
        usage: { inputTokens: 350, outputTokens: 100, totalTokens: 450, estimated: false },
      },
    ]);
    const paused = await approveSpec({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(paused.ok, false);
    assert.equal(paused.state.state, "PAUSED_QUOTA");

    // Resume completes Artificer (900 tokens) and passes Gauntlet
    setMockScenario([
      {
        resultText: "Applied changes after resume.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "test/app.test.mjs": 'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
        },
        usage: { inputTokens: 600, outputTokens: 300, totalTokens: 900, estimated: false },
      },
    ]);
    const resumed = await resumeQuest({ guildRoot, questId: startRes.questId, github: gh.api, sleepFn });
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");

    const finalState = readState(startRes.questDir);
    const events = readEvents(startRes.questDir);
    const expectedTotal = 400 + 300 + 500 + 600 + 450 + 900;
    assert.equal(finalState.tokenUsage.totals.totalTokens, expectedTotal);

    const eventTotal = events.reduce((acc, ev) => acc + (ev.usage?.totalTokens ?? 0), 0);
    assert.equal(eventTotal, expectedTotal);

    const liveVm = buildQuestViewModel({ state: finalState, events });
    const replayVm = projectReplayViewModel({
      baseViewModel: liveVm,
      events,
      upToIndex: events.length - 1,
    });
    assert.equal(replayVm.gold.total, expectedTotal);
    assert.equal(liveVm.gold.total, expectedTotal);
  });

  it("createRateLimitedRunner skips aborts and zero-token 429s while recording non-zero rate-limit/quota/timeout burns", async () => {
    const { guildRoot, manifest } = setupTestEnv({ repoSlug: "runner-usage-edge" });
    const recorded = [];
    const rateLimitEvents = [];
    const progressEvents = [];

    const makeRunner = (sleepFn = async () => {}) =>
      createRateLimitedRunner({
        guildRoot,
        questDir: makeTempDir("standalone-quest-dir-"),
        state: { adapter: "mock", state: "ANALYZING", model: "base-m", effort: "low" },
        manifest,
        localConfig: { defaultAdapter: "mock", adapters: { mock: {} }, secretEnvVars: [] },
        sleepFn,
        onProgress: (ev) => progressEvents.push(ev),
        onUsageRecorded: async (entry) => {
          recorded.push(entry);
        },
        onRateLimitUsageEvent: async (entry) => {
          rateLimitEvents.push(entry);
        },
      });

    // 1. Pre-invocation abort never calls usage callbacks
    const preAc = new AbortController();
    preAc.abort();
    const runner = makeRunner();
    const preAbortRes = await runner({ role: "sage", step: "sage-draft", signal: preAc.signal });
    assert.equal(preAbortRes.status, "aborted");
    assert.equal(recorded.length, 0);
    assert.equal(rateLimitEvents.length, 0);

    // 2. Zero-token intermediate 429 skipped; non-zero intermediate 429 recorded once + emits rateLimitEvent; final ok recorded
    setMockScenario([
      { status: "rate_limited", resultText: "" },
      {
        status: "rate_limited",
        resultText: "",
        usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, estimated: false },
      },
      {
        status: "ok",
        resultText: "# Success\n\nRecovered cleanly.",
        usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400, estimated: false },
      },
    ]);
    const okRes = await runner({ role: "sage", step: "sage-draft", revision: 1 });
    assert.equal(okRes.status, "ok");
    assert.equal(okRes.usage.totalTokens, 400);
    assert.equal(okRes.resolvedModel, "base-m");
    assert.equal(okRes.resolvedEffort, "low");
    assert.equal(recorded.length, 2);
    assert.equal(recorded[0].status, "rate_limited");
    assert.equal(recorded[0].usage.totalTokens, 150);
    assert.equal(recorded[1].status, "ok");
    assert.equal(recorded[1].usage.totalTokens, 400);
    assert.equal(rateLimitEvents.length, 1);
    assert.equal(rateLimitEvents[0].usage.totalTokens, 150);

    const rlWaits = progressEvents.filter((e) => e.type === "rate_limit_wait");
    assert.equal(rlWaits.length, 2);
    assert.equal(rlWaits[0].usage, undefined);
    assert.equal(rlWaits[1].usage?.totalTokens, 150);
    const retries = progressEvents.filter((e) => e.type === "step_retry");
    assert.equal(retries.every((e) => e.usage === undefined), true);

    // 3. Exhausted 429 with non-zero usage records quota_exhausted once (no extra rateLimitEvent)
    recorded.length = 0;
    rateLimitEvents.length = 0;
    setMockScenario([
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      {
        status: "rate_limited",
        resultText: "",
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, estimated: false },
      },
    ]);
    const exhausted = await runner({ role: "artificer", step: "artificer-1", attempt: 1 });
    assert.equal(exhausted.status, "quota_exhausted");
    assert.equal(exhausted.rateLimitExhausted, true);
    assert.equal(exhausted.usage?.totalTokens, 100);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].status, "quota_exhausted");
    assert.equal(rateLimitEvents.length, 0);

    // 4. Exhausted 429 with zero tokens records nothing and returns usage: undefined
    recorded.length = 0;
    setMockScenario([
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
      { status: "rate_limited", resultText: "" },
    ]);
    const exhaustedZero = await runner({ role: "artificer", step: "artificer-2", attempt: 2 });
    assert.equal(exhaustedZero.status, "quota_exhausted");
    assert.equal(exhaustedZero.usage, undefined);
    assert.equal(recorded.length, 0);

    // 5. Post-cooldown-sleep abort never records the cancelled retry
    recorded.length = 0;
    const sleepAc = new AbortController();
    const abortingRunner = makeRunner(async () => {
      sleepAc.abort();
    });
    setMockScenario([{ status: "rate_limited", resultText: "" }]);
    const postSleepAbort = await abortingRunner({
      role: "sage",
      step: "sage-draft",
      signal: sleepAc.signal,
    });
    assert.equal(postSleepAbort.status, "aborted");
    assert.equal(recorded.length, 0);

    // 6. Adapter-returned aborted skips zero-token abort, records non-zero abort, and records timeout with partial usage
    recorded.length = 0;
    setMockScenario([
      { status: "aborted" },
      { status: "aborted", usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75, estimated: false } },
      { status: "timeout", usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250, estimated: false } },
    ]);
    const abZero = await runner({ role: "paladin", step: "paladin-1" });
    assert.equal(abZero.status, "aborted");
    assert.equal(recorded.length, 0);

    const abNonZero = await runner({ role: "paladin", step: "paladin-1" });
    assert.equal(abNonZero.status, "aborted");
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].usage.totalTokens, 75);

    const timedOut = await runner({ role: "paladin", step: "paladin-1" });
    assert.equal(timedOut.status, "timeout");
    assert.equal(timedOut.usage.totalTokens, 250);
    assert.equal(recorded.length, 2);
    assert.equal(recorded[1].status, "timeout");
  });

  it("posts structured broken-test diagnostics (without stack-trace clutter) on Gauntlet failure and passes after Artificer Attempt 2 fix", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      repoSlug: "gauntlet-comments-repo",
      manifestOverrides: {
        gauntlet: {
          commands: [
            {
              name: "test",
              cmd: [process.execPath, "--test", "test/feature.test.mjs"],
              required: true,
            },
          ],
        },
      },
    });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Seed quest directly at AWAITING_SPEC_APPROVAL so we exercise IMPLEMENTING -> GAUNTLET -> retry -> PASS
    // without repeating redundant Sage/Goldfish startup subprocesses in this integration suite.
    const issueSnapshot = { ...gh.state.issue };
    const questId = `${repoSlug}-issue-42-20261214-120000-0001`;
    const initialState = createInitialState({
      questId,
      repoSlug,
      adapter: "mock",
      lenses: ["combined"],
      baseBranch: "main",
      branchName: "feature/issue-42-implement-phase-four-feature",
      issueSnapshot,
    });
    initialState.state = "AWAITING_SPEC_APPROVAL";
    initialState.substeps = {
      1: {
        mode: "initial",
        draft: true,
        lenses: { combined: { completed: true } },
        synthesize: true,
      },
    };
    const { questDir } = initQuestStore(guildRoot, initialState);
    writeArtifact(questDir, "spec.md", VALID_SPEC_RESOLVED);
    writeArtifact(questDir, "spec.baseline.md", VALID_SPEC_RESOLVED);
    writeArtifact(
      questDir,
      "artifacts/context-pack.md",
      `# Context Pack\n\n## 1. Issue Snapshot\n- Issue #42: ${issueSnapshot.title}\n`
    );

    // Attempt 1 introduces a failing node --test assertion; Attempt 2 fixes it
    setMockScenario([
      {
        resultText: "Attempt 1 updated app.mjs and added test/feature.test.mjs.",
        mutateFiles: {
          "app.mjs": "export function value() { return 1; }\nexport function featureValue() { return 2; }\n",
          "test/feature.test.mjs": [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { featureValue } from "../app.mjs";',
            "",
            'test("featureValue returns updated result", () => {',
            "  assert.strictEqual(featureValue(), 99);",
            "});",
            "",
          ].join("\n"),
        },
      },
      {
        resultText: "Attempt 2 fixed assertion in test/feature.test.mjs.",
        mutateFiles: {
          "test/feature.test.mjs": [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { featureValue } from "../app.mjs";',
            "",
            'test("featureValue returns updated result", () => {',
            "  assert.strictEqual(featureValue(), 2);",
            "});",
            "",
          ].join("\n"),
        },
      },
    ]);

    const res = await approveSpec({
      guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(res.state.retryCounts.artificerAttempts, 2);
    assert.equal(res.state.retryCounts.gauntlet, 1);

    const gauntletFailComment = gh.state.issueComments.find((c) =>
      c.bodyText.includes(`<!-- guild-comment: ${questId}:gauntlet-attempt-1 -->`)
    );
    assert.ok(gauntletFailComment, "Expected gauntlet-attempt-1 failure comment to be posted");
    assert.ok(gauntletFailComment.bodyText.includes("**Broken Tests (1):**"));
    assert.ok(gauntletFailComment.bodyText.includes("`test/feature.test.mjs:5`"));
    assert.ok(gauntletFailComment.bodyText.includes("**featureValue returns updated result**"));
    assert.ok(gauntletFailComment.bodyText.includes("Expected values to be strictly equal: 2 !== 99"));
    assert.equal(gauntletFailComment.bodyText.includes("node:internal/test_runner"), false);
    assert.equal(gauntletFailComment.bodyText.includes("**Failure Excerpt:**"), false);
    assert.equal(gauntletFailComment.bodyText.includes(repoDir), false);

    const gauntletPassComment = gh.state.issueComments.find((c) =>
      c.bodyText.includes(`<!-- guild-comment: ${questId}:gauntlet-attempt-2 -->`)
    );
    assert.ok(gauntletPassComment, "Expected gauntlet-attempt-2 pass comment to be posted");
    assert.ok(gauntletPassComment.bodyText.includes("Trial Passed (Attempt #2)"));
    assert.equal(gauntletPassComment.bodyText.includes("Broken Tests"), false);

    const report1 = JSON.parse(
      fs.readFileSync(path.join(questDir, "artifacts", "gauntlet-report-1.json"), "utf8")
    );
    assert.equal(report1.failureSummary.failures.length, 1);
    assert.equal(report1.failureSummary.failures[0].file, "test/feature.test.mjs");
    assert.equal(report1.failureSummary.failures[0].line, 5);

    const report2 = JSON.parse(
      fs.readFileSync(path.join(questDir, "artifacts", "gauntlet-report-2.json"), "utf8")
    );
    assert.equal(Object.hasOwn(report2, "failureSummary"), false);
  });

  it("halts in BLOCKED_DM on Gauntlet timeout without burning Artificer retries, reconciles Live vs Replay, and re-runs Gauntlet directly on resumeQuest", async () => {
    const rootFlagDir = makeTempDir("guild-timeout-flag-");
    const timeoutFlagPath = path.join(rootFlagDir, "hang.flag");
    fs.writeFileSync(timeoutFlagPath, "1", "utf8");

    const { guildRoot, repoSlug } = setupTestEnv({
      repoSlug: "gauntlet-timeout-repo",
      manifestOverrides: {
        retryLimits: {
          spec: 3,
          gauntlet: 1,
          paladin: 2,
          maxArtificerAttempts: 1,
        },
        timeoutsSec: {
          sage: 30,
          goldfish: 30,
          artificer: 30,
          paladin: 30,
          gauntlet: 1,
          bard: 30,
        },
        gauntlet: {
          commands: [
            {
              name: "slow-suite",
              cmd: makeTestCmd(
                `const fs = require("node:fs"); if (fs.existsSync(${JSON.stringify(timeoutFlagPath)})) { setTimeout(() => {}, 10000); } else { process.exit(0); }`
              ),
              required: true,
            },
          ],
        },
      },
    });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    const issueSnapshot = { ...gh.state.issue };
    const questId = `${repoSlug}-issue-42-20261215-100000-0001`;
    const initialState = createInitialState({
      questId,
      repoSlug,
      adapter: "mock",
      lenses: ["combined"],
      baseBranch: "main",
      branchName: "feature/issue-42-timeout-test",
      issueSnapshot,
    });
    initialState.state = "AWAITING_SPEC_APPROVAL";
    initialState.substeps = {
      1: {
        mode: "initial",
        draft: true,
        lenses: { combined: { completed: true } },
        synthesize: true,
      },
    };
    const { questDir } = initQuestStore(guildRoot, initialState);
    writeArtifact(questDir, "spec.md", VALID_SPEC_RESOLVED);
    writeArtifact(questDir, "spec.baseline.md", VALID_SPEC_RESOLVED);
    writeArtifact(
      questDir,
      "artifacts/context-pack.md",
      `# Context Pack\n\n## 1. Issue Snapshot\n- Issue #42: ${issueSnapshot.title}\n`
    );

    let artificerCalls = 0;
    setMockScenario([
      () => {
        artificerCalls += 1;
        return {
          resultText: "Attempt 1 updated app.mjs.",
          mutateFiles: {
            "app.mjs": "export function value() { return 2; }\n",
          },
        };
      },
    ]);

    // 1. approveSpec -> Artificer runs once -> Gauntlet times out -> BLOCKED_DM (zero gauntlet retry burned)
    const blocked = await approveSpec({
      guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.pauseOrBlock, "BLOCKED_DM");
    assert.equal(blocked.state.state, "BLOCKED_DM");
    assert.equal(blocked.state.interruptedState, "GAUNTLET");
    assert.equal(artificerCalls, 1);
    assert.equal(blocked.state.retryCounts.artificerAttempts, 1);
    assert.equal(blocked.state.retryCounts.gauntlet, 0);
    assert.ok(blocked.state.escalation.reason.includes("slow-suite"));
    assert.ok(blocked.state.escalation.reason.includes("timeoutsSec.gauntlet=1s"));

    const timeoutComment = gh.state.issueComments.find((c) =>
      c.bodyText.includes(`<!-- guild-comment: ${questId}:gauntlet-attempt-1-timeout -->`)
    );
    assert.ok(timeoutComment, "Expected gauntlet-attempt-1-timeout comment");
    assert.ok(timeoutComment.bodyText.includes("Trial Timed Out (Attempt #1)"));
    assert.ok(timeoutComment.bodyText.includes("(exit timeout"));

    // Live vs Replay reconciliation on timeout block
    const blockedState = readState(questDir);
    const blockedEvents = readEvents(questDir);
    const liveVm = buildQuestViewModel({ state: blockedState, events: blockedEvents });
    const replayVm = projectReplayViewModel({
      baseViewModel: liveVm,
      events: blockedEvents,
      upToIndex: blockedEvents.length - 1,
    });
    assert.equal(liveVm.state, "BLOCKED_DM");
    assert.equal(liveVm.interruptedState, "GAUNTLET");
    assert.equal(liveVm.retries.gauntlet.used, 0);
    assert.equal(replayVm.state, "BLOCKED_DM");
    assert.equal(replayVm.interruptedState, "GAUNTLET");
    assert.equal(replayVm.retries.gauntlet.used, 0);

    // 2. resumeQuest WITHOUT --grant-retries (while still timing out) must NOT auto-grant retries or invoke Artificer
    const resumedStillHanging = await resumeQuest({
      guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumedStillHanging.ok, false);
    assert.equal(resumedStillHanging.state.state, "BLOCKED_DM");
    assert.equal(resumedStillHanging.state.interruptedState, "GAUNTLET");
    assert.equal(artificerCalls, 1, "resumeQuest from timeout block must not invoke Artificer");
    assert.equal(resumedStillHanging.state.grantedRetries.gauntlet ?? 0, 0);
    assert.equal(resumedStillHanging.state.grantedRetries.artificerAttempts ?? 0, 0);

    // 3. Remove hang flag and resumeQuest WITH --grant-retries 1 -> still re-runs GAUNTLET directly, posts PASS comment, publishes PR
    fs.rmSync(timeoutFlagPath, { force: true });
    const resumedPass = await resumeQuest({
      guildRoot,
      questId,
      grantRetries: 1,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumedPass.ok, true, resumedPass.reason);
    assert.equal(resumedPass.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(artificerCalls, 1, "resumeQuest with --grant-retries from timeout block must still re-run GAUNTLET directly");
    assert.equal(gh.state.createdPrs.length, 1);

    const passComment = gh.state.issueComments.find((c) =>
      c.bodyText.includes(`<!-- guild-comment: ${questId}:gauntlet-attempt-1 -->`)
    );
    assert.ok(passComment, "Expected gauntlet-attempt-1 PASS comment after resume");
    assert.ok(passComment.bodyText.includes("Trial Passed (Attempt #1)"));
  });

  it("routes post-Gauntlet retries through surgical artificer-fix.md prompt, artificerFix profile, and refreshed redacted logs/*-ref.md", async () => {
    const secretInSpec = "ghp_secretspectoken1234567890abcd";
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      repoSlug: "surgical-fix-repo",
      localConfigOverrides: {
        model: "base-model",
        effort: "medium",
        roleOverrides: {
          artificer: { model: "artificer-main", effort: "high" },
          artificerFix: { model: "fix-fast", effort: "low" },
        },
      },
      manifestOverrides: {
        gauntlet: {
          commands: [
            {
              name: "test",
              cmd: [process.execPath, "--test", "test/feature.test.mjs"],
              required: true,
            },
          ],
        },
      },
    });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Commit a unique marker into README.md (included in manifest.contextFiles) so ensureFreshContextPack embeds it
    fs.writeFileSync(
      path.join(repoDir, "README.md"),
      "# Sample Repo\n\nUNIQUE_CONTEXT_PACK_BODY_MARKER\n",
      "utf8"
    );
    rawGit(repoDir, ["add", "README.md"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "docs: add context marker"]);
    rawGit(repoDir, ["push", "origin", "main"]);

    const issueSnapshot = { ...gh.state.issue };
    const questId = `${repoSlug}-issue-42-20261215-110000-0001`;
    const initialState = createInitialState({
      questId,
      repoSlug,
      adapter: "mock",
      lenses: ["combined"],
      baseBranch: "main",
      branchName: "feature/issue-42-surgical-fix",
      issueSnapshot,
    });
    initialState.state = "AWAITING_SPEC_APPROVAL";
    initialState.substeps = {
      1: {
        mode: "initial",
        draft: true,
        lenses: { combined: { completed: true } },
        synthesize: true,
      },
    };
    const { questDir } = initQuestStore(guildRoot, initialState);

    const richSpec = [
      "# Issue #42: Surgical Bugfix Spec",
      "",
      "## Architecture",
      `UNIQUE_FULL_SPEC_BODY_MARKER with token ${secretInSpec}.`,
      "",
      "## Test Plan",
      "Verify `test/feature.test.mjs` passes cleanly.",
    ].join("\n");
    writeArtifact(questDir, "spec.md", richSpec);
    writeArtifact(questDir, "spec.baseline.md", richSpec);
    writeArtifact(
      questDir,
      "artifacts/context-pack.md",
      `# Context Pack\n\nUNIQUE_CONTEXT_PACK_BODY_MARKER\n`
    );
    // Plant a stale design-ref.md with no design.md present to confirm cleanup on retry
    writeArtifact(questDir, "logs/design-ref.md", "# Stale Design Ref\n");

    const captured = [];
    setMockScenario([
      (req) => {
        captured.push({
          attempt: 1,
          model: req.model,
          effort: req.effort,
          modelProfile: req.modelProfile,
          promptText: fs.readFileSync(req.promptFile, "utf8"),
        });
        return {
          resultText: "Attempt 1 initial implementation.",
          mutateFiles: {
            "app.mjs": "export function value() { return 1; }\nexport function featureValue() { return 2; }\n",
            "test/feature.test.mjs": [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { featureValue } from "../app.mjs";',
              "",
              'test("featureValue returns updated result", () => {',
              "  assert.strictEqual(featureValue(), 99);",
              "});",
              "",
            ].join("\n"),
          },
        };
      },
      (req) => {
        captured.push({
          attempt: 2,
          model: req.model,
          effort: req.effort,
          modelProfile: req.modelProfile,
          promptText: fs.readFileSync(req.promptFile, "utf8"),
          specRefAtAttempt2: fs.readFileSync(path.join(questDir, "logs", "spec-ref.md"), "utf8"),
          contextRefExistsAtAttempt2: fs.existsSync(path.join(questDir, "logs", "context-pack-ref.md")),
          designRefExistsAtAttempt2: fs.existsSync(path.join(questDir, "logs", "design-ref.md")),
        });
        // Update spec.md before Attempt 3 to verify logs/spec-ref.md is overwritten/refreshed
        writeArtifact(questDir, "spec.md", `${richSpec}\n\n## Refreshed Marker\nREFRESHED_SPEC_V2\n`);
        return {
          resultText: "Attempt 2 still wrong.",
          mutateFiles: {
            "test/feature.test.mjs": [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { featureValue } from "../app.mjs";',
              "",
              'test("featureValue returns updated result", () => {',
              "  assert.strictEqual(featureValue(), 88);",
              "});",
              "",
            ].join("\n"),
          },
        };
      },
      (req) => {
        captured.push({
          attempt: 3,
          model: req.model,
          effort: req.effort,
          modelProfile: req.modelProfile,
          promptText: fs.readFileSync(req.promptFile, "utf8"),
          specRefAtAttempt3: fs.readFileSync(path.join(questDir, "logs", "spec-ref.md"), "utf8"),
        });
        return {
          resultText: "Attempt 3 fixed assertion.",
          mutateFiles: {
            "test/feature.test.mjs": [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { featureValue } from "../app.mjs";',
              "",
              'test("featureValue returns updated result", () => {',
              "  assert.strictEqual(featureValue(), 2);",
              "});",
              "",
            ].join("\n"),
          },
        };
      },
    ]);

    const res = await approveSpec({
      guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(captured.length, 3);

    // Attempt 1: default profile, artificer-main / high, full artificer.md prompt
    assert.equal(captured[0].model, "artificer-main");
    assert.equal(captured[0].effort, "high");
    assert.equal(captured[0].modelProfile, "default");
    assert.ok(captured[0].promptText.includes("UNIQUE_FULL_SPEC_BODY_MARKER"));
    assert.ok(captured[0].promptText.includes("UNIQUE_CONTEXT_PACK_BODY_MARKER"));

    // Attempt 2: surgical fix profile, fix-fast / low, lean artificer-fix.md prompt
    assert.equal(captured[1].model, "fix-fast");
    assert.equal(captured[1].effort, "low");
    assert.equal(captured[1].modelProfile, "fix");
    assert.ok(captured[1].promptText.includes("Surgical Bugfix Retry"));
    assert.ok(captured[1].promptText.includes("### Failing Tests Summary"));
    assert.ok(captured[1].promptText.includes("featureValue returns updated result"));
    assert.ok(captured[1].promptText.includes("- app.mjs"));
    assert.ok(captured[1].promptText.includes("- test/feature.test.mjs"));
    assert.ok(captured[1].promptText.includes("## Architecture"));
    assert.ok(captured[1].promptText.includes("spec-ref.md"));
    assert.ok(captured[1].promptText.includes("context-pack-ref.md"));
    assert.ok(
      captured[1].promptText.includes("None (Illusionist stage was not enabled for this quest).")
    );
    assert.equal(captured[1].promptText.includes("UNIQUE_FULL_SPEC_BODY_MARKER"), false);
    assert.equal(captured[1].promptText.includes("UNIQUE_CONTEXT_PACK_BODY_MARKER"), false);

    // Redacted logs/*-ref.md snapshots and stale design-ref.md cleanup
    assert.equal(captured[1].contextRefExistsAtAttempt2, true);
    assert.equal(captured[1].designRefExistsAtAttempt2, false);
    assert.equal(captured[1].specRefAtAttempt2.includes(secretInSpec), false);
    assert.ok(captured[1].specRefAtAttempt2.includes("[REDACTED]"));

    // Attempt 3 refreshed logs/spec-ref.md with updated spec content
    assert.ok(captured[2].specRefAtAttempt3.includes("REFRESHED_SPEC_V2"));
    assert.equal(captured[2].specRefAtAttempt3.includes(secretInSpec), false);
  });

  it("rejects unknown --adapter fail-fast in startQuest, resumeQuest, and runBardCommand without creating dirs, mutating state, or acquiring locks", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // 1. startQuest rejects unknown adapter before creating any quest directory
    await assert.rejects(
      () =>
        startQuest({
          guildRoot,
          repoArg: repoSlug,
          issueNumber: 42,
          adapter: "unknown-cli",
          github: gh.api,
          sleepFn,
        }),
      /Unknown adapter "unknown-cli"/
    );
    assert.equal(fs.existsSync(path.join(guildRoot, "quests", repoSlug, "issue-42")), false);

    // Seed a valid paused quest on "mock"
    setMockScenario([
      { status: "quota_exhausted", resultText: "", error: "mock quota hit" },
    ]);
    const started = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      github: gh.api,
      sleepFn,
    });
    assert.equal(started.state.state, "PAUSED_QUOTA");
    const stateBeforeBadResume = readState(started.questDir);

    // 2. resumeQuest rejects unknown adapter before acquiring lock or mutating state.json
    await assert.rejects(
      () =>
        resumeQuest({
          guildRoot,
          questId: started.questId,
          adapter: "bogus-cli",
          github: gh.api,
          sleepFn,
        }),
      /Unknown adapter "bogus-cli"/
    );
    const stateAfterBadResume = readState(started.questDir);
    assert.equal(stateAfterBadResume.adapter, stateBeforeBadResume.adapter);
    assert.equal(stateAfterBadResume.state, stateBeforeBadResume.state);

    // 3. runBardCommand rejects unknown adapter before acquiring process lock (even while lock is held)
    const completedState = readState(started.questDir);
    completedState.state = "COMPLETED";
    writeState(started.questDir, completedState);
    const heldLock = await acquireProcessLock(
      guildRoot,
      repoSlug,
      canonicalizePath(repoDir),
      "other-quest-holding-lock"
    );
    try {
      await assert.rejects(
        () =>
          runBardCommand({
            guildRoot,
            positionals: ["bard", started.questId],
            values: { adapter: "bogus-bard-cli", lang: "en" },
            stdout: { write: () => {} },
            stderr: { write: () => {} },
            sleepFn,
          }),
        /Unknown adapter "bogus-bard-cli"/
      );
    } finally {
      heldLock.release();
    }
  });

  it("supports mid-quest adapter switching to claude, codex, and gemini via fake CLI scripts with model isolation and accurate chronicle attribution", async () => {
    const tmpScripts = makeTempDir("guild-fake-clis-");
    const claudeArgsLog = path.join(tmpScripts, "claude-args.json");
    const codexArgsLog = path.join(tmpScripts, "codex-args.json");
    const geminiArgsLog = path.join(tmpScripts, "gemini-args.json");

    const fakeClaude = path.join(tmpScripts, "fake-claude.mjs");
    fs.writeFileSync(
      fakeClaude,
      [
        'import fs from "node:fs";',
        `const argsLog = ${JSON.stringify(claudeArgsLog)};`,
        "const prev = fs.existsSync(argsLog) ? JSON.parse(fs.readFileSync(argsLog, 'utf8')) : [];",
        "prev.push(process.argv.slice(2));",
        "fs.writeFileSync(argsLog, JSON.stringify(prev), 'utf8');",
        "let stdin = '';",
        "process.stdin.on('data', (d) => { stdin += d; });",
        "process.stdin.on('end', () => {",
        "  const isGoldfish = stdin.includes('Goldfish');",
        `  const body = isGoldfish ? ${JSON.stringify(VALID_GOLDFISH)} : ${JSON.stringify(VALID_SPEC_RESOLVED)};`,
        "  console.log(JSON.stringify({",
        "    type: 'result',",
        "    subtype: 'success',",
        "    is_error: false,",
        "    result: body,",
        "    total_cost_usd: 0.01,",
        "    usage: { input_tokens: 300, output_tokens: 120 }",
        "  }));",
        "});",
      ].join("\n"),
      "utf8"
    );

    const fakeCodex = path.join(tmpScripts, "fake-codex.mjs");
    fs.writeFileSync(
      fakeCodex,
      [
        'import fs from "node:fs";',
        `const argsLog = ${JSON.stringify(codexArgsLog)};`,
        "const prev = fs.existsSync(argsLog) ? JSON.parse(fs.readFileSync(argsLog, 'utf8')) : [];",
        "prev.push(process.argv.slice(2));",
        "fs.writeFileSync(argsLog, JSON.stringify(prev), 'utf8');",
        "let stdin = '';",
        "process.stdin.on('data', (d) => { stdin += d; });",
        "process.stdin.on('end', () => {",
        `  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: ${JSON.stringify(VALID_SPEC_RESOLVED)} } }));`,
        "  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 150, reasoning_output_tokens: 50 } }));",
        "});",
      ].join("\n"),
      "utf8"
    );

    const fakeGemini = path.join(tmpScripts, "fake-gemini.mjs");
    fs.writeFileSync(
      fakeGemini,
      [
        'import fs from "node:fs";',
        `const argsLog = ${JSON.stringify(geminiArgsLog)};`,
        "const prev = fs.existsSync(argsLog) ? JSON.parse(fs.readFileSync(argsLog, 'utf8')) : [];",
        "prev.push(process.argv.slice(2));",
        "fs.writeFileSync(argsLog, JSON.stringify(prev), 'utf8');",
        "let stdin = '';",
        "process.stdin.on('data', (d) => { stdin += d; });",
        "process.stdin.on('end', () => {",
        "  console.log(JSON.stringify({",
        "    response: '# Technical Chronicle from Gemini\\n\\nDetailed chronicle describing the full quest and adapter switch.',",
        "    stats: { models: { 'gemini-2.5-pro': { tokens: { prompt: 500, candidates: 140, thoughts: 20, cached: 100, total: 660 } } } }",
        "  }));",
        "});",
      ].join("\n"),
      "utf8"
    );

    const { guildRoot, repoSlug } = setupTestEnv({
      localConfigOverrides: {
        defaultAdapter: "mock",
        model: "mock-base-model",
        effort: "medium",
        roleOverrides: {
          sage: { model: "mock-sage-model", effort: "high" },
          goldfish: { model: "mock-goldfish-model", effort: "high" },
          bard: { model: "mock-bard-model", effort: "medium" },
        },
        adapters: {
          mock: {},
          claude: { binaryPath: fakeClaude },
          codex: { binaryPath: fakeCodex },
          gemini: { binaryPath: fakeGemini },
        },
      },
    });
    const gh = makeFakeGithub();
    const sleepFn = async () => {};

    // Start quest on mock with explicit vendor model & workerModel, then hit PAUSED_QUOTA on synthesize
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient length for validation." },
      { resultText: VALID_GOLDFISH },
      { status: "quota_exhausted", resultText: "", error: "mock vendor quota exhausted" },
    ]);
    const started = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      model: "mock-cli-model",
      parallel: true,
      maxWorkers: 2,
      workerModel: "mock-worker-model",
      workerEffort: "low",
      github: gh.api,
      sleepFn,
    });
    assert.equal(started.state.state, "PAUSED_QUOTA");
    assert.equal(started.state.adapter, "mock");
    assert.equal(started.state.cliModel, "mock-cli-model");
    assert.equal(started.state.artificerParallel.workerModel, "mock-worker-model");

    // 1. Switch mid-quest from PAUSED_QUOTA -> claude (without --model / --worker-model)
    const resumedClaude = await resumeQuest({
      guildRoot,
      questId: started.questId,
      adapter: "claude",
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumedClaude.ok, true, resumedClaude.reason);
    assert.equal(resumedClaude.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(resumedClaude.state.adapter, "claude");
    assert.equal(resumedClaude.state.cliModel, null);
    assert.equal(resumedClaude.state.model, null);
    assert.equal(resumedClaude.state.artificerParallel.workerModel, null);
    assert.equal(resumedClaude.state.artificerParallel.workerEffort, "low");

    const claudeInvocations = JSON.parse(fs.readFileSync(claudeArgsLog, "utf8"));
    assert.equal(claudeInvocations.length, 1);
    assert.equal(claudeInvocations[0].includes("--model"), false);
    assert.ok(claudeInvocations[0].includes("--effort"));
    assert.ok(claudeInvocations[0].includes("high"));

    const claudeUsageInv = resumedClaude.state.tokenUsage.invocations.find(
      (inv) => inv.adapter === "claude"
    );
    assert.ok(claudeUsageInv);
    assert.equal(claudeUsageInv.model, null);
    assert.equal(claudeUsageInv.usage.totalTokens, 420);

    // 2. Switch from PAUSED_QUOTA -> codex on a second paused quest
    setMockScenario([
      { resultText: "# Draft\n\nValid draft spec with sufficient length for validation." },
      { resultText: VALID_GOLDFISH },
      { status: "quota_exhausted", resultText: "", error: "mock vendor quota exhausted" },
    ]);
    const started2 = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 42,
      model: "mock-cli-model",
      github: gh.api,
      sleepFn,
    });
    assert.equal(started2.state.state, "PAUSED_QUOTA");

    const resumedCodex = await resumeQuest({
      guildRoot,
      questId: started2.questId,
      adapter: "codex",
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumedCodex.ok, true, resumedCodex.reason);
    assert.equal(resumedCodex.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(resumedCodex.state.adapter, "codex");
    assert.equal(resumedCodex.state.cliModel, null);
    assert.equal(resumedCodex.state.model, null);

    const codexInvocations = JSON.parse(fs.readFileSync(codexArgsLog, "utf8"));
    assert.equal(codexInvocations.length, 1);
    assert.equal(codexInvocations[0].includes("--model"), false);
    assert.ok(codexInvocations[0].includes('model_reasoning_effort="high"'));

    // 3. Run `guild bard --adapter gemini` on completed claude quest -> bypasses foreign models & records adapter: "gemini"
    const doneState = readState(started.questDir);
    doneState.state = "COMPLETED";
    doneState.adapter = "claude";
    doneState.model = "claude-opus-4-1";
    doneState.cliModel = "claude-opus-4-1";
    writeState(started.questDir, doneState);

    const bardRes = await runBardCommand({
      guildRoot,
      positionals: ["bard", started.questId],
      values: { adapter: "gemini", lang: "en" },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      sleepFn,
    });
    assert.equal(bardRes.exitCode, 0);

    const geminiInvocations = JSON.parse(fs.readFileSync(geminiArgsLog, "utf8"));
    assert.equal(geminiInvocations.length, 1);
    assert.equal(geminiInvocations[0].includes("--model"), false);

    const events = readEvents(started.questDir);
    const bardCompleted = events.find((ev) => ev.eventType === "bard_completed");
    assert.ok(bardCompleted);
    assert.equal(bardCompleted.adapter, "gemini");
  });
});
