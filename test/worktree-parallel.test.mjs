import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { runBardCommand } from "../src/commands/bard.mjs";
import { runDoctorCommand } from "../src/commands/doctor.mjs";
import { runQuestCommand } from "../src/commands/quest.mjs";
import { getCurrentBranch, getHeadSha } from "../src/core/git.mjs";
import {
  acquireProcessLock,
  acquireQuestProcessLock,
  computeStringSha256,
  listWorktreeLeases,
  readState,
  readWorktreeLease,
  writeState,
} from "../src/core/store.mjs";
import {
  abortQuest,
  approveSpec,
  cleanupQuestWorktrees,
  resumeQuest,
  reviseSpec,
  startQuest,
} from "../src/fsm/engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-wt-parallel-") {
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

function setupWorktreeTestEnv({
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
    'import { value } from "../app.mjs";\nif (value() < 1) process.exit(1);\n',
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
    defaultLenses: ["combined"],
    paladinEnabled: false,
    issueComments: false,
    contextFiles: ["README.md"],
    protectedPaths: [".github/workflows/**", "Makefile"],
    testFilePatterns: ["test/**", "*.test.*"],
    retryLimits: { spec: 5, gauntlet: 3, paladin: 2, prRework: 2, maxArtificerAttempts: 5 },
    timeoutsSec: { sage: 30, goldfish: 30, artificer: 30, paladin: 30, gauntlet: 30, bard: 30 },
    worktree: {
      enabled: true,
      cleanupOn: "pr_opened",
      maxSlots: 4,
      dockerCompose: {
        enabled: true,
        files: ["docker-compose.yml"],
        projectNameTemplate: "{repo_slug}-q{slot}",
        portOffsetStep: 100,
        portEnvVars: { API_PORT: 4000 },
        teardownOnCleanup: true,
      },
    },
    gauntlet: {
      commands: [
        {
          name: "test",
          cmd: [process.execPath, "-e", "import('./test/app.test.mjs');"],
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

function makeMultiIssueFakeGithub(issuesByNumber) {
  const ghCalls = [];
  const prsByBranch = new Map();
  let nextPrNum = 100;

  return {
    ghCalls,
    prsByBranch,
    async checkAuth() {
      return { ok: true, details: "Logged in" };
    },
    async viewIssue(repoPath, issueNumber) {
      ghCalls.push({ fn: "viewIssue", repoPath, issueNumber });
      const issue = issuesByNumber[issueNumber];
      if (!issue) {
        throw new Error(`Unknown issue #${issueNumber}`);
      }
      return { ...issue };
    },
    async findOpenPullRequest(repoPath, branchName) {
      ghCalls.push({ fn: "findOpenPullRequest", repoPath, branchName });
      return prsByBranch.get(branchName) ?? null;
    },
    async createPullRequest({ repoPath, base, head, title }) {
      ghCalls.push({ fn: "createPullRequest", repoPath, base, head, title });
      const pr = {
        number: nextPrNum,
        url: `https://github.com/example/sample-repo/pull/${nextPrNum}`,
        state: "OPEN",
        head,
        base,
      };
      nextPrNum += 1;
      prsByBranch.set(head, pr);
      return pr;
    },
    async viewPullRequestReview(repoPath, prNumber) {
      ghCalls.push({ fn: "viewPullRequestReview", repoPath, prNumber });
      const pr = [...prsByBranch.values()].find((p) => p.number === prNumber);
      return {
        number: prNumber,
        url: pr?.url ?? `https://github.com/example/sample-repo/pull/${prNumber}`,
        state: pr?.state ?? "OPEN",
        reviewDecision: pr?.reviewDecision ?? null,
        remoteHeadSha: pr?.remoteHeadSha ?? null,
        reviews: pr?.reviews ?? [],
        reviewComments: pr?.reviewComments ?? [],
      };
    },
    async commentOnIssue({ repoPath, issueNumber }) {
      ghCalls.push({ fn: "commentOnIssue", repoPath, issueNumber });
      return { url: `https://github.com/example/sample-repo/issues/${issueNumber}#comment-1` };
    },
    async commentOnPullRequest({ repoPath, prNumber }) {
      ghCalls.push({ fn: "commentOnPullRequest", repoPath, prNumber });
      return { url: `https://github.com/example/sample-repo/pull/${prNumber}#comment-1` };
    },
  };
}

function makeDynamicMockHandler({ onArtificer = null, onWavePlan = null } = {}) {
  return async (req) => {
    if (req.role === "sage") {
      return {
        status: "ok",
        resultText: "# Approved Battle Plan\n\nImplement the requested issue cleanly in isolated worktree.\n",
      };
    }
    if (req.role === "goldfish") {
      return {
        status: "ok",
        resultText: "# Goldfish Review (combined)\n\nLooks solid, zero blockers found.\n",
      };
    }
    if (req.role === "bard") {
      return {
        status: "ok",
        resultText: "# Guild Chronicle\n\nA complete chronicle of the parallel worktree quest.\n",
      };
    }
    if (req.role === "artificer" && req.outputSchemaPath && typeof onWavePlan === "function") {
      return await onWavePlan(req);
    }
    if (req.role === "artificer") {
      if (typeof onArtificer === "function") {
        return await onArtificer(req);
      }
      const marker = path.basename(req.cwd);
      return {
        status: "ok",
        mutateFiles: {
          [`feature-${marker}.mjs`]: `export const fromWorktree = "${marker}";\n`,
        },
        resultText: `Implemented in ${marker}`,
      };
    }
    return { status: "ok", resultText: "# Default\n\nSufficient mock markdown output for testing.\n" };
  };
}

describe("parallel worktree quests, lifecycle, bard, and doctor integration", () => {
  it("runs two concurrent quests on the same repo while primary checkout stays dirty on main", async () => {
    const { repoDir, guildRoot, repoSlug } = setupWorktreeTestEnv({
      manifestOverrides: {
        worktree: {
          enabled: true,
          cleanupOn: "terminal",
          maxSlots: 4,
          dockerCompose: {
            enabled: true,
            files: ["docker-compose.yml"],
            projectNameTemplate: "{repo_slug}-q{slot}",
            portOffsetStep: 100,
            portEnvVars: { API_PORT: 4000 },
            teardownOnCleanup: true,
          },
        },
      },
    });

    // Leave uncommitted local edits in the primary checkout — allowed in worktree mode!
    fs.writeFileSync(path.join(repoDir, "LOCAL_UNTRACKED.txt"), "dm local scratch\n", "utf8");
    const mainHeadBefore = await getHeadSha(repoDir, { guildRoot });

    const fakeGh = makeMultiIssueFakeGithub({
      11: {
        number: 11,
        title: "Add Feature Eleven",
        body: "Implement feature 11",
        labels: ["enhancement"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/11",
      },
      12: {
        number: 12,
        title: "Add Feature Twelve",
        body: "Implement feature 12",
        labels: ["enhancement"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/12",
      },
    });

    const artificerCwds = [];
    const handler = makeDynamicMockHandler({
      onArtificer: async (req) => {
        artificerCwds.push(req.cwd);
        // Brief async delay to overlap both quests concurrently
        await new Promise((r) => {
          setTimeout(r, 30);
        });
        const base = path.basename(req.cwd);
        return {
          status: "ok",
          mutateFiles: {
            [`out-${base}.mjs`]: `export const ok = "${base}";\n`,
          },
          resultText: `Implemented ${base}`,
        };
      },
    });
    // Provide ample dynamic handler entries for both quests' Sage+Goldfish+Artificer invocations
    setMockScenario(Array.from({ length: 20 }, () => handler));

    const [start1, start2] = await Promise.all([
      startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 11, github: fakeGh, offline: true }),
      startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 12, github: fakeGh, offline: true }),
    ]);

    assert.equal(start1.ok, true);
    assert.equal(start2.ok, true);
    assert.equal(start1.state.checkoutMode, "worktree");
    assert.equal(start2.state.checkoutMode, "worktree");

    // Ephemeral analyze worktrees were cleaned up
    const wtRuntimeDir = path.join(guildRoot, ".runtime", "wt");
    assert.deepEqual(fs.existsSync(wtRuntimeDir) ? fs.readdirSync(wtRuntimeDir) : [], []);

    const [appr1, appr2] = await Promise.all([
      approveSpec({ guildRoot, questId: start1.questId, github: fakeGh, offline: true }),
      approveSpec({ guildRoot, questId: start2.questId, github: fakeGh, offline: true }),
    ]);

    assert.equal(appr1.ok, true);
    assert.equal(appr2.ok, true);
    assert.equal(appr1.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(appr2.state.state, "AWAITING_PR_APPROVAL");

    // Distinct slots, worktree paths, Compose projects, and ports
    assert.notEqual(appr1.state.worktree.slot, appr2.state.worktree.slot);
    assert.deepEqual([appr1.state.worktree.slot, appr2.state.worktree.slot].sort(), [1, 2]);
    assert.notEqual(appr1.state.worktree.path, appr2.state.worktree.path);
    assert.notEqual(appr1.state.worktree.composeProject, appr2.state.worktree.composeProject);
    assert.notEqual(appr1.state.worktree.portEnv.API_PORT, appr2.state.worktree.portEnv.API_PORT);

    // Every gh.* call received mainRepoPath (repoDir), NOT a worktree path
    assert.ok(fakeGh.ghCalls.length > 0);
    for (const call of fakeGh.ghCalls) {
      assert.equal(call.repoPath, repoDir, `Expected gh.${call.fn} to receive mainRepoPath`);
    }

    // Artificer ran in isolated worktree directories (not repoDir)
    assert.equal(artificerCwds.length, 2);
    for (const cwd of artificerCwds) {
      assert.notEqual(cwd, repoDir);
    }

    // Primary repoDir remained untouched on main with its local dirty file intact
    assert.equal(await getCurrentBranch(repoDir, { guildRoot }), "main");
    assert.equal(await getHeadSha(repoDir, { guildRoot }), mainHeadBefore);
    assert.equal(fs.existsSync(path.join(repoDir, "LOCAL_UNTRACKED.txt")), true);

    // `guild quest status <questId>` prints Checkout Mode, Worktree, and Compose Project
    let statusOut = "";
    const statusRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "status", start1.questId],
      stdout: { write: (s) => { statusOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(statusRes.exitCode, 0);
    assert.ok(statusOut.includes("Checkout Mode: worktree"));
    assert.ok(statusOut.includes(`slot=${appr1.state.worktree.slot}`));
    assert.ok(statusOut.includes(`Compose Project: ${appr1.state.worktree.composeProject}`));

    // Cleanup both via MERGED -> COMPLETED
    fakeGh.prsByBranch.get(appr1.state.branchName).state = "MERGED";
    fakeGh.prsByBranch.get(appr2.state.branchName).state = "MERGED";
    const [done1, done2] = await Promise.all([
      resumeQuest({ guildRoot, questId: start1.questId, github: fakeGh, offline: true }),
      resumeQuest({ guildRoot, questId: start2.questId, github: fakeGh, offline: true }),
    ]);
    assert.equal(done1.state.state, "COMPLETED");
    assert.equal(done2.state.state, "COMPLETED");
    assert.equal(listWorktreeLeases(guildRoot, repoSlug).length, 0);
    assert.equal(fs.existsSync(appr1.state.worktree.path), false);
    assert.equal(fs.existsSync(appr2.state.worktree.path), false);
  });

  it("supports Checkpoint 2 PR rework after cleanupOn='pr_opened' teardown and manual keep on MERGED", async () => {
    const { repoDir, guildRoot, repoSlug } = setupWorktreeTestEnv({
      manifestOverrides: {
        worktree: {
          enabled: true,
          cleanupOn: "pr_opened",
          maxSlots: 4,
          dockerCompose: { enabled: false },
        },
      },
    });

    const fakeGh = makeMultiIssueFakeGithub({
      21: {
        number: 21,
        title: "Implement Rework Feature",
        body: "Test PR rework in worktree mode",
        labels: ["enhancement"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/21",
      },
    });

    let artCount = 0;
    const handler = makeDynamicMockHandler({
      onArtificer: async () => {
        artCount += 1;
        return {
          status: "ok",
          mutateFiles: {
            "app.mjs": `export function value() { return ${artCount + 1}; }\n`,
          },
          resultText: `Attempt ${artCount}`,
        };
      },
    });
    setMockScenario(Array.from({ length: 15 }, () => handler));

    const started = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 21, github: fakeGh, offline: true });
    // Also exercise reviseSpec in worktree mode
    fs.appendFileSync(path.join(started.questDir, "spec.md"), "\n## Extra Note\nRefined detail.\n", "utf8");
    const revised = await reviseSpec({ guildRoot, questId: started.questId, github: fakeGh, offline: true });
    assert.equal(revised.ok, true);
    assert.equal(revised.state.specRevision, 2);

    const approved = await approveSpec({ guildRoot, questId: started.questId, github: fakeGh, offline: true });
    assert.equal(approved.ok, true);
    assert.equal(approved.state.state, "AWAITING_PR_APPROVAL");
    // Under cleanupOn: "pr_opened", worktree and slot lease are already torn down
    assert.ok(approved.state.worktree.removedAt);
    assert.equal(fs.existsSync(approved.state.worktree.path), false);
    assert.equal(readWorktreeLease(guildRoot, repoSlug, started.questId), null);

    // Trigger CHANGES_REQUESTED on PR -> re-attaches worktree, applies rework, pushes fast-forward, tears down again
    const pr = fakeGh.prsByBranch.get(approved.state.branchName);
    pr.state = "OPEN";
    pr.reviewDecision = "CHANGES_REQUESTED";
    pr.remoteHeadSha = approved.state.pr.headSha;
    pr.reviews = [
      {
        id: "rev-1",
        author: "reviewer",
        authorAssociation: "OWNER",
        state: "CHANGES_REQUESTED",
        body: "Please bump value() return value.",
        submittedAt: "2026-12-22T15:00:00Z",
      },
    ];

    const reworked = await resumeQuest({ guildRoot, questId: started.questId, github: fakeGh, offline: true });
    assert.equal(reworked.ok, true);
    assert.equal(reworked.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(reworked.state.pr.reworkRound, 1);
    assert.notEqual(reworked.state.pr.headSha, approved.state.pr.headSha);
    assert.equal(fs.existsSync(reworked.state.worktree.path), false);
    assert.equal(readWorktreeLease(guildRoot, repoSlug, started.questId), null);

    // Verify cleanupOn: "manual" keeps worktree on disk on MERGED while releasing slot lease
    const manifestPath = path.join(guildRoot, "repos", `${repoSlug}.json`);
    const manifestJson = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifestJson.worktree.cleanupOn = "manual";
    fs.writeFileSync(manifestPath, JSON.stringify(manifestJson, null, 2), "utf8");

    const startedManual = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 21,
      branch: "feature/issue-21-manual-keep",
      github: fakeGh,
      offline: true,
    });
    const approvedManual = await approveSpec({
      guildRoot,
      questId: startedManual.questId,
      github: fakeGh,
      offline: true,
    });
    assert.equal(approvedManual.ok, true);
    assert.equal(fs.existsSync(approvedManual.state.worktree.path), true);

    fakeGh.prsByBranch.get("feature/issue-21-manual-keep").state = "MERGED";
    const completedManual = await resumeQuest({
      guildRoot,
      questId: startedManual.questId,
      github: fakeGh,
      offline: true,
    });
    assert.equal(completedManual.state.state, "COMPLETED");
    assert.equal(fs.existsSync(approvedManual.state.worktree.path), true, "manual cleanupOn must keep worktree dir");
    assert.equal(readWorktreeLease(guildRoot, repoSlug, startedManual.questId), null, "slot lease released");
    assert.equal(await getCurrentBranch(repoDir, { guildRoot }), "main");
  });

  it("recovers missing worktree on resumeQuest, handles abortQuest cleanly, and supports parallel wave mode + cleanupQuestWorktrees excludePaths", async () => {
    const { repoDir, guildRoot, repoSlug } = setupWorktreeTestEnv({
      manifestOverrides: {
        artificerParallel: { enabled: true, maxWorkers: 2 },
        worktree: { enabled: true, cleanupOn: "terminal", maxSlots: 4, dockerCompose: { enabled: false } },
      },
    });

    const fakeGh = makeMultiIssueFakeGithub({
      31: {
        number: 31,
        title: "Parallel Waves In Worktree",
        body: "Test waves and recovery",
        labels: ["enhancement"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/31",
      },
      32: {
        number: 32,
        title: "Abort In Worktree",
        body: "Test abort in worktree",
        labels: ["enhancement"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/32",
      },
    });

    let wavePlanned = false;
    const handler = makeDynamicMockHandler({
      onWavePlan: async () => {
        wavePlanned = true;
        return {
          status: "ok",
          structuredOutput: {
            mode: "waves",
            rationale: "Two disjoint files",
            waves: [
              {
                index: 1,
                name: "Parallel Files",
                kind: "parallel",
                tasks: [
                  {
                    id: "task-a",
                    title: "Add a.mjs",
                    instructions: "Create a.mjs",
                    ownedPaths: ["a.mjs"],
                    workerProfile: "leaf",
                  },
                  {
                    id: "task-b",
                    title: "Add b.mjs",
                    instructions: "Create b.mjs",
                    ownedPaths: ["b.mjs"],
                    workerProfile: "leaf",
                  },
                ],
              },
            ],
          },
        };
      },
      onArtificer: async (req) => {
        if (req.step?.includes("task-a")) {
          return { status: "ok", mutateFiles: { "a.mjs": "export const a = 1;\n" }, resultText: "a" };
        }
        if (req.step?.includes("task-b")) {
          return { status: "ok", mutateFiles: { "b.mjs": "export const b = 2;\n" }, resultText: "b" };
        }
        return { status: "ok", mutateFiles: { "single.mjs": "export const s = 1;\n" }, resultText: "s" };
      },
    });
    setMockScenario(Array.from({ length: 20 }, () => handler));

    const started = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 31, github: fakeGh, offline: true });
    const approved = await approveSpec({ guildRoot, questId: started.questId, github: fakeGh, offline: true });
    assert.equal(approved.ok, true);
    assert.equal(wavePlanned, true);
    assert.equal(fs.existsSync(approved.state.worktree.path), true);

    // cleanupQuestWorktrees with excludePaths does not remove the persistent quest worktree
    const orphanWaveDir = path.join(
      guildRoot,
      ".runtime",
      "wt",
      `${computeStringSha256(started.questId).slice(0, 8)}-orphan`
    );
    fs.mkdirSync(orphanWaveDir, { recursive: true });
    const cleaned = await cleanupQuestWorktrees(guildRoot, repoDir, started.questId, { guildRoot }, {
      excludePaths: [approved.state.worktree.path],
      repoSlug,
    });
    assert.equal(cleaned.removed.length, 1);
    assert.equal(fs.existsSync(orphanWaveDir), false);
    assert.equal(fs.existsSync(approved.state.worktree.path), true);

    // Simulate crash in GAUNTLET with deleted worktree directory -> resumeQuest prunes and re-attaches
    const stateObj = readState(started.questDir);
    stateObj.state = "GAUNTLET";
    stateObj.lastCheckpointSha = stateObj.publishing.squashedSha;
    fs.writeFileSync(path.join(started.questDir, "state.json"), JSON.stringify(stateObj, null, 2), "utf8");
    fs.rmSync(approved.state.worktree.path, { recursive: true, force: true });
    assert.equal(fs.existsSync(approved.state.worktree.path), false);

    const resumed = await resumeQuest({ guildRoot, questId: started.questId, github: fakeGh, offline: true });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(fs.existsSync(resumed.state.worktree.path), true);

    // Abort in AWAITING_PR_APPROVAL tears down worktree and leaves primary repoDir untouched
    const aborted = await abortQuest({ guildRoot, questId: started.questId, toBase: true });
    assert.equal(aborted.state.state, "ABORTED");
    assert.equal(fs.existsSync(resumed.state.worktree.path), false);
    assert.equal(readWorktreeLease(guildRoot, repoSlug, started.questId), null);
    assert.equal(await getCurrentBranch(repoDir, { guildRoot }), "main");

    // approveSpec with --no-worktree acquires repo-wide .proc.lock before touching mainRepoPath
    const startedOverride = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 32,
      github: fakeGh,
      offline: true,
    });
    const repoLock = await acquireProcessLock(guildRoot, repoSlug, repoDir, "other-in-place-quest");
    try {
      await assert.rejects(
        () =>
          approveSpec({
            guildRoot,
            questId: startedOverride.questId,
            worktree: false,
            github: fakeGh,
            offline: true,
          }),
        (err) => err.code === "LOCK_HELD"
      );
    } finally {
      repoLock.release();
    }
  });

  it("allows guild bard on a completed worktree quest while a sibling worktree quest holds a live lock, and verifies guild doctor worktree checks", async () => {
    const { repoDir, guildRoot, repoSlug } = setupWorktreeTestEnv({
      manifestOverrides: {
        worktree: {
          enabled: true,
          cleanupOn: "pr_opened",
          maxSlots: 4,
          dockerCompose: {
            enabled: true,
            files: ["docker-compose.yml"],
            servicePorts: { db: [{ baseHostPort: 5432, containerPort: 5432 }] },
            startupCmd: ["docker", "compose", "up", "-d", "db"],
          },
        },
        gauntlet: {
          preflightCmd: ["docker", "compose", "exec", "-T", "db", "pg_isready"],
          commands: [{ name: "test", cmd: [process.execPath, "-e", "process.exit(0)"], required: true }],
        },
      },
    });

    const fakeGh = makeMultiIssueFakeGithub({
      41: {
        number: 41,
        title: "Bard Target Quest",
        body: "Run bard concurrently",
        labels: ["enhancement"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/41",
      },
      42: {
        number: 42,
        title: "Sibling Active Quest",
        body: "Holds live lock",
        labels: ["enhancement"],
        state: "OPEN",
        url: "https://github.com/example/sample-repo/issues/42",
      },
    });

    setMockScenario(Array.from({ length: 15 }, () => makeDynamicMockHandler()));
    const q1 = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 41, github: fakeGh, offline: true });
    const q2 = await startQuest({ guildRoot, repoArg: repoSlug, issueNumber: 42, github: fakeGh, offline: true });

    // Transition q1 to COMPLETED so guild bard is permitted to chronicle it
    const q1State = readState(q1.questDir);
    q1State.state = "COMPLETED";
    writeState(q1.questDir, q1State);

    // Hold a live per-quest lock on sibling quest q2
    const siblingLock = await acquireQuestProcessLock(q2.questDir, {
      repoSlug,
      canonicalRepoPath: repoDir,
      questId: q2.questId,
    });
    try {
      let bardOut = "";
      const bardRes = await runBardCommand({
        guildRoot,
        positionals: ["bard", q1.questId],
        values: { lang: "en", "no-anim": true },
        stdout: { write: (s) => { bardOut += s; } },
        stderr: { write: () => {} },
      });
      assert.equal(bardRes.exitCode, 0);
      assert.ok(bardOut.includes("Bard draft written:"));
    } finally {
      siblingLock.release();
    }

    // Dirty primary repoDir + worktree mode + docker compose >= 2.24.0 + deferred preflight -> doctor PASS
    fs.writeFileSync(path.join(repoDir, "DIRTY_OK.txt"), "dirty\n", "utf8");
    const doctorRes = await runDoctorCommand({
      guildRoot,
      values: { repo: repoSlug, "no-anim": true },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      github: fakeGh,
      spawnFn: async ({ command, args }) => {
        if (command === "git" && args[0] === "--version") {
          return { exitCode: 0, timedOut: false, stdoutText: "git version 2.45.0\n", stderrText: "" };
        }
        if (command === "docker" && args[0] === "info") {
          return { exitCode: 0, timedOut: false, stdoutText: "26.1.0\n", stderrText: "" };
        }
        if (command === "docker" && args[0] === "compose" && args[1] === "version") {
          return { exitCode: 0, timedOut: false, stdoutText: "2.27.1\n", stderrText: "" };
        }
        return { exitCode: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(doctorRes.ok, true);
    const treeCheck = doctorRes.checks.find((c) => c.name === "repo working tree");
    assert.equal(treeCheck?.ok, true);
    assert.ok(treeCheck?.details.includes("allowed in worktree mode"));
    const composeCheck = doctorRes.checks.find((c) => c.name === "docker compose");
    assert.equal(composeCheck?.ok, true);
    assert.ok(composeCheck?.details.includes("2.24.0"));
    const preflightCheck = doctorRes.checks.find((c) => c.name === "gauntlet preflight");
    assert.equal(preflightCheck?.ok, true);
    assert.ok(preflightCheck?.details.includes("Deferred to per-worktree startupCmd"));

    // Old docker compose (< 2.24.0 when servicePorts is configured) fails doctor check
    const oldComposeDoctor = await runDoctorCommand({
      guildRoot,
      values: { repo: repoSlug, "no-anim": true },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      github: fakeGh,
      spawnFn: async ({ command, args }) => {
        if (command === "git" && args[0] === "--version") {
          return { exitCode: 0, timedOut: false, stdoutText: "git version 2.45.0\n", stderrText: "" };
        }
        if (command === "docker" && args[0] === "info") {
          return { exitCode: 0, timedOut: false, stdoutText: "26.1.0\n", stderrText: "" };
        }
        if (command === "docker" && args[0] === "compose" && args[1] === "version") {
          return { exitCode: 0, timedOut: false, stdoutText: "2.20.0\n", stderrText: "" };
        }
        return { exitCode: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(oldComposeDoctor.ok, false);
    assert.equal(oldComposeDoctor.checks.find((c) => c.name === "docker compose")?.ok, false);
  });
});
