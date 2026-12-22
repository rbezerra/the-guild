import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseGuildCliArgs, runGuildCli } from "../bin/guild.mjs";
import { runQuestGc } from "../src/core/gc.mjs";
import {
  acquireCheckoutLease,
  acquireQuestProcessLock,
  acquireWorktreeLease,
  computeStringSha256,
  createInitialState,
  initQuestStore,
  writeState,
} from "../src/core/store.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-gc-test-") {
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

function createQuestFixture(guildRoot, {
  repoSlug = "repo-a",
  issueNumber = 1,
  questId,
  stateName = "COMPLETED",
  updatedAt = "2026-11-01T00:00:00.000Z",
  checkoutMode = "in_place",
  worktree = null,
} = {}) {
  const initial = createInitialState({
    questId,
    repoSlug,
    checkoutMode,
    baseBranch: "main",
    branchName: `feature/issue-${issueNumber}-${questId}`,
    issueSnapshot: {
      number: issueNumber,
      title: `Issue ${issueNumber}`,
      body: "Body",
      labels: [],
      state: "OPEN",
      url: `https://github.com/org/${repoSlug}/issues/${issueNumber}`,
    },
    now: new Date(updatedAt),
  });
  initial.state = stateName;
  initial.updatedAt = updatedAt;
  initial.worktree = worktree;
  const { questDir } = initQuestStore(guildRoot, initial);
  writeState(questDir, initial);
  fs.writeFileSync(path.join(questDir, "spec.md"), "# Spec\nKeep me for retained quests.\n", "utf8");
  fs.writeFileSync(path.join(questDir, "drafts", "article-en.md"), "# Draft\nKeep me.\n", "utf8");
  return { questDir, state: initial };
}

function setMtime(filePath, isoDate) {
  const d = new Date(isoDate);
  fs.utimesSync(filePath, d, d);
}

describe("guild gc engine and CLI", () => {
  it("enforces AND retention (keepLast + maxAgeDays), prunes old logs/archives inside retained terminal quests, and dry-run matches live run", async () => {
    const guildRoot = makeTempDir();
    const now = new Date("2026-12-22T00:00:00.000Z");

    // 3 terminal quests: newest (5d old), middle (40d old), oldest (50d old)
    const qNew = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 1,
      questId: "repo-a-issue-1-20261217-000000-1111",
      stateName: "COMPLETED",
      updatedAt: "2026-12-17T00:00:00.000Z",
    });
    const qMid = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 2,
      questId: "repo-a-issue-2-20261112-000000-2222",
      stateName: "ABORTED",
      updatedAt: "2026-11-12T00:00:00.000Z",
    });
    const qOld = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 3,
      questId: "repo-a-issue-3-20261102-000000-3333",
      stateName: "FAILED",
      updatedAt: "2026-11-02T00:00:00.000Z",
    });

    // Inside retained qMid (protected by keepLast=2): add old and fresh logs + aborted archives
    const oldLog = path.join(qMid.questDir, "logs", "old.log");
    const freshLog = path.join(qMid.questDir, "logs", "fresh.log");
    fs.writeFileSync(oldLog, "x".repeat(500), "utf8");
    fs.writeFileSync(freshLog, "y".repeat(200), "utf8");
    setMtime(oldLog, "2026-11-01T00:00:00.000Z");
    setMtime(freshLog, "2026-12-20T00:00:00.000Z");

    const oldArchive = path.join(qMid.questDir, "artifacts", "aborted-IMPLEMENTING-1");
    fs.mkdirSync(oldArchive, { recursive: true });
    fs.writeFileSync(path.join(oldArchive, "tracked.patch"), "z".repeat(400), "utf8");
    setMtime(oldArchive, "2026-12-01T00:00:00.000Z");

    const freshArchive = path.join(qMid.questDir, "artifacts", "aborted-IMPLEMENTING-2");
    fs.mkdirSync(freshArchive, { recursive: true });
    fs.writeFileSync(path.join(freshArchive, "tracked.patch"), "w".repeat(100), "utf8");
    setMtime(freshArchive, "2026-12-21T00:00:00.000Z");

    const dry = await runQuestGc({
      guildRoot,
      dryRun: true,
      keepLast: 2,
      maxAgeDays: 30,
      logsMaxAgeDays: 14,
      archiveMaxAgeDays: 7,
      now,
    });

    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.prunedQuests.map((q) => q.questId), [qOld.state.questId]);
    assert.deepEqual(dry.prunedLogs.map((l) => l.name), ["old.log"]);
    assert.deepEqual(dry.prunedArchives.map((a) => a.name), ["aborted-IMPLEMENTING-1"]);
    // Zero mutations during dry-run
    assert.equal(fs.existsSync(qOld.questDir), true);
    assert.equal(fs.existsSync(oldLog), true);
    assert.equal(fs.existsSync(oldArchive), true);

    const live = await runQuestGc({
      guildRoot,
      dryRun: false,
      keepLast: 2,
      maxAgeDays: 30,
      logsMaxAgeDays: 14,
      archiveMaxAgeDays: 7,
      now,
    });

    assert.equal(live.dryRun, false);
    assert.equal(live.reclaimedBytes, dry.reclaimedBytes);
    assert.equal(live.prunedQuests.length, 1);
    assert.equal(fs.existsSync(qOld.questDir), false);
    // Empty issue-3 directory was also cleaned up, while repo-a dir remains
    assert.equal(fs.existsSync(path.join(guildRoot, "quests", "repo-a", "issue-3")), false);
    assert.equal(fs.existsSync(path.join(guildRoot, "quests", "repo-a")), true);

    // Retained quest preserved state.json, events.jsonl, spec.md, drafts/, fresh log, fresh archive
    assert.equal(fs.existsSync(path.join(qMid.questDir, "state.json")), true);
    assert.equal(fs.existsSync(path.join(qMid.questDir, "events.jsonl")), true);
    assert.equal(fs.existsSync(path.join(qMid.questDir, "spec.md")), true);
    assert.equal(fs.existsSync(path.join(qMid.questDir, "drafts", "article-en.md")), true);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(freshLog), true);
    assert.equal(fs.existsSync(oldArchive), false);
    assert.equal(fs.existsSync(freshArchive), true);
    assert.equal(fs.existsSync(qNew.questDir), true);
  });

  it("strictly protects non-terminal, live-locked, leased, corrupt quests and cross-repo .runtime entries", async () => {
    const guildRoot = makeTempDir();
    const now = new Date("2026-12-22T00:00:00.000Z");

    const qActive = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 1,
      questId: "repo-a-issue-1-20261001-000000-aaaa",
      stateName: "IMPLEMENTING",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const qLocked = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 2,
      questId: "repo-a-issue-2-20261001-000000-bbbb",
      stateName: "COMPLETED",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const qLeased = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 3,
      questId: "repo-a-issue-3-20261001-000000-cccc",
      stateName: "COMPLETED",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const qSlotLeased = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 4,
      questId: "repo-a-issue-4-20261001-000000-dddd",
      stateName: "COMPLETED",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const qOtherRepo = createQuestFixture(guildRoot, {
      repoSlug: "repo-b",
      issueNumber: 9,
      questId: "repo-b-issue-9-20261001-000000-eeee",
      stateName: "COMPLETED",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });

    // Corrupt state.json directory
    const corruptDir = path.join(guildRoot, "quests", "repo-a", "issue-5", "corrupt-quest-id");
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, "state.json"), "{broken json", "utf8");

    const liveLock = await acquireQuestProcessLock(qLocked.questDir, {
      repoSlug: "repo-a",
      canonicalRepoPath: "/repo-a",
      questId: qLocked.state.questId,
    });
    acquireCheckoutLease(guildRoot, "repo-a", {
      questId: qLeased.state.questId,
      branchName: qLeased.state.branchName,
    });
    const slotWtPath = path.join(
      guildRoot,
      ".runtime",
      "quest-wt",
      `repo-a-i4-${computeStringSha256(qSlotLeased.state.questId).slice(0, 8)}`
    );
    fs.mkdirSync(slotWtPath, { recursive: true });
    await acquireWorktreeLease(guildRoot, "repo-a", {
      questId: qSlotLeased.state.questId,
      branchName: qSlotLeased.state.branchName,
      worktreePath: slotWtPath,
    });

    // Cross-repo runtime entries belonging to repo-b (must NOT be touched by --repo repo-a)
    const otherHash = computeStringSha256(qOtherRepo.state.questId).slice(0, 8);
    const otherQuestWt = path.join(guildRoot, ".runtime", "quest-wt", `repo-b-i9-${otherHash}`);
    const otherEphemeralWt = path.join(guildRoot, ".runtime", "wt", `${otherHash}-worker`);
    const otherComposeDir = path.join(guildRoot, ".runtime", "compose", otherHash);
    fs.mkdirSync(otherQuestWt, { recursive: true });
    fs.mkdirSync(otherEphemeralWt, { recursive: true });
    fs.mkdirSync(otherComposeDir, { recursive: true });

    try {
      const res = await runQuestGc({
        guildRoot,
        repoSlug: "repo-a",
        keepLast: 0,
        maxAgeDays: 0,
        now,
      });

      assert.equal(res.prunedQuests.length, 0);
      assert.equal(res.prunedWorktrees.length, 0);
      assert.equal(res.prunedComposeDirs.length, 0);
      assert.ok(res.warnings.some((w) => w.includes("corrupt")));

      // Everything protected and repo-b entries still exist
      assert.equal(fs.existsSync(qActive.questDir), true);
      assert.equal(fs.existsSync(qLocked.questDir), true);
      assert.equal(fs.existsSync(qLeased.questDir), true);
      assert.equal(fs.existsSync(qSlotLeased.questDir), true);
      assert.equal(fs.existsSync(slotWtPath), true);
      assert.equal(fs.existsSync(corruptDir), true);
      assert.equal(fs.existsSync(qOtherRepo.questDir), true);
      assert.equal(fs.existsSync(otherQuestWt), true);
      assert.equal(fs.existsSync(otherEphemeralWt), true);
      assert.equal(fs.existsSync(otherComposeDir), true);
    } finally {
      liveLock.release();
    }
  });

  it("guards terminal quest metadata under --no-worktrees and prunes orphaned runtime dirs with missing-main-repo fallback", async () => {
    const guildRoot = makeTempDir();
    const now = new Date("2026-12-22T00:00:00.000Z");

    const qId = "repo-a-issue-7-20261001-000000-7777";
    const hash8 = computeStringSha256(qId).slice(0, 8);
    const wtDir = path.join(guildRoot, ".runtime", "quest-wt", `repo-a-i7-${hash8}`);
    const ephDir = path.join(guildRoot, ".runtime", "wt", `${hash8}-analyze`);
    const composeDir = path.join(guildRoot, ".runtime", "compose", hash8);
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(ephDir, { recursive: true });
    fs.mkdirSync(composeDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, "file.txt"), "wt data\n", "utf8");
    fs.writeFileSync(path.join(composeDir, "docker-compose.guild.override.yml"), "services: {}\n", "utf8");

    const q = createQuestFixture(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 7,
      questId: qId,
      stateName: "COMPLETED",
      updatedAt: "2026-10-01T00:00:00.000Z",
      checkoutMode: "worktree",
      worktree: {
        path: wtDir,
        slot: 1,
        composeProject: "repo-a-q1",
        portEnv: {},
        createdAt: "2026-10-01T00:00:00.000Z",
        removedAt: null,
        composeTornDownAt: null,
      },
    });

    // With pruneWorktrees: false (--no-worktrees), quest directory is skipped to preserve worktree/Compose metadata
    const noWtRes = await runQuestGc({
      guildRoot,
      keepLast: 0,
      maxAgeDays: 0,
      pruneWorktrees: false,
      now,
    });
    assert.equal(noWtRes.prunedQuests.length, 0);
    assert.ok(
      noWtRes.skipped.some(
        (s) => s.questId === qId && s.reason === "worktree_present_no_worktrees_flag"
      )
    );
    assert.equal(fs.existsSync(q.questDir), true);
    assert.equal(fs.existsSync(wtDir), true);

    // With pruneWorktrees: true, tears down Compose project and falls back to direct rmSync when main repo is missing
    const tornDown = [];
    const liveRes = await runQuestGc({
      guildRoot,
      keepLast: 0,
      maxAgeDays: 0,
      pruneWorktrees: true,
      now,
      dockerOps: {
        teardownDockerComposeProject: async ({ projectName }) => {
          tornDown.push(projectName);
          return { ok: true, exitCode: 0, detail: "ok" };
        },
      },
    });

    assert.equal(liveRes.prunedQuests.length, 1);
    assert.equal(liveRes.prunedWorktrees.length, 2);
    assert.equal(liveRes.prunedComposeDirs.length, 1);
    assert.deepEqual(tornDown, ["repo-a-q1"]);
    assert.ok(liveRes.warnings.some((w) => w.includes("skipped git worktree prune")));
    assert.equal(fs.existsSync(q.questDir), false);
    assert.equal(fs.existsSync(wtDir), false);
    assert.equal(fs.existsSync(ephDir), false);
    assert.equal(fs.existsSync(composeDir), false);
  });

  it("refuses symlink escapes and supports CLI parsing, --json output, and invalid flag rejection", async () => {
    const root = makeTempDir();
    const guildRoot = path.join(root, "guild");
    const outsideDir = path.join(root, "outside-secret");
    fs.mkdirSync(path.join(guildRoot, ".runtime", "compose"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "precious.txt"), "do not delete\n", "utf8");

    // Attempt symlink escape test (skip gracefully on Windows hosts lacking symlink privilege)
    let symlinkCreated = false;
    const escapeLink = path.join(guildRoot, ".runtime", "compose", "deadbeef");
    try {
      fs.symlinkSync(outsideDir, escapeLink, "dir");
      symlinkCreated = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") {
        throw err;
      }
    }

    if (symlinkCreated) {
      const symRes = await runQuestGc({ guildRoot, keepLast: 0, maxAgeDays: 0 });
      assert.equal(symRes.prunedComposeDirs.length, 0);
      assert.equal(fs.existsSync(path.join(outsideDir, "precious.txt")), true);
    }

    // CLI parsing verification
    const parsed = parseGuildCliArgs([
      "gc",
      "--repo",
      "demo",
      "--dry-run",
      "--keep-last",
      "5",
      "--max-age",
      "15",
      "--logs-max-age",
      "7",
      "--archive-max-age",
      "3",
      "--no-worktrees",
      "--json",
    ]);
    assert.equal(parsed.positionals[0], "gc");
    assert.equal(parsed.values.repo, "demo");
    assert.equal(parsed.values["dry-run"], true);
    assert.equal(parsed.values["keep-last"], "5");
    assert.equal(parsed.values["no-worktrees"], true);
    assert.equal(parsed.values.json, true);

    // runGuildCli gc --json
    let out = "";
    let errOut = "";
    const code = await runGuildCli(["gc", "--dry-run", "--json"], {
      guildRoot,
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { errOut += s; } },
    });
    assert.equal(code, 0);
    assert.equal(errOut, "");
    const payload = JSON.parse(out);
    assert.equal(payload.dryRun, true);
    assert.equal(typeof payload.reclaimedBytes, "number");

    // Invalid flag exits with 1
    let badErr = "";
    const badCode = await runGuildCli(["gc", "--keep-last", "-2"], {
      guildRoot,
      stdout: { write: () => {} },
      stderr: { write: (s) => { badErr += s; } },
    });
    assert.equal(badCode, 1);
    assert.ok(badErr.includes("Invalid --keep-last"));
  });
});
