import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createSignalHandler } from "../bin/guild.mjs";
import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { runDoctorCommand } from "../src/commands/doctor.mjs";
import { auditWriteChanges, getHeadSha, snapshotIgnoredFiles } from "../src/core/git.mjs";
import { createRedactingLineTransform } from "../src/core/redactor.mjs";
import { computeStringSha256, readState, writeState } from "../src/core/store.mjs";
import {
  abortQuest,
  approveSpec,
  createRateLimitedRunner,
  resumeQuest,
  reviseSpec,
  startQuest,
} from "../src/fsm/engine.mjs";
import { runArtificerAttempt } from "../src/roles/artificer.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-fsm-sandbox-") {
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

  return { root, bareDir, repoDir, guildRoot, repoSlug, manifest, localConfig };
}

function makeFakeGithub(overrides = {}) {
  const issue = {
    number: 7,
    title: "Add sandbox support",
    body: "Implement containerized Artificer sandboxing.",
    labels: ["enhancement"],
    state: "OPEN",
    url: "https://github.com/example/sample-repo/issues/7",
    ...(overrides.issue ?? {}),
  };
  const openPr = overrides.openPr ?? null;
  const reviewSnapshot = overrides.reviewSnapshot ?? null;

  return {
    async checkAuth() {
      return { ok: true, details: "Logged in as test-user" };
    },
    async listOpenIssues() {
      return [issue];
    },
    async viewIssue(_repoPath, num) {
      return { ...issue, number: Number(num) };
    },
    async findOpenPullRequest() {
      return openPr;
    },
    async createPullRequest({ base, head, title }) {
      return {
        number: 101,
        url: "https://github.com/example/sample-repo/pull/101",
        base,
        head,
        title,
      };
    },
    async viewPullRequestState(_repoPath, prNumber) {
      return {
        number: Number(prNumber),
        url: openPr?.url ?? "https://github.com/example/sample-repo/pull/101",
        state: overrides.prState ?? "OPEN",
      };
    },
    async viewPullRequestReview(_repoPath, prNumber) {
      if (reviewSnapshot) {
        return reviewSnapshot;
      }
      return {
        number: Number(prNumber),
        url: openPr?.url ?? "https://github.com/example/sample-repo/pull/101",
        state: "OPEN",
        reviewDecision: "REVIEW_REQUIRED",
        remoteHeadSha: null,
        reviews: [],
        reviewComments: [],
      };
    },
    async commentOnIssue() {
      return { number: issue.number, url: issue.url };
    },
    async commentOnPullRequest() {
      return { number: 101, url: "https://github.com/example/sample-repo/pull/101" };
    },
  };
}

const VALID_SPEC_MD =
  "# Issue #7 Spec\n\n## Goal\nImplement containerized Artificer sandboxing cleanly across all modules.\n";

describe("createRateLimitedRunner containerized routing, retries, redaction, and post-run Git audits", () => {
  it("routes agy workspace_write inside docker with unique retry names, omits missing design-ref, redacts secrets, and keeps read_only & mock on host", async () => {
    const { repoDir, guildRoot, manifest } = setupTestEnv();
    const questDir = path.join(guildRoot, "quests", "sample-repo", "issue-7", "q-sbx-1");
    fs.mkdirSync(path.join(questDir, "logs"), { recursive: true });
    fs.mkdirSync(path.join(questDir, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(questDir, "spec.md"), VALID_SPEC_MD, "utf8");

    const baseSha = await getHeadSha(repoDir, { guildRoot });
    const state = {
      questId: "sample-repo-issue-7-20261223-010203-aaaa",
      repoSlug: "sample-repo",
      adapter: "agy",
      baseBranch: "main",
      branchName: "feature/issue-7-sandbox",
      baseSha,
      lastCheckpointSha: baseSha,
      issueSnapshot: { number: 7, title: "Add sandbox support", labels: [], body: "Body", url: "" },
      retryCounts: { spec: 0, illusionist: 0, gauntlet: 0, paladin: 0, artificerAttempts: 0 },
      artificer: null,
    };

    const dockerCalls = [];
    const secret = "sk-container-secret-value-987654";
    const sandboxConfig = {
      enabled: true,
      image: "my-org/agy-sandbox:1.0",
      containerRepoPath: "/workspace",
      containerPromptDir: "/guild-prompt",
      dropCapabilities: true,
      pidsLimit: 256,
      user: "auto",
      passthroughEnv: [],
      mounts: [],
      env: {},
    };

    const runner = createRateLimitedRunner({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig: {
        defaultAdapter: "agy",
        secretEnvVars: [],
        adapters: {
          agy: {
            binaryPath: process.execPath,
            containerBinaryPath: "/usr/local/bin/agy",
          },
        },
      },
      adapterName: "agy",
      sandboxConfig,
      secretValues: [secret],
      sleepFn: async () => {},
      spawnFn: async (opts) => {
        dockerCalls.push(opts);
        // Write redacted log output to verify streaming redaction
        if (opts.stderrFile) {
          fs.mkdirSync(path.dirname(opts.stderrFile), { recursive: true });
          const lines = [];
          const tx = createRedactingLineTransform(opts.secretValues, (l) => lines.push(l));
          tx.push(`secret-in-container: ${secret}\n`);
          tx.flush();
          fs.writeFileSync(opts.stderrFile, lines.join("\n") + "\n", "utf8");
        }
        // First call returns rate_limited to test retry name uniqueness
        if (dockerCalls.length === 1) {
          return {
            exitCode: 1,
            durationMs: 25,
            timedOut: false,
            aborted: false,
            stdoutText: "",
            stderrText:
              'AGY_ERROR: {"short_error":"429","status":"RESOURCE_EXHAUSTED","retryable":true,"reason":"rate_limited"}',
          };
        }
        // Second call simulates container writing valid code edit on mounted repoDir
        fs.writeFileSync(path.join(repoDir, "app.mjs"), "export function value() { return 2; }\n", "utf8");
        return {
          exitCode: 0,
          durationMs: 50,
          timedOut: false,
          aborted: false,
          stdoutText: JSON.stringify({
            status: "OK",
            response: "Updated app.mjs cleanly.",
            usage: { input_tokens: 100, output_tokens: 40 },
          }),
          stderrText: "",
        };
      },
    });

    // 1. read_only stays on host (never invokes containerized spawnFn)
    const roPrompt = path.join(questDir, "logs", "prompt-ro.md");
    fs.writeFileSync(roPrompt, "# Read only prompt\n", "utf8");
    await runner({
      role: "sage",
      promptFile: roPrompt,
      cwd: repoDir,
      permissionMode: "read_only",
      timeoutMs: 10_000,
    });
    assert.equal(dockerCalls.length, 0, "read_only calls must execute on host, not inside docker");

    // 2. Surgical fix workspace_write through runArtificerAttempt (without design.md -> no design-ref mount)
    const artRes = await runArtificerAttempt({
      guildRoot,
      questDir,
      state,
      manifest,
      effective: { artificerSandbox: sandboxConfig },
      localConfig: { adapters: { agy: { containerBinaryPath: "/usr/local/bin/agy" } } },
      repoPath: repoDir,
      feedback: "Please update value() to return 2.",
      hasCodeFeedback: true,
      invokeAdapter: runner,
      secretValues: [secret],
      persistState: async (s) => s,
      recordEvent: async (e) => e,
    });

    assert.equal(artRes.ok, true);
    assert.equal(dockerCalls.length, 2, "Expected initial rate_limited try + successful retry");

    const name1 = dockerCalls[0].args[dockerCalls[0].args.indexOf("--name") + 1];
    const name2 = dockerCalls[1].args[dockerCalls[1].args.indexOf("--name") + 1];
    assert.notEqual(name1, name2, "Rate-limit retry must generate a fresh unique container --name");
    assert.ok(dockerCalls[0].args.includes(`guild.quest=${state.questId}`));
    assert.ok(dockerCalls[0].args.includes("/usr/local/bin/agy"));
    assert.ok(dockerCalls[0].args.includes("--add-dir"));
    assert.ok(dockerCalls[0].args.includes("/guild-prompt"));

    const mountSpecs = [];
    for (let i = 0; i < dockerCalls[0].args.length; i += 1) {
      if (dockerCalls[0].args[i] === "--mount") {
        mountSpecs.push(dockerCalls[0].args[i + 1]);
      }
    }
    assert.ok(mountSpecs.some((m) => m.includes("target=/guild-prompt/spec-ref.md,readonly")));
    assert.ok(mountSpecs.some((m) => m.includes("target=/guild-prompt/context-pack-ref.md,readonly")));
    assert.equal(
      mountSpecs.some((m) => m.includes("design-ref.md")),
      false,
      "Missing design.md must not produce a design-ref.md bind mount"
    );

    // Prompt file references container POSIX paths for spec-ref/context-pack-ref
    const promptBody = fs.readFileSync(path.join(questDir, "logs", "prompt-artificer-1.md"), "utf8");
    assert.ok(promptBody.includes("/guild-prompt/spec-ref.md"));
    assert.ok(promptBody.includes("/guild-prompt/context-pack-ref.md"));

    // Stderr log redacted secret value
    const stderrLog = fs.readFileSync(
      path.join(questDir, "logs", "artificer-a1-artificer.stderr.log"),
      "utf8"
    );
    assert.equal(stderrLog.includes(secret), false);
    assert.ok(stderrLog.includes("[REDACTED]"));

    // 3. Post-run host Git audits still catch PROTECTED_PATH_VIOLATION, SECRET_FILE_VIOLATION, and UNAUTHORIZED_COMMIT
    const currentHead = await getHeadSha(repoDir, { guildRoot });
    const preIgnored = await snapshotIgnoredFiles(repoDir, { guildRoot });

    // Protected path edit
    fs.writeFileSync(path.join(repoDir, ".github", "workflows", "ci.yml"), "name: Tampered\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          currentHead,
          manifest.protectedPaths,
          manifest.testFilePatterns,
          preIgnored,
          { guildRoot }
        ),
      (err) => err?.code === "PROTECTED_PATH_VIOLATION"
    );
    rawGit(repoDir, ["checkout", "--", ".github/workflows/ci.yml"]);

    // Ignored secret file creation
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=12345678\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          currentHead,
          manifest.protectedPaths,
          manifest.testFilePatterns,
          preIgnored,
          { guildRoot }
        ),
      (err) => err?.code === "SECRET_FILE_VIOLATION"
    );
    fs.rmSync(path.join(repoDir, ".env"), { force: true });

    // Unauthorized commit
    fs.writeFileSync(path.join(repoDir, "extra.txt"), "rogue\n", "utf8");
    rawGit(repoDir, ["add", "extra.txt"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "rogue commit"]);
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          currentHead,
          manifest.protectedPaths,
          manifest.testFilePatterns,
          preIgnored,
          { guildRoot }
        ),
      (err) => err?.code === "UNAUTHORIZED_COMMIT"
    );

    // 4. Mock adapter stays in-process on host cwd even when sandboxConfig.enabled === true
    let mockDockerCalls = 0;
    const mockRunner = createRateLimitedRunner({
      guildRoot,
      questDir,
      state: { ...state, adapter: "mock" },
      manifest,
      localConfig: { defaultAdapter: "mock", adapters: { mock: {} } },
      adapterName: "mock",
      sandboxConfig: { enabled: true, image: null },
      spawnFn: async () => {
        mockDockerCalls += 1;
        throw new Error("docker must never be called for mock adapter");
      },
    });
    setMockScenario([
      {
        status: "ok",
        resultText: "Mock wrote inside repoDir",
        mutateFiles: { "mock-host-edit.txt": "stays-in-repo\n" },
      },
    ]);
    const mockRes = await mockRunner({
      role: "artificer",
      promptFile: roPrompt,
      cwd: repoDir,
      permissionMode: "workspace_write",
    });
    assert.equal(mockRes.status, "ok");
    assert.equal(mockDockerCalls, 0);
    assert.equal(fs.readFileSync(path.join(repoDir, "mock-host-edit.txt"), "utf8"), "stays-in-repo\n");
  });
});

describe("FSM state.artificerSandbox persistence, deferred image enforcement, and abort cleanup", () => {
  it("persists sanitized state.artificerSandbox, allows reviseSpec/abortQuest without image, enforces SANDBOX_IMAGE_REQUIRED on approveSpec/rework, and cleans containers on in_place abort", async () => {
    const { repoDir, guildRoot, repoSlug } = setupTestEnv({
      localConfigOverrides: {
        defaultAdapter: "mock",
        artificerSandbox: {
          enabled: false,
          image: null,
          passthroughEnv: ["SECRET_KEY_NOT_PERSISTED"],
          mounts: [{ source: "secret-host-dir", target: "/opt/secret" }],
        },
        adapters: { mock: {}, agy: {} },
      },
    });

    const gh = makeFakeGithub();
    setMockScenario([
      { status: "ok", resultText: VALID_SPEC_MD },
      { status: "ok", resultText: "# Goldfish Review (combined)\n\nNo blockers found in this spec.\n" },
      { status: "ok", resultText: VALID_SPEC_MD },
    ]);

    // 1. startQuest with --sandbox (and no image!) succeeds in ANALYZING -> AWAITING_SPEC_APPROVAL
    const started = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 7,
      sandbox: true,
      offline: true,
      github: gh,
    });
    assert.equal(started.ok, true);
    assert.equal(started.state.state, "AWAITING_SPEC_APPROVAL");
    assert.deepEqual(started.state.artificerSandbox, { enabled: true, image: null });
    // Ensure host mounts and passthroughEnv are never persisted into state.json
    const rawStateJson = fs.readFileSync(path.join(started.questDir, "state.json"), "utf8");
    assert.equal(rawStateJson.includes("secret-host-dir"), false);
    assert.equal(rawStateJson.includes("SECRET_KEY_NOT_PERSISTED"), false);

    // 2. reviseSpec succeeds even though artificerSandbox.enabled === true and image === null
    fs.appendFileSync(path.join(started.questDir, "spec.md"), "\n## Extra Note\nAdded by DM.\n", "utf8");
    setMockScenario([
      {
        status: "ok",
        resultText: `${VALID_SPEC_MD}\n## Extra Note\nIncorporated DM note cleanly into revised spec.\n`,
      },
    ]);
    const revised = await reviseSpec({
      guildRoot,
      questId: started.questId,
      offline: true,
      github: gh,
    });
    assert.equal(revised.ok, true);
    assert.equal(revised.state.state, "AWAITING_SPEC_APPROVAL");

    // 3. Switch persisted adapter to sandbox-capable `agy`: approveSpec threads persisted sandbox & enforces SANDBOX_IMAGE_REQUIRED
    const stForApprove = readState(started.questDir);
    stForApprove.adapter = "agy";
    writeState(started.questDir, stForApprove);

    await assert.rejects(
      () =>
        approveSpec({
          guildRoot,
          questId: started.questId,
          offline: true,
          github: gh,
        }),
      (err) => err?.code === "SANDBOX_IMAGE_REQUIRED"
    );

    // 4. Simulate AWAITING_PR_APPROVAL with CHANGES_REQUESTED rework: resumeQuest enforces SANDBOX_IMAGE_REQUIRED before mutating git
    const headSha = await getHeadSha(repoDir, { guildRoot });
    const stForPrRework = readState(started.questDir);
    stForPrRework.state = "AWAITING_PR_APPROVAL";
    stForPrRework.baseSha = headSha;
    stForPrRework.lastCheckpointSha = headSha;
    stForPrRework.pr = {
      number: 101,
      url: "https://github.com/example/sample-repo/pull/101",
      state: "OPEN",
      headSha,
      reviewDecision: "CHANGES_REQUESTED",
      reworkRound: 0,
      reworkStartAttempt: null,
      processedReviewIds: [],
      pendingReviewIds: [],
      lastFeedbackSha256: null,
      lastSyncedAt: null,
    };
    writeState(started.questDir, stForPrRework);

    const ghWithChanges = makeFakeGithub({
      openPr: { number: 101, url: "https://github.com/example/sample-repo/pull/101" },
      reviewSnapshot: {
        number: 101,
        url: "https://github.com/example/sample-repo/pull/101",
        state: "OPEN",
        reviewDecision: "CHANGES_REQUESTED",
        remoteHeadSha: headSha,
        reviews: [
          {
            id: "rev-1",
            author: "dm",
            authorAssociation: "OWNER",
            state: "CHANGES_REQUESTED",
            body: "Please tighten validation.",
            submittedAt: "2026-12-23T01:00:00Z",
            commitOid: headSha,
          },
        ],
        reviewComments: [],
      },
    });

    await assert.rejects(
      () =>
        resumeQuest({
          guildRoot,
          questId: started.questId,
          offline: true,
          github: ghWithChanges,
        }),
      (err) => err?.code === "SANDBOX_IMAGE_REQUIRED"
    );

    // 5. abortQuest succeeds without image and cleans quest-labeled containers (including stopped) in in_place mode
    const dockerCleanupCalls = [];
    const aborted = await abortQuest({
      guildRoot,
      questId: started.questId,
      dockerExec: async ({ command, args }) => {
        dockerCleanupCalls.push([command, ...args]);
        if (args[0] === "ps") {
          return { exitCode: 0, stdoutText: "sbx-cont-1\n", stderrText: "" };
        }
        return { exitCode: 0, stdoutText: "sbx-cont-1\n", stderrText: "" };
      },
    });
    assert.equal(aborted.ok, true);
    assert.equal(aborted.state.state, "ABORTED");
    assert.deepEqual(dockerCleanupCalls, [
      ["docker", "ps", "-aq", "--filter", `label=guild.quest=${started.questId}`],
      ["docker", "rm", "-f", "sbx-cont-1"],
    ]);
  });

  it("cleans quest-labeled Docker containers BEFORE removing ephemeral worktrees or rolling back quest worktree in worktree mode", async () => {
    const { repoDir, guildRoot, repoSlug } = setupTestEnv({
      manifestOverrides: {
        defaultLenses: ["combined"],
        worktree: {
          enabled: true,
          cleanupOn: "terminal",
          maxSlots: 4,
          dockerCompose: { enabled: false },
        },
      },
    });

    const gh = makeFakeGithub();
    const roleHandler = async (req) => {
      if (req.role === "sage") {
        return { status: "ok", resultText: VALID_SPEC_MD };
      }
      if (req.role === "goldfish") {
        return {
          status: "ok",
          resultText: "# Goldfish Review (combined)\n\nNo blockers found in this spec.\n",
        };
      }
      if (req.role === "artificer") {
        return {
          status: "ok",
          resultText: "Implemented change in worktree.",
          mutateFiles: { "app.mjs": "export function value() { return 1; }\n// touched\n" },
        };
      }
      return { status: "ok", resultText: VALID_SPEC_MD };
    };
    setMockScenario(Array.from({ length: 10 }, () => roleHandler));

    const started = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 7,
      worktree: true,
      offline: true,
      github: gh,
    });
    assert.equal(started.ok, true);
    assert.equal(started.state.checkoutMode, "worktree");

    const approved = await approveSpec({
      guildRoot,
      questId: started.questId,
      offline: true,
      github: gh,
    });
    assert.equal(approved.ok, true);
    const questWtPath = approved.state.worktree?.path;
    assert.ok(questWtPath && fs.existsSync(questWtPath));

    // Place quest back into IMPLEMENTING with an uncommitted file in the quest worktree
    // and an orphaned ephemeral wave worker worktree under .runtime/wt/<questHash8>-w1.
    const stImplementing = readState(started.questDir);
    stImplementing.state = "IMPLEMENTING";
    writeState(started.questDir, stImplementing);

    const uncommittedFile = path.join(questWtPath, "sandbox-wip.txt");
    fs.writeFileSync(uncommittedFile, "in-flight container write\n", "utf8");

    const questHash8 = computeStringSha256(started.questId).slice(0, 8);
    const ephemeralWtPath = path.join(guildRoot, ".runtime", "wt", `${questHash8}-w1`);
    fs.mkdirSync(path.dirname(ephemeralWtPath), { recursive: true });
    rawGit(repoDir, ["worktree", "add", "--detach", ephemeralWtPath, "HEAD"]);
    assert.equal(fs.existsSync(ephemeralWtPath), true);

    const dockerCleanupCalls = [];
    const observedDuringCleanup = [];

    const aborted = await abortQuest({
      guildRoot,
      questId: started.questId,
      dockerExec: async ({ command, args }) => {
        dockerCleanupCalls.push([command, ...args]);
        observedDuringCleanup.push({
          subcmd: args[0],
          ephemeralExists: fs.existsSync(ephemeralWtPath),
          questWtExists: fs.existsSync(questWtPath),
          uncommittedExists: fs.existsSync(uncommittedFile),
        });
        if (args[0] === "ps") {
          return { exitCode: 0, stdoutText: "sbx-wt-cont-1\n", stderrText: "" };
        }
        return { exitCode: 0, stdoutText: "sbx-wt-cont-1\n", stderrText: "" };
      },
    });

    assert.equal(aborted.ok, true);
    assert.equal(aborted.state.state, "ABORTED");
    assert.deepEqual(dockerCleanupCalls, [
      ["docker", "ps", "-aq", "--filter", `label=guild.quest=${started.questId}`],
      ["docker", "rm", "-f", "sbx-wt-cont-1"],
    ]);
    assert.deepEqual(observedDuringCleanup, [
      { subcmd: "ps", ephemeralExists: true, questWtExists: true, uncommittedExists: true },
      { subcmd: "rm", ephemeralExists: true, questWtExists: true, uncommittedExists: true },
    ]);
    assert.equal(fs.existsSync(ephemeralWtPath), false);
    assert.equal(fs.existsSync(questWtPath), false);
  });
});

describe("createSignalHandler container-before-worktree teardown ordering and compatibility", () => {
  it("removes activeContainers and quest-labeled containers (includeStopped: true) BEFORE removing worktrees", async () => {
    const order = [];
    let exitCode = null;
    const signalContext = {
      activePids: new Set([12345]),
      activeContainers: new Set(["guild-sbx-11112222-w1-abcdef"]),
      activeWorktrees: new Map([
        ["/tmp/wt-1", { repoPath: "/tmp/repo", gitOpts: {} }],
      ]),
      activeQuestId: "demo-issue-7-20261223-000000-1111",
      activeQuestDir: null,
      activeState: null,
      abortControllers: new Set(),
    };

    const handler = createSignalHandler(signalContext, {
      killTree: async (pid) => {
        order.push(`kill:${pid}`);
      },
      removeContainer: async (name) => {
        order.push(`rm-container:${name}`);
        return { removed: true, detail: name };
      },
      cleanupDocker: async (qid, opts) => {
        order.push(`cleanup-docker:${qid}:stopped=${Boolean(opts?.includeStopped)}`);
        return { removed: [] };
      },
      removeWorktree: async (_repoPath, wtPath) => {
        order.push(`rm-worktree:${wtPath}`);
        return { removed: true };
      },
      exitFn: (code) => {
        exitCode = code;
      },
    });

    await handler();

    assert.equal(exitCode, 130);
    assert.equal(signalContext.activeContainers.size, 0);
    assert.equal(signalContext.activeWorktrees.size, 0);
    assert.deepEqual(order, [
      "kill:12345",
      "rm-container:guild-sbx-11112222-w1-abcdef",
      "cleanup-docker:demo-issue-7-20261223-000000-1111:stopped=true",
      "rm-worktree:/tmp/wt-1",
    ]);

    // Compatibility: minimal signalContext omitting activeContainers never throws
    let minimalExit = null;
    const minimalHandler = createSignalHandler(
      { activePids: new Set(), activeQuestId: "q-min" },
      {
        cleanupDocker: async () => ({ removed: [] }),
        exitFn: (code) => {
          minimalExit = code;
        },
      }
    );
    await assert.doesNotReject(() => minimalHandler());
    assert.equal(minimalExit, 130);
  });
});

describe("runDoctorCommand sandbox preflight deduplication and progress totals", () => {
  it("runs docker info once even when both Gauntlet and artificerSandbox use Docker, matches plannedTotal, and short-circuits on failures", async () => {
    const { guildRoot, repoSlug } = setupTestEnv({
      manifestOverrides: {
        gauntlet: {
          commands: [{ name: "docker-test", cmd: ["docker", "version"], required: true }],
        },
        artificerSandbox: {
          enabled: true,
          image: "my-org/agy:1.5",
        },
      },
      localConfigOverrides: {
        defaultAdapter: "mock",
        adapters: {
          mock: { containerBinaryPath: "/usr/local/bin/mock-cli" },
        },
      },
    });

    const gh = makeFakeGithub();
    const spawnCalls = [];
    const startedEvents = [];
    const doneEvents = [];
    let out = "";
    let err = "";

    const resOk = await runDoctorCommand({
      guildRoot,
      values: { repo: repoSlug, "no-anim": true },
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      github: gh,
      onProgress: (ev) => {
        if (ev.type === "doctor_check_started") startedEvents.push(ev);
        if (ev.type === "doctor_check_done") doneEvents.push(ev);
      },
      spawnFn: async (opts) => {
        spawnCalls.push([opts.command, ...opts.args]);
        if (opts.command === "git") {
          return { exitCode: 0, timedOut: false, stdoutText: "git version 2.45.0\n", stderrText: "" };
        }
        if (opts.command === "docker" && opts.args[0] === "info") {
          return { exitCode: 0, timedOut: false, stdoutText: "27.1.0\n", stderrText: "" };
        }
        if (opts.command === "docker" && opts.args[0] === "image") {
          return { exitCode: 0, timedOut: false, stdoutText: "sha256:1234567890abcdef\n", stderrText: "" };
        }
        if (opts.command === "docker" && opts.args[0] === "run") {
          return { exitCode: 0, timedOut: false, stdoutText: "mock-cli 1.0.0\n", stderrText: "" };
        }
        return { exitCode: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });

    assert.equal(err, "");
    assert.equal(resOk.ok, true, out);
    assert.equal(resOk.exitCode, 0);

    // `docker info` ran ONCE (deduplicated between Gauntlet and artificerSandbox)
    const dockerInfoCalls = spawnCalls.filter((c) => c[0] === "docker" && c[1] === "info");
    assert.equal(dockerInfoCalls.length, 1);

    const dockerRow = resOk.checks.find((c) => c.name === "docker");
    const imgRow = resOk.checks.find((c) => c.name === "sandbox image");
    const adapterRow = resOk.checks.find((c) => c.name === "sandbox adapter (mock)");
    assert.equal(dockerRow?.ok, true);
    assert.equal(imgRow?.ok, true);
    assert.equal(adapterRow?.ok, true);

    // plannedTotal matches emitted progress events
    assert.equal(startedEvents.length, doneEvents.length);
    const finalTotal = startedEvents[startedEvents.length - 1].total;
    assert.equal(finalTotal, doneEvents.length);

    // Daemon failure short-circuits sandbox image & sandbox adapter without calling docker image/run
    const failCalls = [];
    const resFail = await runDoctorCommand({
      guildRoot,
      values: { repo: repoSlug, "no-anim": true },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      github: gh,
      spawnFn: async (opts) => {
        failCalls.push([opts.command, ...opts.args]);
        if (opts.command === "git") {
          return { exitCode: 0, timedOut: false, stdoutText: "git version 2.45.0\n", stderrText: "" };
        }
        if (opts.command === "docker" && opts.args[0] === "info") {
          return { exitCode: 1, timedOut: false, stdoutText: "", stderrText: "Cannot connect to Docker daemon" };
        }
        throw new Error(`Unexpected spawn call after daemon failure: ${opts.command} ${opts.args.join(" ")}`);
      },
    });
    assert.equal(resFail.ok, false);
    assert.equal(resFail.exitCode, 1);
    assert.equal(failCalls.some((c) => c[0] === "docker" && c[1] === "image"), false);
    assert.equal(failCalls.some((c) => c[0] === "docker" && c[1] === "run"), false);
    assert.match(resFail.checks.find((c) => c.name === "sandbox image")?.details ?? "", /Skipped/);
    assert.match(resFail.checks.find((c) => c.name === "sandbox adapter (mock)")?.details ?? "", /Skipped/);
  });
});
