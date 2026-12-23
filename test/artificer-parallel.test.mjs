import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { createSignalHandler, parseGuildCliArgs } from "../bin/guild.mjs";
import { runQuestCommand } from "../src/commands/quest.mjs";
import { createCheckpointCommit, createWorktree, getHeadSha, listWorktrees } from "../src/core/git.mjs";
import { readEvents, readState } from "../src/core/store.mjs";
import {
  abortQuest,
  approveSpec,
  cleanupQuestWorktrees,
  resumeQuest,
  startQuest,
} from "../src/fsm/engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-parallel-test-") {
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

function makeTestCmd(jsCode) {
  return [process.execPath, "-e", jsCode];
}

function makeFakeGithub(issueOverrides = {}) {
  const comments = [];
  const prs = [];
  const issue = {
    number: 22,
    title: "Support parallel wave-based Artificer execution",
    body: "Implement parallel wave execution with disjoint file ownership.",
    labels: ["enhancement"],
    state: "OPEN",
    url: "https://github.com/acme/sample-repo/issues/22",
    ...issueOverrides,
  };

  return {
    comments,
    prs,
    async checkAuth() {
      return { ok: true, details: "mock authenticated" };
    },
    async listOpenIssues() {
      return [issue];
    },
    async viewIssue() {
      return { ...issue };
    },
    async commentOnIssue({ issueNumber, bodyFile }) {
      const body = fs.readFileSync(bodyFile, "utf8");
      comments.push({ issueNumber, body });
      return { url: `https://github.com/acme/sample-repo/issues/${issueNumber}#issuecomment-${comments.length}` };
    },
    async findOpenPullRequest() {
      return null;
    },
    async createPullRequest({ base, head, title, bodyFile }) {
      const body = fs.readFileSync(bodyFile, "utf8");
      const pr = {
        number: 101,
        url: "https://github.com/acme/sample-repo/pull/101",
        state: "OPEN",
        base,
        head,
        title,
        body,
      };
      prs.push(pr);
      return pr;
    },
    async viewPullRequestState() {
      return { state: "OPEN" };
    },
  };
}

function setupParallelEnv({
  repoSlug = "sample-repo",
  manifestOverrides = {},
  localConfigOverrides = {},
  gauntletCode = "import('./test/app.test.mjs');",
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
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n*.log\n", "utf8");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "index.mjs"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "test", "app.test.mjs"),
    'import { version } from "../src/index.mjs";\nif (version < 1) process.exit(1);\n',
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
    contextFiles: ["README.md"],
    protectedPaths: [".github/workflows/**", "Makefile", "**/Dockerfile*"],
    testFilePatterns: ["test/**", "*.test.*"],
    retryLimits: {
      spec: 3,
      illusionist: 2,
      gauntlet: 2,
      paladin: 2,
      maxArtificerAttempts: 4,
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
    artificerParallel: {
      enabled: true,
      maxWorkers: 2,
      maxPlanRetries: 2,
      plannerTimeoutSec: 30,
      workerTimeoutSec: 30,
      fallbackToSingle: true,
    },
    gauntlet: {
      commands: [
        {
          name: "test",
          cmd: makeTestCmd(gauntletCode),
          required: true,
        },
      ],
    },
    ...manifestOverrides,
  };

  fs.mkdirSync(path.join(guildRoot, "repos"), { recursive: true });
  fs.writeFileSync(
    path.join(guildRoot, "repos", `${repoSlug}.json`),
    JSON.stringify(manifest, null, 2),
    "utf8"
  );

  const localConfig = {
    schemaVersion: 1,
    defaultAdapter: "mock",
    model: "local-default-model",
    effort: "medium",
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
    JSON.stringify(localConfig, null, 2),
    "utf8"
  );

  return { root, bareDir, repoDir, guildRoot, repoSlug };
}

function makeThreeWavePlan() {
  return {
    mode: "waves",
    rationale: "Split contracts, 3 disjoint parallel modules, and final integration wiring.",
    waves: [
      {
        index: 1,
        name: "foundation",
        kind: "foundation",
        tasks: [
          {
            id: "contracts",
            title: "Create shared contracts",
            instructions: "Create src/contracts.mjs",
            ownedPaths: ["src/contracts.mjs"],
            workerProfile: "default",
          },
        ],
      },
      {
        index: 2,
        name: "parallel-modules",
        kind: "parallel",
        tasks: [
          {
            id: "mod-a",
            title: "Create module A",
            instructions: "Create src/mod-a.mjs",
            ownedPaths: ["src/mod-a.mjs"],
            workerProfile: "leaf",
          },
          {
            id: "mod-b",
            title: "Create module B",
            instructions: "Create src/mod-b.mjs",
            ownedPaths: ["src/mod-b.mjs"],
            workerProfile: "leaf",
          },
          {
            id: "mod-c",
            title: "Create module C",
            instructions: "Create src/mod-c.mjs",
            ownedPaths: ["src/mod-c.mjs"],
            workerProfile: "leaf",
          },
        ],
      },
      {
        index: 3,
        name: "integration",
        kind: "integration",
        tasks: [
          {
            id: "wire-index",
            title: "Wire modules in index",
            instructions: "Update src/index.mjs",
            ownedPaths: ["src/index.mjs"],
            workerProfile: "default",
          },
        ],
      },
    ],
  };
}

async function startToCheckpoint1({ guildRoot, repoSlug, github, extraStartOpts = {} }) {
  setMockScenario([
    { resultText: "# Draft Spec\n\nDetailed specification draft with enough characters for validation." },
    { resultText: "# Goldfish Combined\n\n- [NIT] Looks clean and ready for synthesis with plenty of detail." },
    { resultText: "# Final Spec\n\nApproved specification ready for parallel wave-based Artificer implementation." },
  ]);
  const res = await startQuest({
    guildRoot,
    repoArg: repoSlug,
    issueNumber: 22,
    github,
    offline: true,
    ...extraStartOpts,
  });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.state.state, "AWAITING_SPEC_APPROVAL");
  return res;
}

describe("parallel wave-based Artificer execution", () => {
  it("executes foundation -> bounded parallel (maxWorkers=2) -> integration -> consolidated patch -> gauntlet -> squash -> PR", async () => {
    const { guildRoot, repoDir, repoSlug } = setupParallelEnv({
      localConfigOverrides: {
        model: "local-default",
        effort: "medium",
        roleOverrides: {
          sage: { model: "sage-model", effort: "high" },
          artificerPlanner: { model: "planner-model", effort: "high" },
          artificerWorker: { model: "worker-fast", effort: "low" },
          artificer: { model: "artificer-base", effort: "high" },
        },
      },
      gauntletCode:
        'import("./src/index.mjs").then((m) => { if (m.total !== 6) process.exit(1); }).catch((e) => { console.error(e); process.exit(1); });',
    });
    const github = makeFakeGithub();
    const recordedRequests = [];

    // Capture Sage role override during startQuest too
    setMockScenario([
      (req) => {
        recordedRequests.push({ role: req.role, model: req.model, effort: req.effort, step: req.step });
        return { resultText: "# Draft Spec\n\nDetailed specification draft with enough characters for validation." };
      },
      (req) => {
        recordedRequests.push({ role: req.role, model: req.model, effort: req.effort, step: req.step });
        return { resultText: "# Goldfish Combined\n\n- [NIT] Looks clean and ready for synthesis with plenty of detail." };
      },
      (req) => {
        recordedRequests.push({ role: req.role, model: req.model, effort: req.effort, step: req.step });
        return { resultText: "# Final Spec\n\nApproved specification ready for parallel wave-based Artificer implementation." };
      },
    ]);

    const started = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 22,
      github,
      offline: true,
    });
    assert.equal(started.ok, true);
    const sageReqs = recordedRequests.filter((r) => r.role === "sage");
    assert.ok(sageReqs.length >= 2);
    assert.equal(sageReqs[0].model, "sage-model");
    assert.equal(sageReqs[0].effort, "high");

    // Track concurrency in Wave 2 (3 tasks, maxWorkers=2 -> peak must be exactly 2)
    let inFlightWave2 = 0;
    let peakWave2 = 0;
    let wave2EnteredCount = 0;
    let releaseWave2Barrier;
    const wave2BarrierPromise = new Promise((resolve) => {
      releaseWave2Barrier = resolve;
    });
    const artificerReqs = [];

    const routeArtificer = async (req) => {
      artificerReqs.push({
        role: req.role,
        permissionMode: req.permissionMode,
        cwd: req.cwd,
        logPrefix: req.logPrefix,
        model: req.model,
        effort: req.effort,
        step: req.step,
      });

      if (req.step === "artificer-plan-1") {
        return { structuredOutput: makeThreeWavePlan() };
      }
      if (req.step === "artificer-a1-w1-contracts") {
        return {
          mutateFiles: { "src/contracts.mjs": "export const BASE = 0;\n" },
          resultText: "Created shared contracts.",
        };
      }
      if (req.step.startsWith("artificer-a1-w2-")) {
        inFlightWave2 += 1;
        wave2EnteredCount += 1;
        peakWave2 = Math.max(peakWave2, inFlightWave2);
        if (wave2EnteredCount === 1) {
          // Wait deterministically for the 2nd concurrent slot regardless of Windows git worktree startup jitter
          let safetyTimer;
          await Promise.race([
            wave2BarrierPromise,
            new Promise((r) => {
              safetyTimer = setTimeout(r, 10000);
            }),
          ]);
          clearTimeout(safetyTimer);
        } else if (wave2EnteredCount === 2) {
          // Hold briefly while both slots are active so an uncapped 3rd worker would raise peakWave2 to 3
          await new Promise((r) => {
            setTimeout(r, 100);
          });
          releaseWave2Barrier();
        } else {
          await new Promise((r) => {
            setTimeout(r, 20);
          });
        }
        inFlightWave2 -= 1;

        if (req.step.endsWith("-mod-a")) {
          // Verify Wave 1 file exists on disk in worker worktree
          assert.equal(fs.existsSync(path.join(req.cwd, "src/contracts.mjs")), true);
          return {
            mutateFiles: { "src/mod-a.mjs": "export const A = 1;\n" },
            resultText: "Built mod A.",
          };
        }
        if (req.step.endsWith("-mod-b")) {
          return {
            mutateFiles: { "src/mod-b.mjs": "export const B = 2;\n" },
            resultText: "Built mod B.",
          };
        }
        if (req.step.endsWith("-mod-c")) {
          return {
            mutateFiles: { "src/mod-c.mjs": "export const C = 3;\n" },
            resultText: "Built mod C.",
          };
        }
      }
      if (req.step === "artificer-a1-w3-wire-index") {
        assert.equal(fs.existsSync(path.join(req.cwd, "src/mod-a.mjs")), true);
        assert.equal(fs.existsSync(path.join(req.cwd, "src/mod-b.mjs")), true);
        assert.equal(fs.existsSync(path.join(req.cwd, "src/mod-c.mjs")), true);
        return {
          mutateFiles: {
            "src/index.mjs":
              'import { A } from "./mod-a.mjs";\nimport { B } from "./mod-b.mjs";\nimport { C } from "./mod-c.mjs";\nexport const version = 2;\nexport const total = A + B + C;\n',
          },
          resultText: "Wired index.",
        };
      }
      throw new Error(`Unexpected mock step: ${req.step}`);
    };

    // 1 planner + 1 foundation + 3 parallel + 1 integration = 6 calls
    setMockScenario(Array.from({ length: 6 }, () => routeArtificer));

    const approved = await approveSpec({
      guildRoot,
      questId: started.questId,
      github,
      offline: false,
      workerModel: "cli-leaf-model",
      workerEffort: "minimal",
    });

    assert.equal(approved.ok, true, approved.reason);
    assert.equal(approved.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(approved.pr.number, 101);
    assert.equal(peakWave2, 2, `Expected peak Wave 2 concurrency to be capped at 2, got ${peakWave2}`);

    // Verify adapter contract and per-role/per-worker overrides
    const plannerReq = artificerReqs.find((r) => r.step === "artificer-plan-1");
    assert.equal(plannerReq.permissionMode, "read_only");
    assert.equal(plannerReq.model, "planner-model");
    assert.equal(plannerReq.effort, "high");

    const wave1Req = artificerReqs.find((r) => r.step === "artificer-a1-w1-contracts");
    assert.equal(wave1Req.role, "artificer");
    assert.equal(wave1Req.permissionMode, "workspace_write");
    assert.equal(wave1Req.model, "artificer-base");
    assert.equal(wave1Req.effort, "high");

    const wave2Reqs = artificerReqs.filter((r) => r.step.startsWith("artificer-a1-w2-"));
    assert.equal(wave2Reqs.length, 3);
    assert.equal(new Set(wave2Reqs.map((r) => r.cwd)).size, 3);
    assert.equal(new Set(wave2Reqs.map((r) => r.logPrefix)).size, 3);
    for (const r of wave2Reqs) {
      assert.equal(r.role, "artificer");
      assert.equal(r.permissionMode, "workspace_write");
      assert.equal(r.model, "cli-leaf-model");
      assert.equal(r.effort, "minimal");
    }

    // Verify consolidated attempt-1.patch + wave patches + wave plan exist
    const attemptPatch = fs.readFileSync(
      path.join(started.questDir, "artifacts/attempt-1.patch"),
      "utf8"
    );
    assert.ok(attemptPatch.includes("src/contracts.mjs"));
    assert.ok(attemptPatch.includes("src/mod-a.mjs"));
    assert.ok(attemptPatch.includes("src/mod-b.mjs"));
    assert.ok(attemptPatch.includes("src/mod-c.mjs"));
    assert.ok(attemptPatch.includes("src/index.mjs"));
    assert.equal(fs.existsSync(path.join(started.questDir, "artifacts/wave-plan-1.json")), true);
    assert.equal(fs.existsSync(path.join(started.questDir, "artifacts/attempt-1-wave-1.patch")), true);
    assert.equal(fs.existsSync(path.join(started.questDir, "artifacts/attempt-1-wave-2.patch")), true);
    assert.equal(fs.existsSync(path.join(started.questDir, "artifacts/attempt-1-wave-3.patch")), true);

    // Verify chronicle contains wave events and strictly monotonic seq
    const events = readEvents(started.questDir);
    assert.ok(events.some((e) => e.eventType === "wave_plan_ready"));
    assert.ok(events.some((e) => e.eventType === "wave_started"));
    assert.ok(events.some((e) => e.eventType === "worker_completed"));
    assert.ok(events.some((e) => e.eventType === "wave_checkpointed"));
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: events.length }, (_, i) => i + 1)
    );

    // Verify final branch squashed cleanly to 1 commit over baseSha and zero leftover worktrees
    const commitCount = rawGit(repoDir, [
      "rev-list",
      "--count",
      `${approved.state.baseSha}..HEAD`,
    ]);
    assert.equal(commitCount, "1");
    const worktrees = await listWorktrees(repoDir, { guildRoot });
    assert.equal(worktrees.length, 1);

    // Verify Artificer issue comment mentions parallel waves
    const artComment = github.comments.find((c) => c.body.includes("Artificer — Forge Attempt #1"));
    assert.ok(artComment);
    assert.ok(artComment.body.includes("Parallel waves (3 wave(s), 5 worker(s))"));
  });

  it("falls back cleanly to single-Artificer mode when planner returns single or exhausts retries", async () => {
    // Sub-case 1: Planner returns mode: "single"
    const env1 = setupParallelEnv();
    const gh1 = makeFakeGithub();
    const s1 = await startToCheckpoint1({ guildRoot: env1.guildRoot, repoSlug: env1.repoSlug, github: gh1 });

    setMockScenario([
      { structuredOutput: { mode: "single", rationale: "Only 1 file touched.", waves: [] } },
      { mutateFiles: { "src/index.mjs": "export const version = 2;\n" }, resultText: "Updated index." },
    ]);
    const r1 = await approveSpec({ guildRoot: env1.guildRoot, questId: s1.questId, github: gh1, offline: false });
    assert.equal(r1.ok, true, r1.reason);
    const e1 = readEvents(s1.questDir);
    assert.equal(e1.filter((e) => e.eventType === "attempt_started").length, 1);
    assert.ok(e1.some((e) => e.eventType === "wave_plan_ready" && e.status === "single"));

    // Sub-case 2: Planner fails validation past maxPlanRetries -> fallbackToSingle: true
    const env2 = setupParallelEnv({
      manifestOverrides: {
        artificerParallel: { enabled: true, maxWorkers: 2, maxPlanRetries: 1, fallbackToSingle: true },
      },
    });
    const gh2 = makeFakeGithub();
    const s2 = await startToCheckpoint1({ guildRoot: env2.guildRoot, repoSlug: env2.repoSlug, github: gh2 });

    setMockScenario([
      { structuredOutput: { mode: "waves", rationale: "Invalid", waves: [] } },
      { structuredOutput: { mode: "waves", rationale: "Still invalid", waves: [] } },
      { mutateFiles: { "src/index.mjs": "export const version = 3;\n" }, resultText: "Fallback single edit." },
    ]);
    const r2 = await approveSpec({ guildRoot: env2.guildRoot, questId: s2.questId, github: gh2, offline: false });
    assert.equal(r2.ok, true, r2.reason);
    const e2 = readEvents(s2.questDir);
    assert.equal(e2.filter((e) => e.eventType === "attempt_started").length, 1);
    assert.ok(e2.some((e) => e.eventType === "wave_plan_ready" && e.status === "fallback"));
  });

  it("enforces OWNED_PATH_VIOLATION, PROTECTED_PATH_VIOLATION, SECRET_FILE_VIOLATION, UNAUTHORIZED_COMMIT, and parallel ZERO_DIFF with guaranteed worktree cleanup", async () => {
    const cases = [
      {
        name: "OWNED_PATH_VIOLATION",
        workerStep: { mutateFiles: { "README.md": "# Out of scope\n" } },
        expectedText: "OWNED_PATH_VIOLATION",
      },
      {
        name: "PROTECTED_PATH_VIOLATION",
        workerStep: { mutateFiles: { "src/Dockerfile": "FROM alpine\n" } },
        expectedText: "PROTECTED_PATH_VIOLATION",
      },
      {
        name: "SECRET_FILE_VIOLATION",
        workerStep: { createEnvFile: true },
        expectedText: "SECRET_FILE_VIOLATION",
      },
      {
        name: "UNAUTHORIZED_COMMIT",
        workerStep: {
          mutateFiles: { "src/mod-a.mjs": "export const A = 1;\n" },
          createGitCommit: "unauthorized",
        },
        expectedText: "UNAUTHORIZED_COMMIT",
      },
      {
        name: "ZERO_DIFF",
        workerStep: { resultText: "Did nothing." },
        expectedText: "ZERO_DIFF",
      },
    ];

    for (const tc of cases) {
      const { guildRoot, repoDir, repoSlug } = setupParallelEnv();
      const github = makeFakeGithub();
      const started = await startToCheckpoint1({ guildRoot, repoSlug, github });
      const baseHead = await getHeadSha(repoDir, { guildRoot });

      const singleWavePlan = {
        mode: "waves",
        rationale: `Test ${tc.name}`,
        waves: [
          {
            index: 1,
            name: "w1",
            kind: "parallel",
            tasks: [
              {
                id: "task-a",
                title: "Task A",
                instructions: "Edit src/mod-a.mjs",
                ownedPaths: ["src/**"],
                workerProfile: "leaf",
              },
            ],
          },
        ],
      };

      setMockScenario([{ structuredOutput: singleWavePlan }, tc.workerStep]);

      const res = await approveSpec({
        guildRoot,
        questId: started.questId,
        github,
        offline: true,
      });

      assert.equal(res.ok, false, `${tc.name} should fail`);
      assert.equal(res.state.state, "BLOCKED_DM", `${tc.name} should block`);
      assert.ok(
        res.reason.includes(tc.expectedText),
        `${tc.name} reason "${res.reason}" should include "${tc.expectedText}"`
      );
      assert.equal(
        res.state.retryCounts.artificerAttempts,
        0,
        `${tc.name} should not increment artificerAttempts`
      );
      assert.equal(await getHeadSha(repoDir, { guildRoot }), baseHead, "repoPath HEAD untouched");
      assert.equal(rawGit(repoDir, ["status", "--porcelain"]), "", "repoPath working tree untouched");
      assert.equal((await listWorktrees(repoDir, { guildRoot })).length, 1, "worktree cleaned up");
    }
  });

  it("aborts sibling workers promptly via AbortSignal on worker failure (active fail-fast)", async () => {
    const { guildRoot, repoDir, repoSlug } = setupParallelEnv();
    const github = makeFakeGithub();
    const started = await startToCheckpoint1({ guildRoot, repoSlug, github });

    const plan = {
      mode: "waves",
      rationale: "Fail-fast test",
      waves: [
        {
          index: 1,
          name: "parallel",
          kind: "parallel",
          tasks: [
            { id: "fast-fail", title: "Fail fast", instructions: "Fail", ownedPaths: ["src/a.mjs"] },
            { id: "slow-sib", title: "Slow sibling", instructions: "Wait", ownedPaths: ["src/b.mjs"] },
            { id: "queued-sib", title: "Queued", instructions: "Should not run", ownedPaths: ["src/c.mjs"] },
          ],
        },
      ],
    };

    let siblingAborted = false;
    let slowSibTimedOut = false;
    let queuedStarted = false;
    let failTriggeredAt = 0;
    let abortReceivedAt = 0;
    let markSlowSibInFlight;
    const slowSibInFlightPromise = new Promise((resolve) => {
      markSlowSibInFlight = resolve;
    });

    const router = async (req) => {
      if (req.step === "artificer-plan-1") {
        return { structuredOutput: plan };
      }
      if (req.step.endsWith("-fast-fail")) {
        // Wait deterministically until slow-sib is in-flight so fail-fast always tests aborting an active sibling
        let waitTimer;
        await Promise.race([
          slowSibInFlightPromise,
          new Promise((r) => {
            waitTimer = setTimeout(r, 10000);
          }),
        ]);
        clearTimeout(waitTimer);
        failTriggeredAt = Date.now();
        return { status: "crash", error: "Simulated worker crash" };
      }
      if (req.step.endsWith("-slow-sib")) {
        await new Promise((resolve) => {
          if (req.signal?.aborted) {
            siblingAborted = true;
            abortReceivedAt = Date.now();
            markSlowSibInFlight();
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            slowSibTimedOut = true;
            resolve();
          }, 15000);
          req.signal?.addEventListener(
            "abort",
            () => {
              siblingAborted = true;
              abortReceivedAt = Date.now();
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
          markSlowSibInFlight();
        });
        return { mutateFiles: { "src/b.mjs": "should not apply\n" } };
      }
      if (req.step.endsWith("-queued-sib")) {
        queuedStarted = true;
        return { mutateFiles: { "src/c.mjs": "should not run\n" } };
      }
      throw new Error(`Unexpected step ${req.step}`);
    };

    setMockScenario([router, router, router, router]);

    const res = await approveSpec({
      guildRoot,
      questId: started.questId,
      github,
      offline: true,
    });
    const postFailElapsed = Date.now() - failTriggeredAt;
    const abortLatencyMs = abortReceivedAt - failTriggeredAt;

    assert.equal(res.ok, false);
    assert.equal(res.state.state, "BLOCKED_DM");
    assert.equal(siblingAborted, true, "In-flight sibling worker must receive AbortSignal abort");
    assert.equal(slowSibTimedOut, false, "In-flight sibling worker must abort instead of timing out");
    assert.equal(queuedStarted, false, "Queued third worker must never start after fail-fast abort");
    assert.ok(
      abortLatencyMs < 2000,
      `AbortSignal should propagate promptly to sibling worker, took ${abortLatencyMs}ms`
    );
    assert.ok(
      postFailElapsed < 10000,
      `Fail-fast teardown should complete well before the 15s sibling sleep, took ${postFailElapsed}ms`
    );
    assert.equal((await listWorktrees(repoDir, { guildRoot })).length, 1);
  });

  it("resumes cleanly from Wave 2 after PAUSED_QUOTA without leaking quota text into feedback", async () => {
    const { guildRoot, repoSlug } = setupParallelEnv({
      gauntletCode:
        'import("./src/index.mjs").then((m) => { if (m.total !== 6) process.exit(1); }).catch((e) => { console.error(e); process.exit(1); });',
    });
    const github = makeFakeGithub();
    const started = await startToCheckpoint1({ guildRoot, repoSlug, github });

    const plan = makeThreeWavePlan();
    let wave1Runs = 0;

    // First run: Wave 1 succeeds, Wave 2 hits quota_exhausted
    const firstRunRouter = async (req) => {
      if (req.step === "artificer-plan-1") return { structuredOutput: plan };
      if (req.step === "artificer-a1-w1-contracts") {
        wave1Runs += 1;
        return { mutateFiles: { "src/contracts.mjs": "export const BASE = 0;\n" } };
      }
      if (req.step.startsWith("artificer-a1-w2-")) {
        return { status: "quota_exhausted", error: "QUOTA_EXCEEDED_SECRET_MSG" };
      }
      throw new Error(`Unexpected step ${req.step}`);
    };
    setMockScenario([firstRunRouter, firstRunRouter, firstRunRouter, firstRunRouter]);

    const paused = await approveSpec({
      guildRoot,
      questId: started.questId,
      github,
      offline: false,
    });
    assert.equal(paused.ok, false);
    assert.equal(paused.state.state, "PAUSED_QUOTA");
    assert.equal(wave1Runs, 1);
    assert.equal(paused.state.artificer.activeAttempt, 1);
    assert.equal(paused.state.artificer.waves["1"].status, "completed");

    // Resume: Wave 1 must be skipped, Wave 2 prompt must NOT contain quota error text
    let sawQuotaTextInPrompt = false;
    const resumeRouter = async (req) => {
      const promptContent = fs.readFileSync(req.promptFile, "utf8");
      if (promptContent.includes("QUOTA_EXCEEDED_SECRET_MSG")) {
        sawQuotaTextInPrompt = true;
      }
      if (req.step === "artificer-a1-w1-contracts") {
        wave1Runs += 1;
        throw new Error("Wave 1 should have been skipped on resume");
      }
      if (req.step.endsWith("-mod-a")) return { mutateFiles: { "src/mod-a.mjs": "export const A = 1;\n" } };
      if (req.step.endsWith("-mod-b")) return { mutateFiles: { "src/mod-b.mjs": "export const B = 2;\n" } };
      if (req.step.endsWith("-mod-c")) return { mutateFiles: { "src/mod-c.mjs": "export const C = 3;\n" } };
      if (req.step === "artificer-a1-w3-wire-index") {
        return {
          mutateFiles: {
            "src/index.mjs":
              'import { A } from "./mod-a.mjs";\nimport { B } from "./mod-b.mjs";\nimport { C } from "./mod-c.mjs";\nexport const version = 2;\nexport const total = A + B + C;\n',
          },
        };
      }
      throw new Error(`Unexpected resume step ${req.step}`);
    };
    setMockScenario([resumeRouter, resumeRouter, resumeRouter, resumeRouter]);

    const resumed = await resumeQuest({
      guildRoot,
      questId: started.questId,
      github,
      offline: false,
    });
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(wave1Runs, 1, "Wave 1 must not re-run on resume");
    assert.equal(sawQuotaTextInPrompt, false, "Quota error text must not leak into worker feedback");
  });

  it("supports --no-parallel single-Artificer continuation after Wave 1 (including zero extra diff)", async () => {
    const { guildRoot, repoSlug } = setupParallelEnv();
    const github = makeFakeGithub();
    const started = await startToCheckpoint1({ guildRoot, repoSlug, github });

    const plan = {
      mode: "waves",
      rationale: "Two waves",
      waves: [
        {
          index: 1,
          name: "foundation",
          kind: "foundation",
          tasks: [{ id: "w1", title: "W1", instructions: "Edit index", ownedPaths: ["src/index.mjs"] }],
        },
        {
          index: 2,
          name: "parallel",
          kind: "parallel",
          tasks: [{ id: "w2", title: "W2", instructions: "Extra", ownedPaths: ["src/extra.mjs"] }],
        },
      ],
    };

    setMockScenario([
      { structuredOutput: plan },
      { mutateFiles: { "src/index.mjs": "export const version = 9;\n" } },
      { status: "quota_exhausted", error: "Quota pause in wave 2" },
    ]);

    const paused = await approveSpec({ guildRoot, questId: started.questId, github, offline: false });
    assert.equal(paused.state.state, "PAUSED_QUOTA");

    // Resume with parallel: false (--no-parallel) and produce zero additional diff
    setMockScenario([{ resultText: "Wave 1 already finished all required edits." }]);

    const continued = await resumeQuest({
      guildRoot,
      questId: started.questId,
      parallel: false,
      github,
      offline: false,
    });
    assert.equal(continued.ok, true, continued.reason);
    assert.equal(continued.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(continued.state.artificer.activeAttempt, null);
    assert.equal(continued.state.artificer.lastCompletedAttempt.mode, "waves+single-continuation");

    const consolidated = fs.readFileSync(
      path.join(started.questDir, "artifacts/attempt-1.patch"),
      "utf8"
    );
    assert.ok(consolidated.includes("export const version = 9;"));
  });

  it("adopts unpersisted wave checkpoint commit on hard crash recovery during resumeQuest", async () => {
    const { guildRoot, repoDir, repoSlug } = setupParallelEnv();
    const github = makeFakeGithub();
    const started = await startToCheckpoint1({ guildRoot, repoSlug, github });

    const plan = {
      mode: "waves",
      rationale: "Crash adoption test",
      waves: [
        {
          index: 1,
          name: "foundation",
          kind: "foundation",
          tasks: [{ id: "w1", title: "W1", instructions: "Write a", ownedPaths: ["src/a.mjs"] }],
        },
        {
          index: 2,
          name: "integration",
          kind: "integration",
          tasks: [{ id: "w2", title: "W2", instructions: "Write index", ownedPaths: ["src/index.mjs"] }],
        },
      ],
    };

    // Pause in Wave 1 before commit to set up branch, lease, and wave-plan-1.json
    setMockScenario([
      { structuredOutput: plan },
      { status: "quota_exhausted", error: "Pause before wave 1 commit" },
    ]);
    const paused = await approveSpec({ guildRoot, questId: started.questId, github, offline: false });
    assert.equal(paused.state.state, "PAUSED_QUOTA");

    // Simulate hard crash right AFTER Wave 1 git commit succeeded, BEFORE persistState wrote wave 1 SHA!
    fs.writeFileSync(path.join(repoDir, "src/a.mjs"), "export const A = 42;\n", "utf8");
    const unpersistedPatch = path.join(started.questDir, "artifacts/attempt-1-wave-1.patch");
    const { sha: wave1Sha } = await createCheckpointCommit(repoDir, 1, unpersistedPatch, {
      guildRoot,
      waveNumber: 1,
    });
    // state.json still points to baseSha with wave 1 "running" (never persisted wave1Sha)
    const preCrashState = readState(started.questDir);
    assert.notEqual(preCrashState.lastCheckpointSha, wave1Sha);

    // Resume should adopt wave 1 commit instead of failing with HEAD_MISMATCH, then execute only Wave 2
    setMockScenario([
      {
        mutateFiles: { "src/index.mjs": 'import { A } from "./a.mjs";\nexport const version = A;\n' },
        resultText: "Finished wave 2.",
      },
    ]);

    const resumed = await resumeQuest({
      guildRoot,
      questId: started.questId,
      github,
      offline: false,
    });
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(resumed.state.artificer.waves["1"].checkpointSha, wave1Sha);
    assert.equal(resumed.state.artificer.waves["1"].status, "completed");
  });

  it("cleans up orphaned worktrees on abortQuest and createSignalHandler and validates CLI parallel flags", async () => {
    const { guildRoot, repoDir, repoSlug } = setupParallelEnv();
    const github = makeFakeGithub();
    const started = await startToCheckpoint1({ guildRoot, repoSlug, github });

    // Create a simulated orphaned worktree matching this quest's hash prefix
    const headSha = await getHeadSha(repoDir, { guildRoot });
    const crypto = await import("node:crypto");
    const hash8 = crypto.createHash("sha256").update(started.questId).digest("hex").slice(0, 8);
    const orphanWt = path.join(guildRoot, ".runtime", "wt", `${hash8}-a1-w1-0-orphan`);
    await createWorktree(repoDir, orphanWt, headSha, { guildRoot });
    assert.equal(fs.existsSync(orphanWt), true);

    const aborted = await abortQuest({ guildRoot, questId: started.questId });
    assert.equal(aborted.ok, true);
    assert.equal(fs.existsSync(orphanWt), false, "abortQuest must remove orphaned quest worktrees");
    assert.equal((await listWorktrees(repoDir, { guildRoot })).length, 1);

    // Test createSignalHandler aborts controllers, kills PIDs, and removes tracked worktrees
    const killedPids = [];
    const removedWts = [];
    const controller = new AbortController();
    let exitCode = null;
    const signalContext = {
      activePids: new Set([99999]),
      activeWorktrees: new Map([["/tmp/fake-wt", { repoPath: repoDir, gitOpts: { guildRoot } }]]),
      aborted: false,
      abortControllers: new Set([controller]),
      activeQuestId: null,
      activeQuestDir: null,
      activeState: null,
      releaseLock: null,
      onCleanup: null,
    };
    const handler = createSignalHandler(signalContext, {
      killTree: async (pid) => {
        killedPids.push(pid);
      },
      removeWorktree: async (rp, wt) => {
        removedWts.push({ rp, wt });
        return { removed: true, pruned: true, warning: null };
      },
      cleanupDocker: async () => ({ removed: [] }),
      flushState: () => {},
      exitFn: (code) => {
        exitCode = code;
      },
    });
    await handler();
    assert.equal(signalContext.aborted, true);
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(killedPids, [99999]);
    assert.deepEqual(removedWts, [{ rp: repoDir, wt: "/tmp/fake-wt" }]);
    assert.equal(exitCode, 130);

    // CLI flag parsing & mutual exclusion (--parallel --no-parallel)
    const parsed = parseGuildCliArgs([
      "quest",
      "approve",
      "q-1",
      "--parallel",
      "--max-workers",
      "3",
      "--worker-model",
      "flash",
      "--worker-effort",
      "low",
    ]);
    assert.equal(parsed.values.parallel, true);
    assert.equal(parsed.values["max-workers"], "3");
    assert.equal(parsed.values["worker-model"], "flash");
    assert.equal(parsed.values["worker-effort"], "low");

    let errOut = "";
    const badRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "approve", "q-1"],
      values: { parallel: true, "no-parallel": true },
      stderr: { write: (s) => { errOut += s; } },
      stdout: { write: () => {} },
    });
    assert.equal(badRes.exitCode, 1);
    assert.ok(errOut.includes("Cannot pass both --parallel and --no-parallel"));

    // cleanupQuestWorktrees is idempotent when no worktrees exist
    const cleanRes = await cleanupQuestWorktrees(guildRoot, repoDir, started.questId, { guildRoot });
    assert.deepEqual(cleanRes.removed, []);
  });

  it("records all concurrent parallel worker Gold with zero lost updates and zero double-counting in waves mode", async () => {
    const { guildRoot, repoSlug } = setupParallelEnv({
      gauntletCode:
        'import("./src/index.mjs").then((m) => { if (m.total !== 6) process.exit(1); }).catch((e) => { console.error(e); process.exit(1); });',
    });
    const github = makeFakeGithub();
    const started = await startToCheckpoint1({ guildRoot, repoSlug, github });

    // Barrier ensures Wave 2 workers execute concurrently while writing tokenUsage
    let wave2Entered = 0;
    let releaseBarrier;
    const barrier = new Promise((resolve) => {
      releaseBarrier = resolve;
    });

    const routeWithDistinctUsage = async (req) => {
      if (req.step === "artificer-plan-1") {
        return {
          structuredOutput: makeThreeWavePlan(),
          usage: { inputTokens: 350, outputTokens: 150, totalTokens: 500, estimated: false },
        };
      }
      if (req.step === "artificer-a1-w1-contracts") {
        return {
          mutateFiles: { "src/contracts.mjs": "export const BASE = 0;\n" },
          resultText: "Created contracts.",
          usage: { inputTokens: 800, outputTokens: 300, totalTokens: 1100, estimated: false },
        };
      }
      if (req.step.startsWith("artificer-a1-w2-")) {
        wave2Entered += 1;
        if (wave2Entered === 1) {
          let t;
          await Promise.race([
            barrier,
            new Promise((r) => {
              t = setTimeout(r, 5000);
            }),
          ]);
          clearTimeout(t);
        } else if (wave2Entered === 2) {
          releaseBarrier();
        }
        if (req.step.endsWith("-mod-a")) {
          return {
            mutateFiles: { "src/mod-a.mjs": "export const A = 1;\n" },
            resultText: "Built mod A.",
            usage: { inputTokens: 900, outputTokens: 400, totalTokens: 1300, estimated: false },
          };
        }
        if (req.step.endsWith("-mod-b")) {
          return {
            mutateFiles: { "src/mod-b.mjs": "export const B = 2;\n" },
            resultText: "Built mod B.",
            usage: { inputTokens: 1200, outputTokens: 500, totalTokens: 1700, estimated: false },
          };
        }
        if (req.step.endsWith("-mod-c")) {
          return {
            mutateFiles: { "src/mod-c.mjs": "export const C = 3;\n" },
            resultText: "Built mod C.",
            usage: { inputTokens: 1300, outputTokens: 600, totalTokens: 1900, estimated: false },
          };
        }
      }
      if (req.step === "artificer-a1-w3-wire-index") {
        return {
          mutateFiles: {
            "src/index.mjs":
              'import { A } from "./mod-a.mjs";\nimport { B } from "./mod-b.mjs";\nimport { C } from "./mod-c.mjs";\nexport const version = 2;\nexport const total = A + B + C;\n',
          },
          resultText: "Wired index.",
          usage: { inputTokens: 1600, outputTokens: 700, totalTokens: 2300, estimated: false },
        };
      }
      throw new Error(`Unexpected step: ${req.step}`);
    };

    setMockScenario(Array.from({ length: 6 }, () => routeWithDistinctUsage));

    const approved = await approveSpec({
      guildRoot,
      questId: started.questId,
      github,
      offline: false,
    });
    assert.equal(approved.ok, true, approved.reason);

    const persisted = readState(started.questDir);
    const expectedArtificer = 500 + 1100 + 1300 + 1700 + 1900 + 2300;
    const expectedTotal = 450 + expectedArtificer;

    assert.equal(persisted.tokenUsage.totals.totalTokens, expectedTotal);
    assert.equal(persisted.tokenUsage.totals.calls, 9);
    assert.equal(persisted.tokenUsage.byPersona.artificer.totalTokens, expectedArtificer);
    assert.equal(persisted.tokenUsage.byPersona.artificer.calls, 6);

    const artTasks = persisted.tokenUsage.byPersona.artificer.tasks;
    assert.equal(artTasks["artificer-plan-1"].totalTokens, 500);
    assert.equal(artTasks["artificer-a1-w1-contracts"].totalTokens, 1100);
    assert.equal(artTasks["artificer-a1-w2-mod-a"].totalTokens, 1300);
    assert.equal(artTasks["artificer-a1-w2-mod-b"].totalTokens, 1700);
    assert.equal(artTasks["artificer-a1-w2-mod-c"].totalTokens, 1900);
    assert.equal(artTasks["artificer-a1-w3-wire-index"].totalTokens, 2300);

    // Verify 1-to-1 chronicle reconciliation & zero double-counting on wave/attempt rollups
    const events = readEvents(started.questDir);
    const waveCheckpoints = events.filter((e) => e.eventType === "wave_checkpointed");
    assert.equal(waveCheckpoints.length, 3);
    for (const wc of waveCheckpoints) {
      assert.equal(wc.usage, undefined, "wave_checkpointed rollup must omit usage");
    }
    const attemptCheckpoint = events.find((e) => e.eventType === "attempt_checkpointed");
    assert.ok(attemptCheckpoint);
    assert.equal(attemptCheckpoint.usage, undefined, "waves attempt_checkpointed must omit usage");

    const eventTokenSum = events.reduce((acc, ev) => acc + (ev.usage?.totalTokens ?? 0), 0);
    assert.equal(eventTokenSum, expectedTotal);

    // Artificer comment lists top 5 tasks + (+1 more) and total Gold; PR body has Gold table
    const artComment = github.comments.find((c) => c.body.includes("Artificer — Forge Attempt #1"));
    assert.ok(artComment);
    assert.ok(artComment.body.includes("- **Gold by Task:**"));
    assert.ok(artComment.body.includes("(+1 more)"));
    assert.ok(artComment.body.includes("Gold: 8,800 gold"));

    assert.equal(github.prs.length, 1);
    assert.ok(github.prs[0].body.includes("## Gold & Token Usage"));
    assert.ok(github.prs[0].body.includes("`artificer-a1-w3-wire-index`"));
  });

  it("records only the continuation delta on attempt_checkpointed in waves+single-continuation mode", async () => {
    const { guildRoot, repoSlug } = setupParallelEnv();
    const github = makeFakeGithub();
    const started = await startToCheckpoint1({ guildRoot, repoSlug, github });

    const plan = {
      mode: "waves",
      rationale: "Two waves for continuation accounting test",
      waves: [
        {
          index: 1,
          name: "foundation",
          kind: "foundation",
          tasks: [{ id: "w1", title: "W1", instructions: "Edit index", ownedPaths: ["src/index.mjs"] }],
        },
        {
          index: 2,
          name: "parallel",
          kind: "parallel",
          tasks: [{ id: "w2", title: "W2", instructions: "Extra", ownedPaths: ["src/extra.mjs"] }],
        },
      ],
    };

    setMockScenario([
      {
        structuredOutput: plan,
        usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400, estimated: false },
      },
      {
        mutateFiles: { "src/index.mjs": "export const version = 9;\n" },
        usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000, estimated: false },
      },
      {
        status: "quota_exhausted",
        error: "Quota pause in wave 2",
        usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250, estimated: false },
      },
    ]);

    const paused = await approveSpec({ guildRoot, questId: started.questId, github, offline: false });
    assert.equal(paused.state.state, "PAUSED_QUOTA");

    setMockScenario([
      {
        resultText: "Wave 1 already finished all required edits.",
        usage: { inputTokens: 500, outputTokens: 250, totalTokens: 750, estimated: false },
      },
    ]);
    const continued = await resumeQuest({
      guildRoot,
      questId: started.questId,
      parallel: false,
      github,
      offline: false,
    });
    assert.equal(continued.ok, true, continued.reason);
    assert.equal(continued.state.artificer.lastCompletedAttempt.mode, "waves+single-continuation");

    const finalState = readState(started.questDir);
    const expectedArtificer = 400 + 1000 + 250 + 750;
    const expectedTotal = 450 + expectedArtificer;
    assert.equal(finalState.tokenUsage.byPersona.artificer.totalTokens, expectedArtificer);
    assert.equal(finalState.tokenUsage.totals.totalTokens, expectedTotal);

    const events = readEvents(started.questDir);
    for (const wc of events.filter((e) => e.eventType === "wave_checkpointed")) {
      assert.equal(wc.usage, undefined);
    }
    const attemptCkpt = events.find((e) => e.eventType === "attempt_checkpointed");
    assert.ok(attemptCkpt);
    assert.equal(attemptCkpt.step, "artificer-1-continuation");
    assert.equal(attemptCkpt.usage?.totalTokens, 750);

    const eventTokenSum = events.reduce((acc, ev) => acc + (ev.usage?.totalTokens ?? 0), 0);
    assert.equal(eventTokenSum, expectedTotal);
  });

  it("injects scoped specSections and compact leaf context into wave sub-workers while preserving safe fallbacks", async () => {
    const { guildRoot, repoDir, repoSlug } = setupParallelEnv({
      gauntletCode:
        'import("./src/index.mjs").then((m) => { if (m.version < 1) process.exit(1); }).catch((e) => { console.error(e); process.exit(1); });',
    });
    fs.writeFileSync(
      path.join(repoDir, "README.md"),
      "# Sample Repo\n\nUNIQUE_README_CONTEXT_BODY_MARKER\n",
      "utf8"
    );
    rawGit(repoDir, ["add", "README.md"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "docs: add context marker"]);
    rawGit(repoDir, ["push", "origin", "main"]);

    const github = makeFakeGithub();
    const multiSectionSpec = [
      "# Issue #22: Scoped Worker Context",
      "",
      "## Component A",
      "Implement `src/mod-a.mjs` with UNIQUE_COMPONENT_A_BODY.",
      "",
      "## Component B",
      "Implement `src/mod-b.mjs` with UNIQUE_COMPONENT_B_BODY.",
      "",
      "## Contracts",
      "Define `src/contracts.mjs` with UNIQUE_CONTRACTS_BODY.",
    ].join("\n");

    setMockScenario([
      { resultText: "# Draft Spec\n\nDetailed specification draft with enough characters for validation." },
      { resultText: "# Goldfish Combined\n\n- [NIT] Looks clean and ready for synthesis with plenty of detail." },
      { resultText: multiSectionSpec },
    ]);
    const started = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 22,
      github,
      offline: true,
    });
    assert.equal(started.ok, true, started.reason);

    const plan = {
      mode: "waves",
      rationale: "Foundation + 2 parallel leaf tasks testing scoped sections and fallback",
      waves: [
        {
          index: 1,
          name: "foundation",
          kind: "foundation",
          tasks: [
            {
              id: "contracts",
              title: "Create contracts",
              instructions: "Create src/contracts.mjs",
              ownedPaths: ["src/contracts.mjs"],
              workerProfile: "default",
            },
          ],
        },
        {
          index: 2,
          name: "parallel-modules",
          kind: "parallel",
          tasks: [
            {
              id: "task-a",
              title: "Build Component A",
              instructions: "Create src/mod-a.mjs",
              ownedPaths: ["src/mod-a.mjs"],
              workerProfile: "leaf",
              specSections: ["Component A", "Nonexistent Heading"],
            },
            {
              id: "task-b",
              title: "Build Component B",
              instructions: "Create src/mod-b.mjs",
              ownedPaths: ["src/mod-b.mjs"],
              workerProfile: "leaf",
              specSections: ["Completely Unmatched Section"],
            },
          ],
        },
      ],
    };

    const router = async (req) => {
      if (req.step === "artificer-plan-1") {
        return { structuredOutput: plan };
      }
      if (req.step === "artificer-a1-w1-contracts") {
        return { mutateFiles: { "src/contracts.mjs": "export const BASE = 1;\n" } };
      }
      if (req.step.endsWith("-task-a")) {
        return { mutateFiles: { "src/mod-a.mjs": "export const A = 1;\n" } };
      }
      if (req.step.endsWith("-task-b")) {
        return { mutateFiles: { "src/mod-b.mjs": "export const B = 2;\n" } };
      }
      throw new Error(`Unexpected step ${req.step}`);
    };
    setMockScenario([router, router, router, router]);

    const approved = await approveSpec({
      guildRoot,
      questId: started.questId,
      github,
      offline: false,
    });
    assert.equal(approved.ok, true, approved.reason);

    // 1. Planner prompt includes ## Available Specification Headings
    const plannerPrompt = fs.readFileSync(
      path.join(started.questDir, "logs", "prompt-artificer-plan-1.md"),
      "utf8"
    );
    assert.ok(plannerPrompt.includes("## Available Specification Headings"));
    assert.ok(plannerPrompt.includes("- ## Component A"));
    assert.ok(plannerPrompt.includes("- ## Component B"));

    // 2. logs/spec-ref.md and logs/context-pack-ref.md exist
    assert.equal(fs.existsSync(path.join(started.questDir, "logs", "spec-ref.md")), true);
    assert.equal(fs.existsSync(path.join(started.questDir, "logs", "context-pack-ref.md")), true);

    // 3. Foundation default worker retains full spec and full context pack
    const foundationPrompt = fs.readFileSync(
      path.join(started.questDir, "logs", "prompt-artificer-a1-w1-contracts.md"),
      "utf8"
    );
    assert.ok(foundationPrompt.includes("UNIQUE_COMPONENT_A_BODY"));
    assert.ok(foundationPrompt.includes("UNIQUE_COMPONENT_B_BODY"));
    assert.ok(foundationPrompt.includes("UNIQUE_README_CONTEXT_BODY_MARKER"));

    // 4. Scoped leaf worker (partial match) includes Component A, omits Component B body, warns on unmatched, uses compact context
    const taskAPrompt = fs.readFileSync(
      path.join(started.questDir, "logs", "prompt-artificer-a1-w2-task-a.md"),
      "utf8"
    );
    assert.ok(taskAPrompt.includes("UNIQUE_COMPONENT_A_BODY"));
    assert.equal(taskAPrompt.includes("UNIQUE_COMPONENT_B_BODY"), false);
    assert.equal(taskAPrompt.includes("UNIQUE_CONTRACTS_BODY"), false);
    assert.ok(taskAPrompt.includes("Nonexistent Heading"));
    assert.ok(taskAPrompt.includes("spec-ref.md"));
    assert.ok(taskAPrompt.includes("context-pack-ref.md"));
    assert.ok(taskAPrompt.includes("Compact context summary for `leaf` worker"));
    assert.equal(taskAPrompt.includes("UNIQUE_README_CONTEXT_BODY_MARKER"), false);

    // 5. Completely unmatched leaf worker falls back safely to full spec while retaining compact leaf context
    const taskBPrompt = fs.readFileSync(
      path.join(started.questDir, "logs", "prompt-artificer-a1-w2-task-b.md"),
      "utf8"
    );
    assert.ok(taskBPrompt.includes("UNIQUE_COMPONENT_A_BODY"));
    assert.ok(taskBPrompt.includes("UNIQUE_COMPONENT_B_BODY"));
    assert.ok(taskBPrompt.includes("Compact context summary for `leaf` worker"));
    assert.equal(taskBPrompt.includes("UNIQUE_README_CONTEXT_BODY_MARKER"), false);
  });

  it("skips wave planner via minFilesForWaves when spec targets fewer files and invokes planner at/above threshold or indeterminate (0 files)", async () => {
    // Sub-case 1: 2 estimated files < minFilesForWaves (4) -> skips planner cleanly
    const envSmall = setupParallelEnv({
      manifestOverrides: {
        artificerParallel: {
          enabled: true,
          maxWorkers: 2,
          maxPlanRetries: 2,
          plannerTimeoutSec: 30,
          workerTimeoutSec: 30,
          fallbackToSingle: true,
          minFilesForWaves: 4,
        },
      },
    });
    const ghSmall = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft Spec\n\nDetailed specification draft with enough characters for validation." },
      { resultText: "# Goldfish Combined\n\n- [NIT] Looks clean and ready for synthesis with plenty of detail." },
      {
        resultText: [
          "# Small Two-File Feature",
          "",
          "## Implementation",
          "Update `src/index.mjs` and `test/app.test.mjs`.",
        ].join("\n"),
      },
    ]);
    const startedSmall = await startQuest({
      guildRoot: envSmall.guildRoot,
      repoArg: envSmall.repoSlug,
      issueNumber: 22,
      github: ghSmall,
      offline: true,
    });
    assert.equal(startedSmall.ok, true, startedSmall.reason);

    const smallSteps = [];
    const progressEvents = [];
    setMockScenario([
      (req) => {
        smallSteps.push(req.step);
        return {
          mutateFiles: { "src/index.mjs": "export const version = 2;\n" },
          resultText: "Updated index in single mode.",
        };
      },
    ]);

    const resSmall = await approveSpec({
      guildRoot: envSmall.guildRoot,
      questId: startedSmall.questId,
      github: ghSmall,
      offline: false,
      onProgress: (ev) => progressEvents.push(ev),
    });
    assert.equal(resSmall.ok, true, resSmall.reason);
    assert.deepEqual(smallSteps, ["artificer-1"]);

    const smallEvents = readEvents(startedSmall.questDir);
    const skipEv = smallEvents.find((e) => e.eventType === "wave_plan_ready");
    assert.ok(skipEv, "Expected wave_plan_ready event on threshold skip");
    assert.equal(skipEv.status, "skipped_threshold");
    assert.equal(skipEv.mode, "single");
    assert.equal(skipEv.actor, "artificer");
    assert.equal(skipEv.step, "artificer-plan-1");
    assert.equal(skipEv.attempt, 1);
    assert.equal(skipEv.totalWaves, 0);
    assert.equal(skipEv.usage, undefined);

    const skipProgress = progressEvents.find(
      (ev) => ev.type === "step_completed" && ev.step === "artificer-plan-1"
    );
    assert.ok(skipProgress, "Expected step_completed progress notification on threshold skip");
    assert.equal(skipProgress.persona, "artificer");
    assert.equal(skipProgress.stage, "IMPLEMENTING");
    assert.equal(skipProgress.attempt, 1);
    assert.ok(skipProgress.label.includes("Wave planner skipped"));

    // Sub-case 2: 4 estimated files >= minFilesForWaves (4) -> invokes wave planner normally
    const envLarge = setupParallelEnv({
      manifestOverrides: {
        artificerParallel: {
          enabled: true,
          maxWorkers: 2,
          minFilesForWaves: 4,
        },
      },
    });
    const ghLarge = makeFakeGithub();
    setMockScenario([
      { resultText: "# Draft Spec\n\nDetailed specification draft with enough characters for validation." },
      { resultText: "# Goldfish Combined\n\n- [NIT] Looks clean and ready for synthesis with plenty of detail." },
      {
        resultText: [
          "# Four-File Feature",
          "",
          "## Implementation",
          "Update `src/a.mjs`, `src/b.mjs`, `src/index.mjs`, and `test/app.test.mjs`.",
        ].join("\n"),
      },
    ]);
    const startedLarge = await startQuest({
      guildRoot: envLarge.guildRoot,
      repoArg: envLarge.repoSlug,
      issueNumber: 22,
      github: ghLarge,
      offline: true,
    });
    assert.equal(startedLarge.ok, true);

    const largeSteps = [];
    setMockScenario([
      (req) => {
        largeSteps.push(req.step);
        return { structuredOutput: { mode: "single", rationale: "Planner decided single.", waves: [] } };
      },
      (req) => {
        largeSteps.push(req.step);
        return { mutateFiles: { "src/index.mjs": "export const version = 3;\n" } };
      },
    ]);
    const resLarge = await approveSpec({
      guildRoot: envLarge.guildRoot,
      questId: startedLarge.questId,
      github: ghLarge,
      offline: false,
    });
    assert.equal(resLarge.ok, true, resLarge.reason);
    assert.deepEqual(largeSteps, ["artificer-plan-1", "artificer-1"]);

    // Sub-case 3: Prose-only spec (0 estimated files -> indeterminate) -> invokes wave planner normally
    const envProse = setupParallelEnv({
      manifestOverrides: {
        artificerParallel: {
          enabled: true,
          maxWorkers: 2,
          minFilesForWaves: 4,
        },
      },
    });
    const ghProse = makeFakeGithub();
    const startedProse = await startToCheckpoint1({
      guildRoot: envProse.guildRoot,
      repoSlug: envProse.repoSlug,
      github: ghProse,
    });
    const proseSteps = [];
    setMockScenario([
      (req) => {
        proseSteps.push(req.step);
        return { structuredOutput: { mode: "single", rationale: "Planner ran on prose spec.", waves: [] } };
      },
      (req) => {
        proseSteps.push(req.step);
        return { mutateFiles: { "src/index.mjs": "export const version = 4;\n" } };
      },
    ]);
    const resProse = await approveSpec({
      guildRoot: envProse.guildRoot,
      questId: startedProse.questId,
      github: ghProse,
      offline: false,
    });
    assert.equal(resProse.ok, true, resProse.reason);
    assert.deepEqual(proseSteps, ["artificer-plan-1", "artificer-1"]);
  });
});
