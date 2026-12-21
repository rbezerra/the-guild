import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { runQuestCommand } from "../src/commands/quest.mjs";
import { getCurrentBranch, getHeadSha, switchBranch } from "../src/core/git.mjs";
import {
  acquireCheckoutLease,
  readCheckoutLease,
  readEvents,
  readState,
} from "../src/core/store.mjs";
import {
  abortQuest,
  approveSpec,
  resumeQuest,
  startQuest,
} from "../src/fsm/engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-pr-rework-test-") {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
  extraFiles = {},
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
  fs.mkdirSync(path.join(repoDir, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

  for (const [relPath, content] of Object.entries(extraFiles)) {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }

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
    defaultLenses: ["combined"],
    paladinEnabled: false,
    contextFiles: ["README.md"],
    protectedPaths: [".github/workflows/**", "Makefile"],
    testFilePatterns: ["test/**", "*.test.*"],
    retryLimits: {
      spec: 5,
      illusionist: 3,
      gauntlet: 3,
      paladin: 2,
      prRework: 2,
      maxArtificerAttempts: 5,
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
    title: "Implement Checkpoint 2 Feature",
    body: "Please update value() to return 2 and ensure tests pass.",
    labels: ["enhancement"],
    state: "OPEN",
    url: "https://github.com/example/sample-repo/issues/42",
  };

  const state = {
    issue: { ...defaultIssue, ...(overrides.issue ?? {}) },
    openPr: overrides.openPr ?? null,
    prState: overrides.prState ?? "OPEN",
    reviewDecision: overrides.reviewDecision ?? null,
    remoteHeadSha: overrides.remoteHeadSha ?? null,
    reviews: overrides.reviews ? [...overrides.reviews] : [],
    reviewComments: overrides.reviewComments ? [...overrides.reviewComments] : [],
    createdPrs: [],
    issueComments: [],
    prComments: [],
    prCommentError: overrides.prCommentError ?? null,
  };

  const api = {
    async checkAuth() {
      return { ok: true, details: "Logged in as test-user" };
    },
    async listOpenIssues() {
      return [state.issue];
    },
    async viewIssue(_repoPath, num) {
      return { ...state.issue, number: Number(num) };
    },
    async findOpenPullRequest() {
      return state.openPr;
    },
    async createPullRequest({ base, head, title, bodyFile }) {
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
    async viewPullRequestReview(_repoPath, prNumber) {
      return {
        number: Number(prNumber),
        url: state.openPr?.url ?? "https://github.com/example/sample-repo/pull/101",
        state: state.prState,
        reviewDecision: state.reviewDecision,
        remoteHeadSha: state.remoteHeadSha,
        reviews: state.reviews.map((r) => ({ ...r })),
        reviewComments: state.reviewComments.map((c) => ({ ...c })),
      };
    },
    async commentOnIssue({ repoPath, issueNumber, bodyFile }) {
      const bodyText = fs.readFileSync(bodyFile, "utf8");
      const entry = { repoPath, issueNumber: Number(issueNumber), bodyFile, bodyText };
      state.issueComments.push(entry);
      return {
        number: Number(issueNumber),
        url: `https://github.com/example/sample-repo/issues/${issueNumber}#issuecomment-${state.issueComments.length}`,
      };
    },
    async commentOnPullRequest({ repoPath, prNumber, bodyFile }) {
      if (state.prCommentError) {
        throw new Error(state.prCommentError);
      }
      const bodyText = fs.readFileSync(bodyFile, "utf8");
      const entry = { repoPath, prNumber: Number(prNumber), bodyFile, bodyText };
      state.prComments.push(entry);
      return {
        number: Number(prNumber),
        url: `https://github.com/example/sample-repo/pull/${prNumber}#issuecomment-${state.prComments.length}`,
      };
    },
  };

  return { api, state };
}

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
  "- [NIT] Keep tests concise and deterministic.",
  "",
].join("\n");

async function reachAwaitingPrApproval({
  env,
  gh,
  withPaladin = false,
  sleepFn = async () => {},
}) {
  setMockScenario([
    { resultText: "# Draft Spec\n\nInitial draft plan for updating app.mjs to return 2." },
    { resultText: VALID_GOLDFISH },
    { resultText: VALID_SPEC_RESOLVED },
  ]);

  const startRes = await startQuest({
    guildRoot: env.guildRoot,
    repoArg: env.repoSlug,
    issueNumber: 42,
    withPaladin,
    github: gh.api,
    sleepFn,
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.state.state, "AWAITING_SPEC_APPROVAL");

  const approveSteps = [
    {
      mutateFiles: {
        "app.mjs": "export function value() { return 2; }\n",
        "test/app.test.mjs":
          'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
      },
      resultText: "Updated app.mjs and test/app.test.mjs for Attempt 1.",
    },
  ];
  if (withPaladin) {
    approveSteps.push({
      structuredOutput: { verdict: "APPROVE", summary: "Initial implementation looks good.", findings: [] },
    });
  }
  setMockScenario(approveSteps);

  const approveRes = await approveSpec({
    guildRoot: env.guildRoot,
    questId: startRes.questId,
    withPaladin,
    github: gh.api,
    sleepFn,
  });
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.state.state, "AWAITING_PR_APPROVAL");
  assert.equal(readCheckoutLease(env.guildRoot, env.repoSlug), null);

  const s1 = approveRes.state.pr.headSha;
  assert.match(s1, /^[0-9a-f]{40}$/);
  gh.state.remoteHeadSha = s1;

  return {
    questId: startRes.questId,
    questDir: startRes.questDir,
    s1,
    branchName: approveRes.state.branchName,
  };
}

describe("FSM Checkpoint 2 PR-comment rework loop", () => {
  it("executes end-to-end CHANGES_REQUESTED rework, fast-forward push, PR rework comment, CLI status output, and idempotent re-polling", async () => {
    const env = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const { questId, questDir, s1, branchName } = await reachAwaitingPrApproval({ env, gh, sleepFn });

    // DM switches local checkout back to main while PR #101 is under review
    await switchBranch(env.repoDir, "main", { guildRoot: env.guildRoot });
    assert.equal(await getCurrentBranch(env.repoDir, { guildRoot: env.guildRoot }), "main");

    const embeddedSecret = "ghp_inlineprsecret1234567890abcdef";
    gh.state.reviewDecision = "CHANGES_REQUESTED";
    gh.state.reviews = [
      {
        id: "PRR_ROUND_1",
        author: "rbezerra",
        authorAssociation: "OWNER",
        state: "CHANGES_REQUESTED",
        body: "Please return 3 instead of 2.",
        submittedAt: "2026-12-18T15:00:00Z",
        commitOid: s1,
      },
    ];
    gh.state.reviewComments = [
      {
        id: "PRRC_1",
        reviewId: "PRR_ROUND_1",
        author: "rbezerra",
        authorAssociation: "OWNER",
        path: "app.mjs",
        line: 1,
        originalLine: 1,
        diffHunk: "@@ -1 +1 @@\n-export function value() { return 1; }\n+export function value() { return 2; }",
        body: `Update value() to return 3 (do not leak ${embeddedSecret}).`,
        createdAt: "2026-12-18T15:00:01Z",
        isResolved: false,
        isOutdated: false,
        url: "https://github.com/example/sample-repo/pull/101#discussion_r1",
      },
    ];

    let capturedPrompt = "";
    setMockScenario([
      (request) => {
        capturedPrompt = fs.readFileSync(request.promptFile, "utf8");
        return {
          mutateFiles: {
            "app.mjs": "export function value() { return 3; }\n",
            "test/app.test.mjs":
              'import { value } from "../app.mjs";\nif (value() !== 3) process.exit(1);\n',
          },
          resultText: "Updated value() to return 3 per PR review feedback.",
        };
      },
    ]);

    const reworkRes = await resumeQuest({
      guildRoot: env.guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(reworkRes.ok, true);
    assert.equal(reworkRes.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(readCheckoutLease(env.guildRoot, env.repoSlug), null);

    // Verify redacted artifacts/pr-feedback.md and surgical Artificer prompt
    const prFeedbackPath = path.join(questDir, "artifacts", "pr-feedback.md");
    assert.equal(fs.existsSync(prFeedbackPath), true);
    const prFeedbackContent = fs.readFileSync(prFeedbackPath, "utf8");
    assert.ok(prFeedbackContent.includes("Please return 3 instead of 2."));
    assert.ok(prFeedbackContent.includes("Update value() to return 3"));
    assert.equal(prFeedbackContent.includes(embeddedSecret), false);
    assert.ok(prFeedbackContent.includes("[REDACTED]"));
    assert.ok(capturedPrompt.includes("surgical bugfix retry mode"));
    assert.ok(capturedPrompt.includes("Please return 3 instead of 2."));

    // Verify fast-forward rework commit S2 parented strictly on S1 (zero force-push)
    const s2 = reworkRes.state.pr.headSha;
    assert.match(s2, /^[0-9a-f]{40}$/);
    assert.notEqual(s2, s1);
    assert.equal(rawGit(env.repoDir, ["show", "-s", "--format=%P", s2]), s1);
    assert.equal(
      rawGit(env.repoDir, ["show", "-s", "--format=%s", s2]),
      "fix(issue-42): address PR #101 review feedback (r1)"
    );
    assert.equal(rawGit(env.bareDir, ["rev-parse", `refs/heads/${branchName}`]), s2);

    // PR #101 reused (not duplicated) and rework summary comment posted
    assert.equal(gh.state.createdPrs.length, 1);
    assert.equal(gh.state.prComments.length, 1);
    assert.equal(gh.state.prComments[0].prNumber, 101);
    assert.ok(gh.state.prComments[0].bodyText.includes("Rework Round #1"));
    assert.ok(gh.state.prComments[0].bodyText.includes(s2.slice(0, 7)));

    // State metadata & chronicle events
    const persisted = readState(questDir);
    assert.equal(persisted.pr.reworkRound, 1);
    assert.equal(persisted.retryCounts.prRework, 1);
    assert.deepEqual(persisted.pr.processedReviewIds, ["PRR_ROUND_1"]);
    assert.deepEqual(persisted.pr.pendingReviewIds, []);
    assert.equal(persisted.publishing.squashBaseSha, null);
    assert.equal(persisted.publishing.expectedRemoteSha, null);

    const events = readEvents(questDir);
    const fbEvent = events.find((e) => e.eventType === "pr_feedback_received");
    const updEvent = events.find((e) => e.eventType === "pr_updated");
    assert.ok(fbEvent);
    assert.equal(fbEvent.reworkRound, 1);
    assert.equal(fbEvent.artifactRefs[0].path, "artifacts/pr-feedback.md");
    assert.ok(updEvent);
    assert.equal(updEvent.reworkRound, 1);
    assert.equal(updEvent.gitShaBefore, s1);
    assert.equal(updEvent.gitShaAfter, s2);

    // CLI `guild quest status <questId>` surfaces prRework, [rework r1], and PR Feedback path
    let statusOut = "";
    const statusRes = await runQuestCommand({
      guildRoot: env.guildRoot,
      positionals: ["quest", "status", questId],
      values: {},
      stdout: { write(chunk) { statusOut += String(chunk); return true; } },
      stderr: { write() { return true; } },
    });
    assert.equal(statusRes.exitCode, 0);
    assert.ok(statusOut.includes("prRework=1"));
    assert.ok(statusOut.includes("[rework r1]"));
    assert.ok(statusOut.includes("PR Feedback:"));

    // Idempotent re-poll when GitHub still reports the same already-processed review ID
    gh.state.remoteHeadSha = s2;
    let unexpectedAdapterCalls = 0;
    setMockScenario([
      () => {
        unexpectedAdapterCalls += 1;
        return { resultText: "should not run" };
      },
    ]);
    const idemRes = await resumeQuest({
      guildRoot: env.guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(idemRes.ok, true);
    assert.equal(idemRes.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(idemRes.awaiting, "checkpoint2");
    assert.equal(unexpectedAdapterCalls, 0);
    assert.equal(await getHeadSha(env.repoDir, { guildRoot: env.guildRoot }), s2);
  });

  it("escalates remoteHeadSha drift to BLOCKED_DM (preceding empty-review check) without local mutations and syncs MERGED cleanly on resume", async () => {
    const env = setupTestEnv();
    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const { questId, questDir, s1 } = await reachAwaitingPrApproval({ env, gh, sleepFn });

    // Switch local repo to main to verify drift does not touch local branch or acquire lease
    await switchBranch(env.repoDir, "main", { guildRoot: env.guildRoot });
    const mainHeadBefore = await getHeadSha(env.repoDir, { guildRoot: env.guildRoot });

    // Drifted remoteHeadSha AND empty review body -> drift MUST take precedence over EMPTY_PR_FEEDBACK
    const driftedSha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    gh.state.remoteHeadSha = driftedSha;
    gh.state.reviewDecision = "CHANGES_REQUESTED";
    gh.state.reviews = [
      {
        id: "PRR_DRIFT",
        author: "rbezerra",
        authorAssociation: "OWNER",
        state: "CHANGES_REQUESTED",
        body: "   ",
        submittedAt: "2026-12-18T15:10:00Z",
        commitOid: driftedSha,
      },
    ];
    gh.state.reviewComments = [];

    const driftRes = await resumeQuest({
      guildRoot: env.guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(driftRes.ok, false);
    assert.equal(driftRes.pauseOrBlock, "BLOCKED_DM");
    assert.equal(driftRes.state.state, "BLOCKED_DM");
    assert.equal(driftRes.state.interruptedState, "AWAITING_PR_APPROVAL");
    assert.equal(driftRes.state.escalation.code, "REMOTE_HEAD_DRIFT");
    assert.equal(driftRes.state.escalation.expectedHeadSha, s1);
    assert.equal(driftRes.state.escalation.remoteHeadSha, driftedSha);
    assert.equal(readCheckoutLease(env.guildRoot, env.repoSlug), null);
    assert.equal(await getCurrentBranch(env.repoDir, { guildRoot: env.guildRoot }), "main");
    assert.equal(await getHeadSha(env.repoDir, { guildRoot: env.guildRoot }), mainHeadBefore);
    assert.equal(fs.existsSync(path.join(questDir, "artifacts", "pr-feedback.md")), false);

    const blockedEv = readEvents(questDir).find((e) => e.eventType === "quest_blocked");
    assert.ok(blockedEv);
    assert.equal(blockedEv.code, "REMOTE_HEAD_DRIFT");

    // PR is merged manually on GitHub -> resuming from BLOCKED_DM routes through handleAwaitingPrApproval
    // without granting retries and transitions cleanly to COMPLETED
    gh.state.prState = "MERGED";
    const mergedRes = await resumeQuest({
      guildRoot: env.guildRoot,
      questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(mergedRes.ok, true);
    assert.equal(mergedRes.state.state, "COMPLETED");
    assert.equal(mergedRes.state.grantedRetries.prRework, 0);
    assert.equal(mergedRes.state.grantedRetries.artificerAttempts, 0);
  });

  it("escalates EMPTY_PR_FEEDBACK, LOCAL_HEAD_DRIFT (dirty tree & diverged branch), and concurrent REMOTE_DIVERGED without force-pushing", async () => {
    // 1. EMPTY_PR_FEEDBACK
    {
      const env = setupTestEnv();
      const gh = makeFakeGithub();
      const { questId } = await reachAwaitingPrApproval({ env, gh });

      gh.state.reviewDecision = "CHANGES_REQUESTED";
      gh.state.reviews = [
        {
          id: "PRR_EMPTY",
          author: "rbezerra",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "   ",
          submittedAt: "2026-12-18T15:00:00Z",
        },
      ];
      const emptyRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(emptyRes.ok, false);
      assert.equal(emptyRes.state.state, "BLOCKED_DM");
      assert.equal(emptyRes.state.escalation.code, "EMPTY_PR_FEEDBACK");
      assert.equal(readCheckoutLease(env.guildRoot, env.repoSlug), null);
    }

    // 2. Dirty working tree & diverged local branch -> LOCAL_HEAD_DRIFT with lease released; checkout lease held -> CHECKOUT_LEASE_HELD
    {
      const env = setupTestEnv();
      const gh = makeFakeGithub();
      const { questId, branchName } = await reachAwaitingPrApproval({ env, gh });

      gh.state.reviewDecision = "CHANGES_REQUESTED";
      gh.state.reviews = [
        {
          id: "PRR_LOCAL",
          author: "rbezerra",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Please update value().",
          submittedAt: "2026-12-18T15:00:00Z",
        },
      ];

      // Hold checkout lease by another quest -> rejects with CHECKOUT_LEASE_HELD leaving state AWAITING_PR_APPROVAL
      acquireCheckoutLease(env.guildRoot, env.repoSlug, {
        questId: "other-quest-999",
        repoSlug: env.repoSlug,
        branchName: "feature/other",
      });
      await assert.rejects(
        () => resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api }),
        (err) => err.code === "CHECKOUT_LEASE_HELD"
      );
      assert.equal(readState(path.join(env.guildRoot, "quests", env.repoSlug, "issue-42", questId)).state, "AWAITING_PR_APPROVAL");
      // Remove other quest lease file directly to proceed
      fs.rmSync(path.join(env.guildRoot, "quests", env.repoSlug, "active-checkout.json"), { force: true });

      // Dirty working tree -> LOCAL_HEAD_DRIFT, dirty file preserved, lease released
      const dirtyFile = path.join(env.repoDir, "uncommitted.txt");
      fs.writeFileSync(dirtyFile, "keep me\n", "utf8");
      const dirtyRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(dirtyRes.ok, false);
      assert.equal(dirtyRes.state.state, "BLOCKED_DM");
      assert.equal(dirtyRes.state.escalation.code, "LOCAL_HEAD_DRIFT");
      assert.equal(fs.readFileSync(dirtyFile, "utf8"), "keep me\n");
      assert.equal(readCheckoutLease(env.guildRoot, env.repoSlug), null);
      fs.rmSync(dirtyFile, { force: true });

      // Diverged local branch commit -> LOCAL_HEAD_DRIFT, lease released
      fs.writeFileSync(path.join(env.repoDir, "local-extra.txt"), "extra\n", "utf8");
      rawGit(env.repoDir, ["add", "local-extra.txt"]);
      rawGit(env.repoDir, ["commit", "--no-verify", "-m", "chore: local manual commit"]);
      const localDivRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(localDivRes.ok, false);
      assert.equal(localDivRes.state.state, "BLOCKED_DM");
      assert.equal(localDivRes.state.escalation.code, "LOCAL_HEAD_DRIFT");
      assert.equal(readCheckoutLease(env.guildRoot, env.repoSlug), null);
      assert.equal(await getCurrentBranch(env.repoDir, { guildRoot: env.guildRoot }), branchName);
    }

    // 3. Concurrent remote push during rework -> REMOTE_DIVERGED in PR_PUBLISHING without force-pushing
    {
      const env = setupTestEnv();
      const gh = makeFakeGithub();
      const { questId, branchName } = await reachAwaitingPrApproval({ env, gh });

      gh.state.reviewDecision = "CHANGES_REQUESTED";
      gh.state.reviews = [
        {
          id: "PRR_CONCURRENT",
          author: "rbezerra",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Update value() to 3.",
          submittedAt: "2026-12-18T15:00:00Z",
        },
      ];

      let concurrentRemoteSha = null;
      setMockScenario([
        () => {
          // While Artificer runs, someone pushes a manual commit directly to origin/<branchName>
          const cloneDir = makeTempDir("guild-concurrent-clone-");
          rawGit(cloneDir, ["clone", env.bareDir, "."]);
          rawGit(cloneDir, ["config", "user.name", "Manual Pusher"]);
          rawGit(cloneDir, ["config", "user.email", "manual@example.com"]);
          rawGit(cloneDir, ["checkout", branchName]);
          fs.writeFileSync(path.join(cloneDir, "manual.txt"), "concurrent push\n", "utf8");
          rawGit(cloneDir, ["add", "manual.txt"]);
          rawGit(cloneDir, ["commit", "--no-verify", "-m", "chore: concurrent manual push"]);
          rawGit(cloneDir, ["push", "origin", branchName]);
          concurrentRemoteSha = rawGit(env.bareDir, ["rev-parse", `refs/heads/${branchName}`]);

          return {
            mutateFiles: {
              "app.mjs": "export function value() { return 3; }\n",
              "test/app.test.mjs":
                'import { value } from "../app.mjs";\nif (value() !== 3) process.exit(1);\n',
            },
            resultText: "Applied rework changes.",
          };
        },
      ]);

      const divRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(divRes.ok, false);
      assert.equal(divRes.state.state, "BLOCKED_DM");
      assert.equal(divRes.state.interruptedState, "PR_PUBLISHING");
      assert.match(divRes.reason, /Refusing to force-push/);
      // Remote branch MUST still hold the concurrent manual commit untouched
      assert.equal(rawGit(env.bareDir, ["rev-parse", `refs/heads/${branchName}`]), concurrentRemoteSha);
    }
  });

  it("enforces prRework and maxArtificerAttempts caps and supports explicit --grant-retries and auto-grant recovery", async () => {
    const env = setupTestEnv({
      manifestOverrides: {
        retryLimits: {
          spec: 5,
          illusionist: 3,
          gauntlet: 3,
          paladin: 2,
          prRework: 1,
          maxArtificerAttempts: 2,
        },
      },
    });
    const gh = makeFakeGithub();
    const { questId, s1 } = await reachAwaitingPrApproval({ env, gh });

    // Round 1 uses prRework=1/1 and artificerAttempts=2/2
    gh.state.reviewDecision = "CHANGES_REQUESTED";
    gh.state.reviews = [
      {
        id: "PRR_CAP_1",
        author: "rbezerra",
        authorAssociation: "OWNER",
        state: "CHANGES_REQUESTED",
        body: "Change value to 3.",
        submittedAt: "2026-12-18T15:00:00Z",
        commitOid: s1,
      },
    ];
    setMockScenario([
      {
        mutateFiles: {
          "app.mjs": "export function value() { return 3; }\n",
          "test/app.test.mjs":
            'import { value } from "../app.mjs";\nif (value() !== 3) process.exit(1);\n',
        },
        resultText: "Round 1 rework complete.",
      },
    ]);

    const r1 = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
    assert.equal(r1.ok, true);
    assert.equal(r1.state.state, "AWAITING_PR_APPROVAL");
    const s2 = r1.state.pr.headSha;
    gh.state.remoteHeadSha = s2;

    // Round 2 review hits cap -> BLOCKED_DM (PR_REWORK_LIMIT_REACHED)
    gh.state.reviews.push({
      id: "PRR_CAP_2",
      author: "rbezerra",
      authorAssociation: "OWNER",
      state: "CHANGES_REQUESTED",
      body: "Change value to 4.",
      submittedAt: "2026-12-18T16:00:00Z",
      commitOid: s2,
    });
    const capBlocked = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
    assert.equal(capBlocked.ok, false);
    assert.equal(capBlocked.state.state, "BLOCKED_DM");
    assert.equal(capBlocked.state.interruptedState, "AWAITING_PR_APPROVAL");
    assert.equal(capBlocked.state.escalation.code, "PR_REWORK_LIMIT_REACHED");

    // Resume with --grant-retries 1 grants BOTH prRework and artificerAttempts and completes Round 2
    setMockScenario([
      {
        mutateFiles: {
          "app.mjs": "export function value() { return 4; }\n",
          "test/app.test.mjs":
            'import { value } from "../app.mjs";\nif (value() !== 4) process.exit(1);\n',
        },
        resultText: "Round 2 rework complete.",
      },
    ]);
    const r2 = await resumeQuest({
      guildRoot: env.guildRoot,
      questId,
      grantRetries: 1,
      github: gh.api,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(r2.state.pr.reworkRound, 2);
    assert.equal(r2.state.grantedRetries.prRework, 1);
    assert.equal(r2.state.grantedRetries.artificerAttempts, 1);
    assert.equal(rawGit(env.repoDir, ["show", "-s", "--format=%P", r2.state.pr.headSha]), s2);
  });

  it("recovers cleanly from mid-rework PAUSED_QUOTA, zeroDiff, Paladin REQUEST_CHANGES, and preserves S1 on abortQuest --to-base", async () => {
    // 1. Mid-rework PAUSED_QUOTA + zeroDiff + Paladin REQUEST_CHANGES (filename-derived attempt)
    {
      const env = setupTestEnv({
        manifestOverrides: {
          paladinEnabled: true,
          retryLimits: {
            spec: 5,
            illusionist: 3,
            gauntlet: 3,
            paladin: 1,
            prRework: 2,
            maxArtificerAttempts: 6,
          },
        },
      });
      const gh = makeFakeGithub();
      const { questId, questDir, s1 } = await reachAwaitingPrApproval({
        env,
        gh,
        withPaladin: true,
      });

      gh.state.reviewDecision = "CHANGES_REQUESTED";
      gh.state.reviews = [
        {
          id: "PRR_RECOV_1",
          author: "rbezerra",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Update value() to return 5.",
          submittedAt: "2026-12-18T15:00:00Z",
          commitOid: s1,
        },
      ];

      // Attempt 2 hits quota_exhausted -> PAUSED_QUOTA, rolls back to S1, keeps pendingReviewIds & pr-feedback.md
      setMockScenario([{ status: "quota_exhausted", error: "Quota exceeded" }]);
      const pausedRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(pausedRes.ok, false);
      assert.equal(pausedRes.state.state, "PAUSED_QUOTA");
      assert.equal(pausedRes.state.interruptedState, "IMPLEMENTING");
      assert.deepEqual(pausedRes.state.pr.pendingReviewIds, ["PRR_RECOV_1"]);
      assert.equal(await getHeadSha(env.repoDir, { guildRoot: env.guildRoot }), s1);

      // Resume from PAUSED_QUOTA:
      // - First call (Attempt 2) returns zeroDiff (no mutations) -> must retry keeping PR feedback & surgical mode!
      // - Second call (Attempt 3) receives zeroDiff + PR feedback, applies fix -> Gauntlet PASS -> Paladin REQUEST_CHANGES (hits paladin cap 1 -> BLOCKED_DM)
      const promptsSeen = [];
      setMockScenario([
        (req) => {
          promptsSeen.push(fs.readFileSync(req.promptFile, "utf8"));
          return { resultText: "Oops, forgot to edit files." };
        },
        (req) => {
          promptsSeen.push(fs.readFileSync(req.promptFile, "utf8"));
          return {
            mutateFiles: {
              "app.mjs": "export function value() { return 5; }\n",
              "test/app.test.mjs":
                'import { value } from "../app.mjs";\nif (value() !== 5) process.exit(1);\n',
            },
            resultText: "Applied value() = 5.",
          };
        },
        {
          structuredOutput: {
            verdict: "REQUEST_CHANGES",
            summary: "Add JSDoc comment to value() before merging.",
            findings: [
              {
                severity: "major",
                file: "app.mjs",
                line: 1,
                issue: "Missing JSDoc comment",
                fix: "Add a JSDoc comment above value()",
              },
            ],
          },
        },
      ]);

      const palBlocked = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(palBlocked.ok, false);
      assert.equal(palBlocked.state.state, "BLOCKED_DM");
      assert.equal(palBlocked.state.interruptedState, "PALADIN");
      // First prompt (resumed from PAUSED_QUOTA) received pr-feedback.md in surgical mode
      assert.ok(promptsSeen[0].includes("Update value() to return 5."));
      // Second prompt (after zeroDiff) preserved pr-feedback.md AND surgical mode
      assert.ok(promptsSeen[1].includes("zero working-tree changes"));
      assert.ok(promptsSeen[1].includes("Update value() to return 5."));
      assert.ok(promptsSeen[1].includes("surgical bugfix retry mode"));

      // Resume from Paladin BLOCKED_DM -> reconstructFeedback MUST feed Paladin findings (attempt 3 > reworkStartAttempt 1), NOT stale pr-feedback.md
      let postPaladinPrompt = "";
      setMockScenario([
        (req) => {
          postPaladinPrompt = fs.readFileSync(req.promptFile, "utf8");
          return {
            mutateFiles: {
              "app.mjs": "/** Returns 5. */\nexport function value() { return 5; }\n",
            },
            resultText: "Added JSDoc comment.",
          };
        },
        {
          structuredOutput: { verdict: "APPROVE", summary: "All Paladin findings resolved.", findings: [] },
        },
      ]);

      const finished = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(finished.ok, true);
      assert.equal(finished.state.state, "AWAITING_PR_APPROVAL");
      assert.ok(postPaladinPrompt.includes("Paladin requested changes: Add JSDoc comment"));
      assert.equal(postPaladinPrompt.includes("Pull Request Review Feedback"), false);
      assert.deepEqual(readState(questDir).pr.processedReviewIds, ["PRR_RECOV_1"]);
    }

    // 2. abortQuest --to-base mid-rework preserves already-pushed PR commit S1 on feature branch
    {
      const env = setupTestEnv();
      const gh = makeFakeGithub();
      const { questId, s1, branchName } = await reachAwaitingPrApproval({ env, gh });

      gh.state.reviewDecision = "CHANGES_REQUESTED";
      gh.state.reviews = [
        {
          id: "PRR_ABORT",
          author: "rbezerra",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Make a rework edit.",
          submittedAt: "2026-12-18T15:00:00Z",
          commitOid: s1,
        },
      ];

      // Artificer creates a failing checkpoint on top of S1, then Gauntlet fails and Artificer hits quota_exhausted
      setMockScenario([
        {
          mutateFiles: {
            "app.mjs": "export function value() { return 999; }\n",
          },
          resultText: "Broken edit",
        },
        { status: "quota_exhausted", error: "Quota exceeded during rework" },
      ]);
      const pausedMidRework = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(pausedMidRework.ok, false);
      assert.equal(pausedMidRework.state.state, "PAUSED_QUOTA");
      assert.notEqual(pausedMidRework.state.lastCheckpointSha, s1);

      // Now abort with --to-base: must reset feature branch back to S1 (NOT baseSha!), preserving pushed commit S1, then switch to main
      const abortRes = await abortQuest({
        guildRoot: env.guildRoot,
        questId,
        toBase: true,
      });
      assert.equal(abortRes.ok, true);
      assert.equal(abortRes.state.state, "ABORTED");
      assert.equal(await getCurrentBranch(env.repoDir, { guildRoot: env.guildRoot }), "main");
      assert.equal(rawGit(env.repoDir, ["rev-parse", `refs/heads/${branchName}`]), s1);
      assert.equal(readCheckoutLease(env.guildRoot, env.repoSlug), null);
    }
  });

  it("supports PR rework seamlessly with configured handoffHooks without false PROTECTED_PATH_VIOLATION or duplicate hook entries", async () => {
    const env = setupTestEnv({
      extraFiles: {
        "docs/notes/progress.md": "# Progress\n<!-- GUILD:HANDOFF -->\n",
      },
      manifestOverrides: {
        handoffHooks: [
          {
            name: "progress-log",
            path: "docs/notes/progress.md",
            mode: "prepend_after_marker",
            marker: "<!-- GUILD:HANDOFF -->",
            template: "\n## Issue #{{issue_number}}: {{issue_title}}\n",
            createIfMissing: false,
          },
        ],
      },
    });
    const gh = makeFakeGithub();
    const { questId, s1 } = await reachAwaitingPrApproval({ env, gh });

    const progressAfterInitial = fs.readFileSync(path.join(env.repoDir, "docs/notes/progress.md"), "utf8");
    assert.equal(progressAfterInitial.split("## Issue #42:").length - 1, 1);

    gh.state.reviewDecision = "CHANGES_REQUESTED";
    gh.state.reviews = [
      {
        id: "PRR_HOOKS_1",
        author: "rbezerra",
        authorAssociation: "OWNER",
        state: "CHANGES_REQUESTED",
        body: "Return 6 in app.mjs.",
        submittedAt: "2026-12-18T15:00:00Z",
        commitOid: s1,
      },
    ];

    setMockScenario([
      {
        mutateFiles: {
          "app.mjs": "export function value() { return 6; }\n",
          "test/app.test.mjs":
            'import { value } from "../app.mjs";\nif (value() !== 6) process.exit(1);\n',
        },
        resultText: "Updated value() to 6.",
      },
    ]);

    const reworkRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
    assert.equal(reworkRes.ok, true);
    assert.equal(reworkRes.state.state, "AWAITING_PR_APPROVAL");

    // Handoff hook entry must NOT be duplicated on the second PR_PUBLISHING pass
    const progressAfterRework = fs.readFileSync(path.join(env.repoDir, "docs/notes/progress.md"), "utf8");
    assert.equal(progressAfterRework.split("## Issue #42:").length - 1, 1);
  });

  it("never auto-merges APPROVED PRs and prioritizes terminal MERGED and CLOSED over review state and drift", async () => {
    // 1. APPROVED stays in AWAITING_PR_APPROVAL, then MERGED -> COMPLETED even with stale CHANGES_REQUESTED & drifted SHA
    {
      const env = setupTestEnv();
      const gh = makeFakeGithub();
      const { questId } = await reachAwaitingPrApproval({ env, gh });

      gh.state.reviewDecision = "APPROVED";
      gh.state.reviews = [
        {
          id: "PRR_APP",
          author: "rbezerra",
          authorAssociation: "OWNER",
          state: "APPROVED",
          body: "Approved!",
          submittedAt: "2026-12-18T15:00:00Z",
        },
      ];
      const approvedRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(approvedRes.ok, true);
      assert.equal(approvedRes.state.state, "AWAITING_PR_APPROVAL");
      assert.equal(approvedRes.state.pr.reviewDecision, "APPROVED");

      // Now MERGED with drifted remoteHeadSha and unaddressed CHANGES_REQUESTED -> still transitions to COMPLETED
      gh.state.prState = "MERGED";
      gh.state.remoteHeadSha = "9999999999999999999999999999999999999999";
      gh.state.reviews.push({
        id: "PRR_STALE_CR",
        author: "colleague",
        authorAssociation: "MEMBER",
        state: "CHANGES_REQUESTED",
        body: "Old review",
        submittedAt: "2026-12-18T15:05:00Z",
      });
      const mergedRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(mergedRes.ok, true);
      assert.equal(mergedRes.state.state, "COMPLETED");
    }

    // 2. CLOSED -> ABORTED even with drifted remoteHeadSha and CHANGES_REQUESTED
    {
      const env = setupTestEnv();
      const gh = makeFakeGithub();
      const { questId } = await reachAwaitingPrApproval({ env, gh });

      gh.state.prState = "CLOSED";
      gh.state.remoteHeadSha = "8888888888888888888888888888888888888888";
      gh.state.reviews = [
        {
          id: "PRR_CLOSED_CR",
          author: "rbezerra",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Closing PR",
          submittedAt: "2026-12-18T15:00:00Z",
        },
      ];
      const closedRes = await resumeQuest({ guildRoot: env.guildRoot, questId, github: gh.api });
      assert.equal(closedRes.ok, true);
      assert.equal(closedRes.state.state, "ABORTED");
    }
  });
});
