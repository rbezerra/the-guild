import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  EVENT_TYPES,
  acquireCheckoutLease,
  acquireProcessLock,
  acquireQuestProcessLock,
  acquireWorktreeLease,
  appendEvent,
  appendEventSerialized,
  computeSha256,
  computeStringSha256,
  createInitialState,
  findQuestDir,
  generateQuestId,
  getQuestPaths,
  initQuestStore,
  isProcessLockFileAlive,
  listQuests,
  listWorktreeLeases,
  readCheckoutLease,
  readEvents,
  readState,
  readWorktreeLease,
  releaseCheckoutLease,
  releaseWorktreeLease,
  repairChronicle,
  withQuestStoreLock,
  withRepoGitLock,
  writeArtifact,
  writeState,
  writeStateSerialized,
} from "../src/core/store.mjs";
import { recordTokenUsageInState } from "../src/core/usage.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-store-test-") {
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

function sampleState(_guildRoot, overrides = {}) {
  const now = overrides.now ?? new Date("2026-12-02T15:00:12.000Z");
  const repoSlug = overrides.repoSlug ?? "ticket-rush";
  const issueNumber = overrides.issueNumber ?? 4;
  const questId = overrides.questId ?? generateQuestId(repoSlug, issueNumber, now);
  return createInitialState({
    questId,
    repoSlug,
    adapter: "agy",
    model: "gemini-2.5-pro",
    effort: "high",
    paladinEnabled: false,
    lenses: ["zoom-out", "design", "readiness"],
    baseBranch: "main",
    branchName: `feature/issue-${issueNumber}-arbiter`,
    issueSnapshot: {
      number: issueNumber,
      title: "Implement Strategy A OTP EventArbiter",
      body: "Issue body line 1\nIssue body line 2",
      labels: ["boss"],
      state: "OPEN",
      url: `https://github.com/acme/${repoSlug}/issues/${issueNumber}`,
    },
    now,
    ...overrides,
  });
}

describe("EVENT_TYPES", () => {
  it("exports the exact 27 event type strings", () => {
    assert.deepEqual(EVENT_TYPES, [
      "quest_started",
      "substep_completed",
      "goldfish_completed",
      "spec_ready",
      "spec_revised",
      "illusionist_completed",
      "spec_approved",
      "attempt_started",
      "wave_plan_ready",
      "wave_started",
      "worker_completed",
      "wave_checkpointed",
      "attempt_checkpointed",
      "gauntlet_passed",
      "gauntlet_failed",
      "paladin_reviewed",
      "handoff_hooks_applied",
      "pr_squashed",
      "pr_pushed",
      "pr_opened",
      "pr_feedback_received",
      "pr_updated",
      "quest_paused",
      "quest_blocked",
      "quest_terminal",
      "invocation_failed",
      "bard_completed",
    ]);
    assert.equal(EVENT_TYPES.length, 27);
  });
});

describe("quest ID, paths, state initialization, lookup, and listing", () => {
  it("generates unique same-minute quest IDs matching the required format", () => {
    const fixedNow = new Date("2026-12-02T15:00:12.000Z");
    const ids = new Set();
    for (let i = 0; i < 20; i += 1) {
      const id = generateQuestId("ticket-rush", 4, fixedNow);
      assert.match(id, /^ticket-rush-issue-4-20261202-150012-[0-9a-f]{4}$/);
      ids.add(id);
    }
    assert.equal(ids.size, 20);
  });

  it("initializes quest store with full v1 schema, directories, findQuestDir, and listQuests", () => {
    const guildRoot = makeTempDir();
    const initial = sampleState(guildRoot);
    const paths = getQuestPaths(guildRoot, "ticket-rush", 4, initial.questId);

    const initialized = initQuestStore(guildRoot, initial);
    assert.equal(initialized.questDir, paths.questDir);
    assert.equal(initialized.statePath, paths.statePath);
    assert.equal(initialized.eventsPath, paths.eventsPath);

    assert.equal(fs.existsSync(paths.artifactsDir), true);
    assert.equal(fs.existsSync(paths.logsDir), true);
    assert.equal(fs.existsSync(paths.draftsDir), true);
    assert.equal(fs.existsSync(paths.statePath), true);
    assert.equal(fs.existsSync(paths.eventsPath), true);
    assert.equal(fs.readFileSync(paths.eventsPath, "utf8"), "");

    assert.equal(initial.schemaVersion, 1);
    assert.equal(initial.illusionistEnabled, false);
    assert.deepEqual(initial.retryCounts, {
      spec: 0,
      illusionist: 0,
      gauntlet: 0,
      paladin: 0,
      prRework: 0,
      artificerAttempts: 0,
    });
    assert.deepEqual(initial.grantedRetries, {
      spec: 0,
      illusionist: 0,
      gauntlet: 0,
      paladin: 0,
      prRework: 0,
      artificerAttempts: 0,
    });
    assert.deepEqual(initial.substeps, {});
    assert.deepEqual(initial.checkpoint1, {
      specSha256: null,
      manualDiffPath: null,
      designSha256: null,
      designManualDiffPath: null,
      approvedAt: null,
    });

    const withIllusionist = sampleState(guildRoot, { illusionistEnabled: true });
    assert.equal(withIllusionist.illusionistEnabled, true);
    assert.deepEqual(initial.publishing, {
      handoffHooksApplied: false,
      handoffHooksSha: null,
      squashBaseSha: null,
      expectedRemoteSha: null,
      squashedSha: null,
      pushedSha: null,
      prNumber: null,
      prUrl: null,
    });
    assert.deepEqual(initial.escalation, {
      reason: null,
      failedState: null,
      summary: null,
      archiveDir: null,
      occurredAt: null,
    });
    assert.deepEqual(initial.pr, {
      number: null,
      url: null,
      state: null,
      headSha: null,
      reviewDecision: null,
      reworkRound: 0,
      reworkStartAttempt: null,
      processedReviewIds: [],
      pendingReviewIds: [],
      lastFeedbackSha256: null,
      lastSyncedAt: null,
    });
    assert.deepEqual(initial.tokenUsage, {
      totals: {
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        calls: 0,
        estimatedCalls: 0,
        unmeasuredCalls: 0,
      },
      byPersona: {},
      invocations: [],
    });
    assert.equal(initial.issueBodySha256, computeStringSha256(initial.issueSnapshot.body));

    assert.throws(() => initQuestStore(guildRoot, initial), /already exists/);

    const found = findQuestDir(guildRoot, initial.questId);
    assert.deepEqual(found, {
      questDir: paths.questDir,
      repoSlug: "ticket-rush",
      statePath: paths.statePath,
      eventsPath: paths.eventsPath,
    });

    assert.throws(() => findQuestDir(guildRoot, "missing-quest-id"), /Quest not found/);

    // Second quest for sorting check
    const second = sampleState(guildRoot, {
      repoSlug: "other-repo",
      issueNumber: 7,
      now: new Date("2026-12-02T16:00:00.000Z"),
    });
    initQuestStore(guildRoot, second);

    const listed = listQuests(guildRoot);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].questId, second.questId);
    assert.equal(listed[0].repoSlug, "other-repo");
    assert.equal(listed[0].state, "INIT");
    assert.equal(listed[0].totalGold, 0);
    assert.equal(listed[0].goldEstimated, false);
    assert.equal(listed[1].questId, initial.questId);
    assert.equal(listed[1].totalGold, 0);
    assert.equal(listed[1].goldEstimated, false);
  });

  it("surfaces totalGold and goldEstimated in listQuests for measured, estimated, and legacy quests", () => {
    const guildRoot = makeTempDir();

    const measured = sampleState(guildRoot, {
      repoSlug: "the-guild",
      issueNumber: 18,
      now: new Date("2026-12-03T10:00:00.000Z"),
    });
    measured.tokenUsage.totals = {
      inputTokens: 1200,
      outputTokens: 350,
      thinkingTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 2450,
      calls: 1,
      estimatedCalls: 0,
      unmeasuredCalls: 0,
    };
    initQuestStore(guildRoot, measured);

    const estimated = sampleState(guildRoot, {
      repoSlug: "the-guild",
      issueNumber: 19,
      now: new Date("2026-12-03T11:00:00.000Z"),
    });
    estimated.tokenUsage.totals = {
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 150,
      calls: 1,
      estimatedCalls: 1,
      unmeasuredCalls: 0,
    };
    initQuestStore(guildRoot, estimated);

    const legacy = sampleState(guildRoot, {
      repoSlug: "the-guild",
      issueNumber: 12,
      now: new Date("2026-12-03T09:00:00.000Z"),
    });
    delete legacy.tokenUsage;
    initQuestStore(guildRoot, legacy);

    const listed = listQuests(guildRoot);
    assert.equal(listed.length, 3);
    assert.equal(listed[0].questId, estimated.questId);
    assert.equal(listed[0].totalGold, 150);
    assert.equal(listed[0].goldEstimated, true);
    assert.equal(listed[1].questId, measured.questId);
    assert.equal(listed[1].totalGold, 2450);
    assert.equal(listed[1].goldEstimated, false);
    assert.equal(listed[2].questId, legacy.questId);
    assert.equal(listed[2].totalGold, 0);
    assert.equal(listed[2].goldEstimated, false);
  });

  it("throws an ambiguity error if duplicate questId directories exist", () => {
    const guildRoot = makeTempDir();
    const s1 = sampleState(guildRoot, { repoSlug: "repo-a", questId: "shared-issue-1-20261202-000000-abcd" });
    const s2 = sampleState(guildRoot, { repoSlug: "repo-b", questId: "shared-issue-1-20261202-000000-abcd" });
    initQuestStore(guildRoot, s1);
    initQuestStore(guildRoot, s2);

    assert.throws(() => findQuestDir(guildRoot, "shared-issue-1-20261202-000000-abcd"), /Ambiguous questId/);
  });
});

describe("writeState NTFS atomic rename retries", () => {
  it("retries EPERM/EBUSY up to 5 times at [25, 50, 100, 200, 400] ms and succeeds on the 6th attempt", () => {
    const guildRoot = makeTempDir();
    const initial = sampleState(guildRoot);
    const { questDir } = initQuestStore(guildRoot, initial);

    const updated = { ...initial, state: "ANALYZING", updatedAt: "2026-12-02T15:05:00.000Z" };
    const sleepDelays = [];
    const errorCodes = ["EPERM", "EBUSY", "EPERM", "EBUSY", "EPERM"];
    let attempts = 0;

    writeState(questDir, updated, {
      renameSync(src, dest) {
        attempts += 1;
        if (attempts <= 5) {
          const err = new Error(`Simulated ${errorCodes[attempts - 1]}`);
          err.code = errorCodes[attempts - 1];
          throw err;
        }
        fs.renameSync(src, dest);
      },
      sleepSync(ms) {
        sleepDelays.push(ms);
      },
    });

    assert.equal(attempts, 6);
    assert.deepEqual(sleepDelays, [25, 50, 100, 200, 400]);
    assert.deepEqual(readState(questDir), updated);

    // Ensure no leftover temp files remain
    const files = fs.readdirSync(questDir);
    assert.equal(files.some((f) => f.includes(".tmp.")), false);
  });

  it("rethrows after 5 failed retries and cleans up temp file", () => {
    const guildRoot = makeTempDir();
    const initial = sampleState(guildRoot);
    const { questDir } = initQuestStore(guildRoot, initial);

    const sleepDelays = [];
    let attempts = 0;

    assert.throws(
      () =>
        writeState(questDir, initial, {
          renameSync() {
            attempts += 1;
            const err = new Error("Persistent EBUSY");
            err.code = "EBUSY";
            throw err;
          },
          sleepSync(ms) {
            sleepDelays.push(ms);
          },
        }),
      /Persistent EBUSY/
    );

    assert.equal(attempts, 6);
    assert.deepEqual(sleepDelays, [25, 50, 100, 200, 400]);
    const files = fs.readdirSync(questDir);
    assert.equal(files.some((f) => f.includes(".tmp.")), false);
  });

  it("does not retry non-EPERM/EBUSY errors", () => {
    const guildRoot = makeTempDir();
    const initial = sampleState(guildRoot);
    const { questDir } = initQuestStore(guildRoot, initial);

    let attempts = 0;
    const sleepDelays = [];
    assert.throws(
      () =>
        writeState(questDir, initial, {
          renameSync() {
            attempts += 1;
            const err = new Error("Access denied");
            err.code = "EACCES";
            throw err;
          },
          sleepSync(ms) {
            sleepDelays.push(ms);
          },
        }),
      /Access denied/
    );

    assert.equal(attempts, 1);
    assert.deepEqual(sleepDelays, []);
  });
});

describe("chronicle repair, appendEvent redaction, and readEvents", () => {
  it("creates events.jsonl if missing and truncates incomplete trailing lines on crash recovery", () => {
    const questDir = makeTempDir();

    const created = repairChronicle(questDir);
    assert.deepEqual(created, { nextSeq: 1, truncatedLines: 0 });
    assert.equal(fs.existsSync(path.join(questDir, "events.jsonl")), true);

    const e1 = appendEvent(questDir, {
      questId: "q-1",
      eventType: "quest_started",
      fromState: null,
      toState: "INIT",
      actor: "guild",
      summary: "Started quest",
    });
    const e2 = appendEvent(questDir, {
      questId: "q-1",
      eventType: "goldfish_completed",
      fromState: "ANALYZING",
      toState: "ANALYZING",
      actor: "goldfish",
      summary: "Lens zoom-out complete",
    });
    assert.equal(e1.seq, 1);
    assert.equal(e2.seq, 2);

    // Simulate crash leaving a partial JSONL line at EOF
    const eventsPath = path.join(questDir, "events.jsonl");
    fs.appendFileSync(eventsPath, '{"schemaVersion":1,"seq":3,"eventType":"spec_rea', "utf8");

    const repaired = repairChronicle(questDir);
    assert.deepEqual(repaired, { nextSeq: 3, truncatedLines: 1 });

    const events = readEvents(questDir);
    assert.equal(events.length, 2);
    assert.equal(events[0].seq, 1);
    assert.equal(events[1].seq, 2);

    const e3 = appendEvent(questDir, {
      questId: "q-1",
      eventType: "spec_ready",
      fromState: "ANALYZING",
      toState: "AWAITING_SPEC_APPROVAL",
      actor: "sage",
      summary: "Spec ready",
    });
    assert.equal(e3.seq, 3);
  });

  it("handles a single truncated line leaving an empty chronicle", () => {
    const questDir = makeTempDir();
    fs.writeFileSync(path.join(questDir, "events.jsonl"), '{"schemaVersion":1,"seq":1', "utf8");

    const repaired = repairChronicle(questDir);
    assert.deepEqual(repaired, { nextSeq: 1, truncatedLines: 1 });
    assert.deepEqual(readEvents(questDir), []);
  });

  it("redacts secrets in summary and nested strings and rejects unknown eventType", () => {
    const questDir = makeTempDir();
    const secretVal = "super-secret-value-1234";
    const ghToken = "ghp_1234567890abcdef1234567890abcdef";

    assert.throws(
      () =>
        appendEvent(questDir, {
          questId: "q-1",
          eventType: "not_a_real_event",
        }),
      /Invalid eventType/
    );

    const record = appendEvent(
      questDir,
      {
        questId: "q-1",
        eventType: "gauntlet_failed",
        fromState: "GAUNTLET",
        toState: "IMPLEMENTING",
        actor: "guild",
        summary: `Failed with token ${ghToken} and custom ${secretVal}`,
        details: {
          note: `nested ${secretVal}`,
          items: [`Bearer abcdefghijklmnop`],
        },
      },
      [secretVal]
    );

    assert.equal(record.schemaVersion, 1);
    assert.equal(record.seq, 1);
    assert.ok(record.ts);
    assert.equal(record.summary.includes(ghToken), false);
    assert.equal(record.summary.includes(secretVal), false);
    assert.equal(record.details.note.includes(secretVal), false);
    assert.equal(record.details.items[0].includes("abcdefghijklmnop"), false);

    const persisted = readEvents(questDir);
    assert.deepEqual(persisted, [record]);
  });

  it("accepts invocation_failed and bard_completed events while preserving usage payloads", () => {
    const questDir = makeTempDir();
    const usage = {
      inputTokens: 1200,
      outputTokens: 350,
      thinkingTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 2450,
      estimated: false,
    };

    const failRec = appendEvent(questDir, {
      questId: "q-1",
      eventType: "invocation_failed",
      fromState: "ANALYZING",
      toState: "ANALYZING",
      actor: "sage",
      step: "sage-draft",
      status: "rate_limited",
      usage,
      summary: "sage-draft hit rate limit before retry",
    });
    const bardRec = appendEvent(questDir, {
      questId: "q-1",
      eventType: "bard_completed",
      fromState: "COMPLETED",
      toState: "COMPLETED",
      actor: "bard",
      step: "bard-en",
      lang: "en",
      usage,
      summary: "Drafted drafts/article-en.md",
    });
    const hookRec = appendEvent(questDir, {
      questId: "q-1",
      eventType: "handoff_hooks_applied",
      fromState: "PR_PUBLISHING",
      toState: "PR_PUBLISHING",
      actor: "guild",
      status: "ok",
      filesChanged: ["docs/notes/progress.md"],
      summary: "Applied 1 handoff hook",
    });

    assert.equal(failRec.seq, 1);
    assert.deepEqual(failRec.usage, usage);
    assert.equal(bardRec.seq, 2);
    assert.deepEqual(bardRec.usage, usage);
    assert.equal(hookRec.seq, 3);
    assert.equal(hookRec.eventType, "handoff_hooks_applied");
    assert.deepEqual(readEvents(questDir), [failRec, bardRec, hookRec]);
  });
});

describe("writeArtifact and SHA-256 helpers", () => {
  it("LF-normalizes .md and .patch artifacts while preserving non-markdown binary/raw text", () => {
    const questDir = makeTempDir();

    const mdRes = writeArtifact(questDir, "artifacts/spec.md", "# Title\r\n\r\nBody line\r\n");
    assert.equal(mdRes.path, "artifacts/spec.md");
    assert.equal(fs.readFileSync(mdRes.absPath, "utf8"), "# Title\n\nBody line\n");
    assert.equal(mdRes.sha256, computeSha256(mdRes.absPath));
    assert.equal(mdRes.sha256, computeStringSha256("# Title\n\nBody line\n"));

    const patchRes = writeArtifact(
      questDir,
      "artifacts\\attempt-1.patch",
      "--- a/foo.txt\r\n+++ b/foo.txt\r\n"
    );
    assert.equal(patchRes.path, "artifacts/attempt-1.patch");
    assert.equal(fs.readFileSync(patchRes.absPath, "utf8"), "--- a/foo.txt\n+++ b/foo.txt\n");

    const logRes = writeArtifact(questDir, "logs/raw.log", "line1\r\nline2\r\n");
    assert.equal(fs.readFileSync(logRes.absPath, "utf8"), "line1\r\nline2\r\n");

    assert.throws(() => writeArtifact(questDir, "../outside.md", "nope"), /escapes questDir/);
    assert.throws(() => writeArtifact(questDir, path.resolve(questDir, "abs.md"), "nope"), /relative/);
  });
});

describe("acquireProcessLock (.proc.lock)", () => {
  it("creates .proc.lock, blocks concurrent acquisition while live, and removes on release", async () => {
    const guildRoot = makeTempDir();
    const lock1 = await acquireProcessLock(
      guildRoot,
      "ticket-rush",
      "d:/repos/ticket-rush",
      "quest-1"
    );

    assert.equal(fs.existsSync(lock1.lockPath), true);
    const lockJson = JSON.parse(fs.readFileSync(lock1.lockPath, "utf8"));
    assert.equal(lockJson.pid, process.pid);
    assert.equal(lockJson.questId, "quest-1");
    assert.equal(lockJson.repoSlug, "ticket-rush");
    assert.equal(lockJson.canonicalRepoPath, "d:/repos/ticket-rush");
    assert.ok(Date.parse(lockJson.startedAtUtc));
    assert.ok(Date.parse(lockJson.acquiredAt));

    await assert.rejects(
      () => acquireProcessLock(guildRoot, "ticket-rush", "d:/repos/ticket-rush", "quest-2"),
      (err) => err.code === "LOCK_HELD"
    );

    lock1.release();
    lock1.release(); // idempotent
    assert.equal(fs.existsSync(lock1.lockPath), false);

    const lock2 = await acquireProcessLock(
      guildRoot,
      "ticket-rush",
      "d:/repos/ticket-rush",
      "quest-2"
    );
    assert.equal(fs.existsSync(lock2.lockPath), true);
    lock2.release();
  });

  it("reclaims a dead-PID .proc.lock from a terminated process", async () => {
    const guildRoot = makeTempDir();
    const repoStoreDir = path.join(guildRoot, "quests", "ticket-rush");
    fs.mkdirSync(repoStoreDir, { recursive: true });
    const lockPath = path.join(repoStoreDir, ".proc.lock");

    // Spawn a short-lived child process and wait for exit so its PID is guaranteed dead
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = child.pid;
    await new Promise((resolve) => {
      child.once("exit", resolve);
    });

    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        startedAtUtc: new Date().toISOString(),
        questId: "dead-quest",
        repoSlug: "ticket-rush",
        canonicalRepoPath: "d:/repos/ticket-rush",
        acquiredAt: new Date().toISOString(),
      }),
      "utf8"
    );

    const acquired = await acquireProcessLock(
      guildRoot,
      "ticket-rush",
      "d:/repos/ticket-rush",
      "new-quest"
    );
    const data = JSON.parse(fs.readFileSync(acquired.lockPath, "utf8"));
    assert.equal(data.questId, "new-quest");
    assert.equal(data.pid, process.pid);
    acquired.release();
  });

  it("enforces Windows StartTime <= 2000ms check to reclaim reused PIDs and block live holders", async () => {
    const guildRoot = makeTempDir();
    const repoStoreDir = path.join(guildRoot, "quests", "ticket-rush");
    fs.mkdirSync(repoStoreDir, { recursive: true });
    const lockPath = path.join(repoStoreDir, ".proc.lock");

    // Spawn a real live child process and capture its spawn timestamp before Step 1
    // so slow PowerShell StartTime lookups under parallel test load cannot drift Step 2 > 2000ms.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    const childPid = child.pid;
    const childStartedAtUtc = new Date().toISOString();
    try {
      // 1) Stale startedAtUtc (> 2000ms away) on a live PID simulates Windows PID reuse -> reclaimed
      const staleStart = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: childPid,
          startedAtUtc: staleStart,
          questId: "reused-pid-quest",
          repoSlug: "ticket-rush",
          canonicalRepoPath: "d:/repos/ticket-rush",
          acquiredAt: new Date().toISOString(),
        }),
        "utf8"
      );

      if (process.platform === "win32") {
        const reclaimed = await acquireProcessLock(
          guildRoot,
          "ticket-rush",
          "d:/repos/ticket-rush",
          "quest-after-pid-reuse"
        );
        const current = JSON.parse(fs.readFileSync(reclaimed.lockPath, "utf8"));
        assert.equal(current.questId, "quest-after-pid-reuse");
        reclaimed.release();
      } else {
        // Still exercise the win32 tolerance branch deterministically on non-Windows hosts
        const reclaimed = await acquireProcessLock(
          guildRoot,
          "ticket-rush",
          "d:/repos/ticket-rush",
          "quest-after-pid-reuse",
          {
            platform: "win32",
            getWindowsProcessStartTimeUtc: async () => new Date().toISOString(),
          }
        );
        reclaimed.release();
      }

      // 2) Matching startedAtUtc on a live child PID -> blocks acquisition until child exits
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: childPid,
          startedAtUtc: childStartedAtUtc,
          questId: "live-child-quest",
          repoSlug: "ticket-rush",
          canonicalRepoPath: "d:/repos/ticket-rush",
          acquiredAt: new Date().toISOString(),
        }),
        "utf8"
      );

      await assert.rejects(
        () => acquireProcessLock(guildRoot, "ticket-rush", "d:/repos/ticket-rush", "contender"),
        (err) => err.code === "LOCK_HELD"
      );

      child.kill();
      await new Promise((resolve) => {
        child.once("exit", resolve);
      });

      const afterKill = await acquireProcessLock(
        guildRoot,
        "ticket-rush",
        "d:/repos/ticket-rush",
        "contender"
      );
      afterKill.release();
    } finally {
      if (!child.killed) {
        child.kill();
      }
    }
  });
});

describe("checkout lease (active-checkout.json)", () => {
  it("acquires, reads, prevents cross-quest collision, guards ownership on release, and releases across terminal/pause states", () => {
    const guildRoot = makeTempDir();
    assert.equal(readCheckoutLease(guildRoot, "ticket-rush"), null);

    const leaseA = acquireCheckoutLease(guildRoot, "ticket-rush", {
      questId: "quest-a",
      branchName: "feature/issue-4-a",
      acquiredAt: "2026-12-02T15:10:00.000Z",
    });
    assert.deepEqual(leaseA, {
      questId: "quest-a",
      repoSlug: "ticket-rush",
      branchName: "feature/issue-4-a",
      acquiredAt: "2026-12-02T15:10:00.000Z",
    });
    assert.deepEqual(readCheckoutLease(guildRoot, "ticket-rush"), leaseA);

    // Same questId re-acquire is idempotent
    const reacquired = acquireCheckoutLease(guildRoot, "ticket-rush", {
      questId: "quest-a",
      branchName: "feature/issue-4-a",
    });
    assert.equal(reacquired.questId, "quest-a");

    // Different questId cannot steal lease
    assert.throws(
      () =>
        acquireCheckoutLease(guildRoot, "ticket-rush", {
          questId: "quest-b",
          branchName: "feature/issue-5-b",
        }),
      (err) => err.code === "CHECKOUT_LEASE_HELD"
    );

    // Different questId cannot release quest-a's lease
    const deniedRelease = releaseCheckoutLease(guildRoot, "ticket-rush", "quest-b");
    assert.equal(deniedRelease.released, false);
    assert.equal(readCheckoutLease(guildRoot, "ticket-rush")?.questId, "quest-a");

    // Owner releases quest-a's lease
    assert.equal(releaseCheckoutLease(guildRoot, "ticket-rush", "quest-a").released, true);
    assert.equal(readCheckoutLease(guildRoot, "ticket-rush"), null);

    // Verify release works cleanly across AWAITING_PR_APPROVAL, ABORTED, COMPLETED, FAILED lifecycles
    for (const releaseState of ["AWAITING_PR_APPROVAL", "ABORTED", "COMPLETED", "FAILED"]) {
      const qId = `quest-${releaseState.toLowerCase()}`;
      acquireCheckoutLease(guildRoot, "ticket-rush", {
        questId: qId,
        branchName: `feature/${qId}`,
      });
      assert.equal(readCheckoutLease(guildRoot, "ticket-rush")?.questId, qId);

      const res = releaseCheckoutLease(guildRoot, "ticket-rush", qId);
      assert.equal(res.released, true);
      assert.equal(readCheckoutLease(guildRoot, "ticket-rush"), null);
    }

    // Releasing when no lease exists is a safe no-op
    assert.equal(releaseCheckoutLease(guildRoot, "ticket-rush", "quest-none").released, false);
  });
});

describe("concurrency-safe serialized store writes (withQuestStoreLock)", () => {
  it("serializes 20 concurrent state updates and chronicle appends with monotonic seq and error isolation", async () => {
    const guildRoot = makeTempDir();
    const initial = sampleState(guildRoot);
    const { questDir } = initQuestStore(guildRoot, initial);

    // Enqueue 20 concurrent updater writes + 20 concurrent event appends + 1 throwing task
    const throwingTask = withQuestStoreLock(questDir, async () => {
      throw new Error("simulated queued failure");
    });

    const statePromises = Array.from({ length: 20 }, (_, i) =>
      writeStateSerialized(questDir, (latest) => {
        if (!latest.artificer) {
          latest.artificer = { tasks: {} };
        }
        latest.artificer.tasks[`task-${i}`] = { done: true, index: i };
        return latest;
      })
    );

    const eventPromises = Array.from({ length: 20 }, (_, i) =>
      appendEventSerialized(questDir, {
        questId: initial.questId,
        eventType: "worker_completed",
        fromState: "IMPLEMENTING",
        toState: "IMPLEMENTING",
        actor: "artificer",
        attempt: 1,
        waveIndex: 1,
        waveTotal: 1,
        taskId: `task-${i}`,
        summary: `Worker ${i} done`,
      })
    );

    await assert.rejects(() => throwingTask, /simulated queued failure/);
    await Promise.all([...statePromises, ...eventPromises]);

    const finalState = readState(questDir);
    assert.equal(Object.keys(finalState.artificer.tasks).length, 20);
    for (let i = 0; i < 20; i += 1) {
      assert.equal(finalState.artificer.tasks[`task-${i}`].index, i);
    }

    const events = readEvents(questDir);
    assert.equal(events.length, 20);
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: 20 }, (_, i) => i + 1)
    );
  });

  it("persists valid goldfishConcurrency in createInitialState and falls back to 1 when omitted or out of range", () => {
    const guildRoot = makeTempDir();
    assert.equal(sampleState(guildRoot).goldfishConcurrency, 1);
    assert.equal(sampleState(guildRoot, { goldfishConcurrency: 2 }).goldfishConcurrency, 2);
    assert.equal(sampleState(guildRoot, { goldfishConcurrency: 4 }).goldfishConcurrency, 4);
    assert.equal(sampleState(guildRoot, { goldfishConcurrency: 0 }).goldfishConcurrency, 1);
    assert.equal(sampleState(guildRoot, { goldfishConcurrency: 5 }).goldfishConcurrency, 1);
    assert.equal(sampleState(guildRoot, { goldfishConcurrency: "bad" }).goldfishConcurrency, 1);
  });

  it("serializes concurrent Goldfish lens substeps, tokenUsage updates, and goldfish_completed events without data loss", async () => {
    const guildRoot = makeTempDir();
    const initial = sampleState(guildRoot, { goldfishConcurrency: 3 });
    initial.substeps["1"] = { mode: "initial", lenses: {} };
    const { questDir } = initQuestStore(guildRoot, initial);

    const lenses = ["zoom-out", "design", "readiness", "combined"];
    const ops = [];

    for (const lens of lenses) {
      ops.push(
        writeStateSerialized(questDir, (latest) => {
          recordTokenUsageInState(latest, {
            ts: new Date().toISOString(),
            persona: "goldfish",
            task: `goldfish-${lens}`,
            stage: "ANALYZING",
            revision: 1,
            adapter: "mock",
            status: "ok",
            durationMs: 120,
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              thinkingTokens: 0,
              cacheReadTokens: 0,
              totalTokens: 150,
              estimated: false,
            },
          });
          return latest;
        })
      );
      ops.push(
        writeStateSerialized(questDir, (latest) => {
          latest.substeps["1"].lenses[lens] = {
            path: `artifacts/goldfish-${lens}.md`,
            sha256: `sha-${lens}`,
          };
          return latest;
        })
      );
      ops.push(
        appendEventSerialized(questDir, {
          questId: initial.questId,
          eventType: "goldfish_completed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          actor: "goldfish",
          step: `goldfish-${lens}`,
          lens,
          attempt: 1,
          status: "ok",
          summary: `Goldfish ${lens} completed`,
        })
      );
    }

    await Promise.all(ops);

    const saved = readState(questDir);
    assert.deepEqual(Object.keys(saved.substeps["1"].lenses).sort(), [...lenses].sort());
    for (const lens of lenses) {
      assert.equal(saved.substeps["1"].lenses[lens].sha256, `sha-${lens}`);
    }
    assert.equal(saved.tokenUsage.totals.calls, lenses.length);
    assert.equal(saved.tokenUsage.totals.totalTokens, lenses.length * 150);

    const events = readEvents(questDir);
    assert.equal(events.length, lenses.length);
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3, 4]
    );
  });
});

describe("per-quest process locks, repo git lock, and worktree slot leases", () => {
  it("acquireQuestProcessLock isolates sibling quests on the same repo while blocking duplicate questId runs", async () => {
    const guildRoot = makeTempDir();
    const s1 = sampleState(guildRoot, { issueNumber: 10, checkoutMode: "worktree" });
    const s2 = sampleState(guildRoot, { issueNumber: 11, checkoutMode: "worktree" });
    assert.equal(s1.checkoutMode, "worktree");
    assert.equal(s1.worktree, null);

    const q1 = initQuestStore(guildRoot, s1);
    const q2 = initQuestStore(guildRoot, s2);

    const lock1 = await acquireQuestProcessLock(q1.questDir, {
      repoSlug: "ticket-rush",
      canonicalRepoPath: "d:/repos/ticket-rush",
      questId: s1.questId,
    });
    const lock2 = await acquireQuestProcessLock(q2.questDir, {
      repoSlug: "ticket-rush",
      canonicalRepoPath: "d:/repos/ticket-rush",
      questId: s2.questId,
    });

    assert.equal(await isProcessLockFileAlive(lock1.lockPath), true);
    assert.equal(await isProcessLockFileAlive(lock2.lockPath), true);

    await assert.rejects(
      () =>
        acquireQuestProcessLock(q1.questDir, {
          repoSlug: "ticket-rush",
          canonicalRepoPath: "d:/repos/ticket-rush",
          questId: s1.questId,
        }),
      (err) => err.code === "LOCK_HELD"
    );

    lock1.release();
    lock2.release();
    assert.equal(await isProcessLockFileAlive(lock1.lockPath), false);
  });

  it("withRepoGitLock serializes concurrent async callers in the same process and reclaims stale locks", async () => {
    const guildRoot = makeTempDir();
    const repoSlug = "ticket-rush";
    const lockPath = path.join(guildRoot, "quests", repoSlug, ".git-ops.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    // Plant a dead-PID lock to confirm stale reclamation
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, startedAtUtc: "2020-01-01T00:00:00.000Z", token: "stale" }),
      "utf8"
    );

    let active = 0;
    let maxConcurrent = 0;
    const order = [];

    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        withRepoGitLock(guildRoot, repoSlug, async () => {
          active += 1;
          maxConcurrent = Math.max(maxConcurrent, active);
          order.push(`start-${n}`);
          await new Promise((r) => {
            setTimeout(r, 25);
          });
          order.push(`end-${n}`);
          active -= 1;
        })
      )
    );

    assert.equal(maxConcurrent, 1);
    assert.equal(order.length, 8);
    assert.equal(fs.existsSync(lockPath), false);

    // Cross-PID Windows liveness throttling check
    let psCalls = 0;
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid + 9999, startedAtUtc: nowIso, token: "other-proc" }),
      "utf8"
    );
    await assert.rejects(
      () =>
        withRepoGitLock(guildRoot, repoSlug, async () => {}, {
          timeoutMs: 180,
          staleCheckIntervalMs: 5000,
          lockOptions: {
            platform: "win32",
            getWindowsProcessStartTimeUtc: async () => {
              psCalls += 1;
              return nowIso;
            },
          },
        }),
      (err) => err.code === "GIT_LOCK_TIMEOUT"
    );
    assert.equal(psCalls, 1, "Cross-PID Windows check should be throttled within staleCheckIntervalMs");
    fs.unlinkSync(lockPath);
  });

  it("manages atomic worktree slot leases, reuses lowest free slot, recovers corrupt files, and enforces limits", async () => {
    const guildRoot = makeTempDir();
    const repoSlug = "ticket-rush";
    const leasesDir = path.join(guildRoot, "quests", repoSlug, "leases");
    fs.mkdirSync(leasesDir, { recursive: true });

    // Plant a corrupt 0-byte slot-1.json that must be reclaimed cleanly
    fs.writeFileSync(path.join(leasesDir, "slot-1.json"), "", "utf8");
    assert.deepEqual(listWorktreeLeases(guildRoot, repoSlug), []);

    // Concurrent acquisitions for distinct branches allocate distinct slots
    const [l1, l2] = await Promise.all([
      acquireWorktreeLease(guildRoot, repoSlug, {
        questId: "q-1",
        branchName: "feature/issue-1-a",
        worktreePath: "/wt/1",
        maxSlots: 2,
      }),
      acquireWorktreeLease(guildRoot, repoSlug, {
        questId: "q-2",
        branchName: "feature/issue-2-b",
        worktreePath: "/wt/2",
        maxSlots: 2,
      }),
    ]);

    assert.deepEqual([l1.slot, l2.slot].sort((a, b) => a - b), [1, 2]);
    assert.equal(readWorktreeLease(guildRoot, repoSlug, "q-1")?.slot, l1.slot);

    // Same questId update modifies compose metadata atomically
    const updated = await acquireWorktreeLease(guildRoot, repoSlug, {
      questId: "q-1",
      branchName: "feature/issue-1-a",
      worktreePath: "/wt/1",
      composeProject: "ticket-rush-q1",
      portEnv: { API_PORT: "4100" },
      maxSlots: 2,
      update: true,
    });
    assert.equal(updated.slot, l1.slot);
    assert.equal(updated.composeProject, "ticket-rush-q1");
    assert.deepEqual(updated.portEnv, { API_PORT: "4100" });

    // Different quest on same branch -> BRANCH_LEASE_CONFLICT
    await assert.rejects(
      () =>
        acquireWorktreeLease(guildRoot, repoSlug, {
          questId: "q-3",
          branchName: "feature/issue-1-a",
          worktreePath: "/wt/3",
          maxSlots: 4,
        }),
      (err) => err.code === "BRANCH_LEASE_CONFLICT"
    );

    // Exhausted slots -> WORKTREE_SLOTS_EXHAUSTED
    await assert.rejects(
      () =>
        acquireWorktreeLease(guildRoot, repoSlug, {
          questId: "q-3",
          branchName: "feature/issue-3-c",
          worktreePath: "/wt/3",
          maxSlots: 2,
        }),
      (err) => err.code === "WORKTREE_SLOTS_EXHAUSTED"
    );

    // Release slot 1 and verify lowest slot is reused
    const released = await releaseWorktreeLease(guildRoot, repoSlug, l1.slot === 1 ? "q-1" : "q-2");
    assert.equal(released.released, true);
    assert.equal(released.slot, 1);

    const l3 = await acquireWorktreeLease(guildRoot, repoSlug, {
      questId: "q-3",
      branchName: "feature/issue-3-c",
      worktreePath: "/wt/3",
      maxSlots: 2,
    });
    assert.equal(l3.slot, 1);
  });
});
