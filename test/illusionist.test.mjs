import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getHeadSha } from "../src/core/git.mjs";
import {
  computeSha256,
  createInitialState,
  generateQuestId,
  initQuestStore,
  readEvents,
  readState,
  writeArtifact,
} from "../src/core/store.mjs";
import { runIllusionistDesign } from "../src/roles/illusionist.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-illusionist-test-") {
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

function rawGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setupIllusionistEnv({
  preExistingEnv = true,
  withSpec = true,
  manifestOverrides = {},
  stateOverrides = {},
} = {}) {
  const root = makeTempDir();
  const repoDir = path.join(root, "repo");
  const guildRoot = path.join(root, "guild-root");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(guildRoot, { recursive: true });

  rawGit(repoDir, ["init"]);
  rawGit(repoDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  rawGit(repoDir, ["config", "core.autocrlf", "false"]);
  rawGit(repoDir, ["config", "user.name", "Test User"]);
  rawGit(repoDir, ["config", "user.email", "test@example.com"]);

  fs.writeFileSync(path.join(repoDir, "README.md"), "# UI Demo Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n.env.local\n*.log\n", "utf8");
  if (preExistingEnv) {
    fs.writeFileSync(path.join(repoDir, ".env"), "KEEP_PREEXISTING=1\n", "utf8");
  }

  rawGit(repoDir, ["add", "README.md", ".gitignore"]);
  rawGit(repoDir, ["commit", "--no-verify", "-m", "chore: initial commit"]);

  fs.cpSync(path.join(REPO_ROOT, "prompts"), path.join(guildRoot, "prompts"), { recursive: true });

  const manifest = {
    schemaVersion: 1,
    name: "ui-demo",
    baseBranch: "main",
    branchTemplate: "feature/issue-{issue_number}-{slug}",
    commitStyle: "conventional",
    defaultLenses: ["combined"],
    paladinEnabled: false,
    illusionistEnabled: true,
    contextFiles: ["README.md"],
    contextExcludeDirs: [],
    protectedPaths: [],
    testFilePatterns: ["test/**"],
    retryLimits: {
      spec: 5,
      illusionist: 3,
      gauntlet: 3,
      paladin: 2,
      maxArtificerAttempts: 5,
    },
    timeoutsSec: {
      sage: 30,
      goldfish: 30,
      illusionist: 45,
      artificer: 30,
      paladin: 30,
      gauntlet: 30,
      bard: 30,
    },
    gauntlet: {
      commands: [{ name: "test", cmd: ["node", "--version"], required: true, continueOnFail: false }],
    },
    ...manifestOverrides,
  };

  const questId = generateQuestId("ui-demo", 5);
  const state = createInitialState({
    questId,
    repoSlug: "ui-demo",
    adapter: "mock",
    illusionistEnabled: true,
    lenses: ["combined"],
    baseBranch: "main",
    branchName: "feature/issue-5-ui-design",
    issueSnapshot: {
      number: 5,
      title: "Build Ticket Checkout Screen",
      body: "Design and build the ticket checkout UI.",
      labels: ["enhancement"],
      state: "OPEN",
      url: "https://github.com/example/ui-demo/issues/5",
    },
    ...stateOverrides,
  });
  state.state = "DESIGNING";

  const { questDir } = initQuestStore(guildRoot, state);
  if (withSpec) {
    const specContent = "# Issue #5: Build Ticket Checkout Screen\n\n## Goal\nRender checkout form and summary.\n";
    writeArtifact(questDir, "spec.md", specContent);
    writeArtifact(questDir, "spec.baseline.md", specContent);
  }

  return { root, repoDir, guildRoot, questDir, state, manifest };
}

const VALID_DESIGN_BODY = [
  "# Visual & UX Design Spec — Issue #5: Build Ticket Checkout Screen",
  "",
  "## Design Goals & User Flows",
  "Guide the buyer through seat confirmation and payment cleanly.",
  "",
  "## Information Architecture & Wireframes",
  "```text",
  "+----------------------------------+",
  "| Checkout Header                  |",
  "| [Order Summary]  [Payment Form]  |",
  "+----------------------------------+",
  "```",
  "",
  "## Open UX Decisions",
  "- 🛑 Should coupon input start collapsed or expanded? — Options: (A) Collapsed, (B) Expanded",
].join("\n");

describe("roles/illusionist runIllusionistDesign", () => {
  it("renders prompt, strips preamble/outer fence, redacts secrets, writes LF artifacts, checkpoints SHA-256, and emits illusionist_completed", async () => {
    const { repoDir, guildRoot, questDir, state, manifest } = setupIllusionistEnv();
    const customSecret = "super_secret_design_token_98765";
    const capturedRequests = [];

    const fencedWithPreamble = [
      "I will inspect the repository styles and specification first.",
      "Here is the complete visual specification:",
      "",
      "```markdown",
      VALID_DESIGN_BODY + `\n\nToken leak check: ${customSecret}`,
      "```",
    ].join("\r\n");

    const res = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      designFeedback: `Keep header compact (${customSecret})`,
      secretValues: [customSecret],
      invokeAdapter: async (req) => {
        capturedRequests.push(req);
        return { status: "ok", exitCode: 0, durationMs: 1234, resultText: fencedWithPreamble };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(capturedRequests.length, 1);
    assert.equal(capturedRequests[0].role, "illusionist");
    assert.equal(capturedRequests[0].permissionMode, "read_only");
    assert.equal(capturedRequests[0].timeoutMs, 45000);
    assert.equal(capturedRequests[0].step, "illusionist");

    const promptLog = fs.readFileSync(path.join(questDir, "logs", "prompt-illusionist.md"), "utf8");
    assert.ok(promptLog.includes("Build Ticket Checkout Screen"));
    assert.ok(promptLog.includes("Render checkout form and summary."));
    assert.ok(promptLog.includes("# Context Pack"));
    assert.ok(promptLog.includes("Keep header compact ([REDACTED])"));
    assert.equal(promptLog.includes(customSecret), false);

    assert.equal(fs.existsSync(res.designPath), true);
    assert.equal(fs.existsSync(res.baselinePath), true);
    const designDisk = fs.readFileSync(res.designPath, "utf8");
    const baselineDisk = fs.readFileSync(res.baselinePath, "utf8");
    assert.equal(designDisk, baselineDisk);
    assert.equal(designDisk.includes("\r"), false);
    assert.ok(designDisk.startsWith("# Visual & UX Design Spec — Issue #5: Build Ticket Checkout Screen\n"));
    assert.equal(designDisk.includes("I will inspect the repository"), false);
    assert.equal(designDisk.includes("```markdown"), false);
    assert.ok(designDisk.includes("```text\n+----------------------------------+"));
    assert.equal(designDisk.includes(customSecret), false);
    assert.ok(designDisk.includes("[REDACTED]"));

    assert.equal(res.unresolvedCheckpoints.length, 1);
    assert.equal(res.durationMs, 1234);

    const savedState = readState(questDir);
    assert.deepEqual(savedState.substeps["1"].illusionist, {
      path: "design.md",
      sha256: computeSha256(res.designPath),
    });

    const events = readEvents(questDir);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, "illusionist_completed");
    assert.equal(events[0].fromState, "DESIGNING");
    assert.equal(events[0].toState, "AWAITING_SPEC_APPROVAL");
    assert.equal(events[0].actor, "illusionist");
    assert.equal(events[0].attempt, 1);
    assert.equal(events[0].artifactRefs[0].path, "design.md");
    assert.equal(events[0].artifactRefs[0].sha256, computeSha256(res.designPath));
  });

  it("returns deterministic BLOCKED_DM when spec.md is missing and throws TypeError without invokeAdapter", async () => {
    const { repoDir, guildRoot, questDir, state, manifest } = setupIllusionistEnv({ withSpec: false });

    await assert.rejects(
      () =>
        runIllusionistDesign({
          guildRoot,
          questDir,
          state,
          manifest,
          repoPath: repoDir,
          invokeAdapter: null,
        }),
      TypeError
    );

    let called = false;
    const res = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => {
        called = true;
        return { status: "ok", resultText: VALID_DESIGN_BODY };
      },
    });

    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.pauseOrBlock, "BLOCKED_DM");
    assert.match(res.reason, /Missing spec\.md/);
  });

  it("skips adapter idempotently when SHA-256 checkpoint and baseline match, and re-runs if modified or baseline missing", async () => {
    const { repoDir, guildRoot, questDir, state, manifest } = setupIllusionistEnv();
    let calls = 0;
    const invokeAdapter = async () => {
      calls += 1;
      return { status: "ok", exitCode: 0, durationMs: 50, resultText: VALID_DESIGN_BODY };
    };

    const first = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter,
    });
    assert.equal(first.ok, true);
    assert.equal(calls, 1);

    // Second call with matching SHA-256 and baseline skips adapter
    const second = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter,
    });
    assert.equal(second.ok, true);
    assert.equal(second.skipped, true);
    assert.equal(second.durationMs, undefined);
    assert.equal(calls, 1);

    // Removing design.baseline.md forces re-run
    fs.unlinkSync(path.join(questDir, "design.baseline.md"));
    const third = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter,
    });
    assert.equal(third.ok, true);
    assert.equal(calls, 2);

    // Modifying design.md invalidates SHA-256 and forces re-run
    fs.writeFileSync(path.join(questDir, "design.md"), "# Tampered\n", "utf8");
    const fourth = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter,
    });
    assert.equal(fourth.ok, true);
    assert.equal(calls, 3);
  });

  it("retries malformed Markdown up to retryLimits.illusionist, logs invalid attempts, and blocks at cap (including 0)", async () => {
    const { repoDir, guildRoot, questDir, state, manifest } = setupIllusionistEnv({
      manifestOverrides: {
        retryLimits: { spec: 5, illusionist: 2, gauntlet: 3, paladin: 2, maxArtificerAttempts: 5 },
      },
    });
    const secret = "invalid_secret_xyz";

    // Rev 1: 1 invalid then 1 valid -> succeeds with retryCounts.illusionist === 1
    let attemptIdx = 0;
    const okAfterRetry = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      secretValues: [secret],
      invokeAdapter: async () => {
        attemptIdx += 1;
        if (attemptIdx === 1) {
          return { status: "ok", resultText: `bad output ${secret}` };
        }
        return { status: "ok", durationMs: 20, resultText: VALID_DESIGN_BODY };
      },
    });
    assert.equal(okAfterRetry.ok, true);
    assert.equal(state.retryCounts.illusionist, 1);
    const invalidLog = fs.readFileSync(
      path.join(questDir, "logs", "invalid-illusionist-retry1.txt"),
      "utf8"
    );
    assert.equal(invalidLog.includes(secret), false);
    assert.ok(invalidLog.includes("[REDACTED]"));
    const promptLog = fs.readFileSync(path.join(questDir, "logs", "prompt-illusionist.md"), "utf8");
    assert.ok(promptLog.includes("## Previous Output Validation Failure"));

    // Rev 2: hits cap at retry 2 -> BLOCKED_DM and logs invalid-illusionist-rev2-retry2.txt
    state.specRevision = 2;
    const blockedAtCap = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => ({ status: "ok", resultText: "no heading and too short" }),
    });
    assert.equal(blockedAtCap.ok, false);
    assert.equal(blockedAtCap.pauseOrBlock, "BLOCKED_DM");
    assert.equal(state.retryCounts.illusionist, 2);
    assert.ok(fs.existsSync(path.join(questDir, "logs", "invalid-illusionist-rev2-retry2.txt")));

    // retryLimits.illusionist === 0 immediately blocks on first invalid attempt without looping
    const envZero = setupIllusionistEnv({
      manifestOverrides: {
        retryLimits: { spec: 5, illusionist: 0, gauntlet: 3, paladin: 2, maxArtificerAttempts: 5 },
      },
    });
    let zeroCalls = 0;
    const blockedZero = await runIllusionistDesign({
      guildRoot: envZero.guildRoot,
      questDir: envZero.questDir,
      state: envZero.state,
      manifest: envZero.manifest,
      repoPath: envZero.repoDir,
      invokeAdapter: async () => {
        zeroCalls += 1;
        return { status: "ok", resultText: "bad" };
      },
    });
    assert.equal(zeroCalls, 1);
    assert.equal(blockedZero.ok, false);
    assert.equal(blockedZero.pauseOrBlock, "BLOCKED_DM");
  });

  it("enforces read-only repo boundary across tracked, untracked, commit, new ignored file, and mutation-then-throw without overwriting prior archives", async () => {
    const { repoDir, guildRoot, questDir, state, manifest } = setupIllusionistEnv({
      preExistingEnv: true,
    });
    const headBefore = await getHeadSha(repoDir, { guildRoot });
    const archiveDirs = new Set();

    // 1. Tracked file modification
    const resTracked = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => {
        fs.writeFileSync(path.join(repoDir, "README.md"), "# Mutated!\n", "utf8");
        return { status: "ok", resultText: VALID_DESIGN_BODY };
      },
    });
    assert.equal(resTracked.ok, false);
    assert.equal(resTracked.pauseOrBlock, "BLOCKED_DM");
    assert.ok(resTracked.archivedDir && fs.existsSync(resTracked.archivedDir));
    archiveDirs.add(resTracked.archivedDir);
    assert.equal(fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), "# UI Demo Repo\n");
    assert.equal(fs.readFileSync(path.join(repoDir, ".env"), "utf8"), "KEEP_PREEXISTING=1\n");

    // 2. Untracked file creation
    const resUntracked = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => {
        fs.writeFileSync(path.join(repoDir, "rogue.txt"), "untracked\n", "utf8");
        return { status: "ok", resultText: VALID_DESIGN_BODY };
      },
    });
    assert.equal(resUntracked.ok, false);
    assert.equal(resUntracked.pauseOrBlock, "BLOCKED_DM");
    assert.ok(resUntracked.archivedDir && fs.existsSync(resUntracked.archivedDir));
    assert.equal(archiveDirs.has(resUntracked.archivedDir), false);
    archiveDirs.add(resUntracked.archivedDir);
    assert.equal(fs.existsSync(path.join(repoDir, "rogue.txt")), false);

    // 3. Unauthorized git commit
    const resCommit = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => {
        fs.writeFileSync(path.join(repoDir, "committed.txt"), "rogue\n", "utf8");
        rawGit(repoDir, ["add", "committed.txt"]);
        rawGit(repoDir, ["commit", "--no-verify", "-m", "rogue commit"]);
        return { status: "ok", resultText: VALID_DESIGN_BODY };
      },
    });
    assert.equal(resCommit.ok, false);
    assert.equal(resCommit.pauseOrBlock, "BLOCKED_DM");
    assert.equal(await getHeadSha(repoDir, { guildRoot }), headBefore);
    assert.equal(fs.existsSync(path.join(repoDir, "committed.txt")), false);
    archiveDirs.add(resCommit.archivedDir);

    // 4. Newly created gitignored file (.env.local) while preserving pre-existing .env
    const resNewIgnored = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => {
        fs.writeFileSync(path.join(repoDir, ".env.local"), "LEAK=1\n", "utf8");
        return { status: "ok", resultText: VALID_DESIGN_BODY };
      },
    });
    assert.equal(resNewIgnored.ok, false);
    assert.equal(resNewIgnored.pauseOrBlock, "BLOCKED_DM");
    assert.match(resNewIgnored.reason, /\.env\.local/);
    assert.equal(fs.existsSync(path.join(repoDir, ".env.local")), false);
    assert.equal(fs.readFileSync(path.join(repoDir, ".env"), "utf8"), "KEEP_PREEXISTING=1\n");
    assert.ok(fs.existsSync(path.join(resNewIgnored.archivedDir, "files", ".env.local")));
    archiveDirs.add(resNewIgnored.archivedDir);

    // 5. Repo mutation followed by adapter throwing an exception
    const resMutateAndThrow = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => {
        fs.writeFileSync(path.join(repoDir, "README.md"), "# Mutated before throw\n", "utf8");
        throw new Error("adapter crashed mid-run");
      },
    });
    assert.equal(resMutateAndThrow.ok, false);
    assert.equal(resMutateAndThrow.pauseOrBlock, "BLOCKED_DM");
    assert.ok(resMutateAndThrow.archivedDir && fs.existsSync(resMutateAndThrow.archivedDir));
    assert.equal(fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), "# UI Demo Repo\n");
    archiveDirs.add(resMutateAndThrow.archivedDir);

    // Every violation got a distinct timestamped archive directory
    assert.equal(archiveDirs.size, 5);
  });

  it("maps adapter failures to PAUSED_QUOTA or BLOCKED_DM and loads persisted design revision feedback on rev > 1", async () => {
    const { repoDir, guildRoot, questDir, state, manifest } = setupIllusionistEnv();

    for (const status of ["quota_exhausted", "rate_limited"]) {
      const res = await runIllusionistDesign({
        guildRoot,
        questDir,
        state,
        manifest,
        repoPath: repoDir,
        invokeAdapter: async () => ({ status, error: `${status} detail` }),
      });
      assert.equal(res.ok, false);
      assert.equal(res.pauseOrBlock, "PAUSED_QUOTA");
    }

    for (const status of ["timeout", "auth_error", "crash"]) {
      const res = await runIllusionistDesign({
        guildRoot,
        questDir,
        state,
        manifest,
        repoPath: repoDir,
        invokeAdapter: async () => ({ status, error: `${status} detail` }),
      });
      assert.equal(res.ok, false);
      assert.equal(res.pauseOrBlock, "BLOCKED_DM");
    }

    const thrownRes = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(thrownRes.ok, false);
    assert.equal(thrownRes.pauseOrBlock, "BLOCKED_DM");
    assert.match(thrownRes.reason, /boom/);

    // Persisted revision feedback recovery when rev > 1
    state.specRevision = 2;
    writeArtifact(questDir, "artifacts/design-rev-1.md", "# Previous DM Edited Visual Spec\n");
    writeArtifact(questDir, "artifacts/design-diff.patch", "--- a/design.baseline.md\n+++ b/design.md\n+Use two-column layout\n");

    const revRes = await runIllusionistDesign({
      guildRoot,
      questDir,
      state,
      manifest,
      repoPath: repoDir,
      invokeAdapter: async () => ({ status: "ok", durationMs: 30, resultText: VALID_DESIGN_BODY }),
    });
    assert.equal(revRes.ok, true);
    const revPrompt = fs.readFileSync(
      path.join(questDir, "logs", "prompt-illusionist-rev2.md"),
      "utf8"
    );
    assert.ok(revPrompt.includes("Use two-column layout"));
    assert.ok(revPrompt.includes("# Previous DM Edited Visual Spec"));
  });
});
