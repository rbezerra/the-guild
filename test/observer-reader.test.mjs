import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  EVENT_TYPES,
  appendEvent,
  createInitialState,
  initQuestStore,
  writeArtifact,
  writeState,
} from "../src/core/store.mjs";
import { DEFAULT_RETRY_LIMITS } from "../src/core/validators.mjs";
import {
  buildQuestViewModel,
  projectReplayViewModel,
  sanitizeHttpUrl,
  truncateText,
} from "../src/observer/public/viewmodel.js";
import {
  createEventTailer,
  discoverQuestArtifacts,
  isValidQuestId,
  listQuestsEnriched,
  loadObserverSecrets,
  loadQuestDetail,
  loadRepoRetryLimits,
  readQuestArtifactPreview,
  readQuestStateSafe,
  readRepoLockInfo,
  resolveQuestDirectory,
} from "../src/observer/reader.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-observer-reader-") {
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

function createSampleQuest(guildRoot, overrides = {}) {
  const repoSlug = overrides.repoSlug ?? "the-guild";
  const issueNumber = overrides.issueNumber ?? 9;
  const questId = overrides.questId ?? `${repoSlug}-issue-${issueNumber}-20261207-155159-7302`;
  const now = overrides.now ?? new Date("2026-12-07T15:51:59.000Z");

  const initial = createInitialState({
    questId,
    repoSlug,
    adapter: "agy",
    model: "gemini-2.5-pro",
    effort: "high",
    paladinEnabled: overrides.paladinEnabled ?? true,
    illusionistEnabled: overrides.illusionistEnabled ?? true,
    lenses: overrides.lenses ?? ["zoom-out", "design", "readiness"],
    baseBranch: "main",
    branchName: overrides.branchName ?? `feature/issue-${issueNumber}-visual-observer`,
    issueSnapshot: {
      number: issueNumber,
      title: overrides.title ?? "Build optional 16-bit RPG Guild Hall local web UI",
      body: overrides.body ?? "Issue description text",
      labels: overrides.labels ?? ["enhancement"],
      state: "OPEN",
      url: overrides.url ?? `https://github.com/acme/${repoSlug}/issues/${issueNumber}`,
    },
    now,
  });

  if (overrides.statePatch) {
    Object.assign(initial, overrides.statePatch);
  }

  return initQuestStore(guildRoot, initial);
}

describe("observer/reader: quest discovery, caching, ambiguity, and tolerant state reading", () => {
  it("handles missing quests/ directory gracefully and discovers multiple quests sorted by updatedAt", async () => {
    const guildRoot = makeTempDir();
    assert.deepEqual(await listQuestsEnriched(guildRoot), []);

    const q1 = createSampleQuest(guildRoot, {
      repoSlug: "repo-a",
      issueNumber: 1,
      questId: "repo-a-issue-1-20261201-100000-aaaa",
      now: new Date("2026-12-01T10:00:00.000Z"),
      labels: ["BoSs"],
    });
    const q2 = createSampleQuest(guildRoot, {
      repoSlug: "repo-b",
      issueNumber: 2,
      questId: "repo-b-issue-2-20261207-120000-bbbb",
      now: new Date("2026-12-07T12:00:00.000Z"),
    });

    // Add a corrupt state.json quest that should be ignored gracefully
    const corruptDir = path.join(guildRoot, "quests", "repo-b", "issue-99", "corrupt-quest-1");
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, "state.json"), "{not-valid-json", "utf8");

    const cache = new Map();
    const list1 = await listQuestsEnriched(guildRoot, { cache });
    assert.equal(list1.length, 2);
    assert.equal(list1[0].questId, q2.state.questId);
    assert.equal(list1[0].encounterKind, "monster");
    assert.equal(list1[1].questId, q1.state.questId);
    assert.equal(list1[1].encounterKind, "boss");
    assert.equal(cache.size, 2);

    // Repeat call uses cache for unchanged files
    const list2 = await listQuestsEnriched(guildRoot, { cache });
    assert.equal(list2.length, 2);
    assert.equal(list2[0].questId, q2.state.questId);
  });

  it("reports ambiguous questId across repos and resolves when repoSlugFilter is provided", () => {
    const guildRoot = makeTempDir();
    const sharedId = "shared-quest-20261207-120000-cafe";
    createSampleQuest(guildRoot, { repoSlug: "alpha", issueNumber: 1, questId: sharedId });
    createSampleQuest(guildRoot, { repoSlug: "beta", issueNumber: 1, questId: sharedId });

    const ambiguous = resolveQuestDirectory(guildRoot, sharedId);
    assert.equal(ambiguous.status, "ambiguous");
    assert.equal(ambiguous.matches.length, 2);

    const disambiguated = resolveQuestDirectory(guildRoot, sharedId, "beta");
    assert.equal(disambiguated.status, "ok");
    assert.equal(disambiguated.repoSlug, "beta");

    assert.equal(isValidQuestId("../evil"), false);
    assert.equal(isValidQuestId("valid-quest_1.0"), true);
  });

  it("readQuestStateSafe recovers asynchronously from transient EPERM/EBUSY errors", async () => {
    const guildRoot = makeTempDir();
    const { questDir } = createSampleQuest(guildRoot);
    let calls = 0;

    const res = await readQuestStateSafe(questDir, {
      retryDelayMs: 1,
      sleep: async () => {},
      readFile: async (p, enc) => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        if (calls === 2) {
          throw Object.assign(new Error("perm"), { code: "EPERM" });
        }
        return fs.promises.readFile(p, enc);
      },
    });

    assert.equal(res.ok, true);
    assert.equal(calls, 3);
    assert.equal(res.state.repoSlug, "the-guild");
  });

  it("detects live vs stale .proc.lock without modifying or deleting the lock file", () => {
    const guildRoot = makeTempDir();
    const { state } = createSampleQuest(guildRoot);
    const lockPath = path.join(guildRoot, "quests", state.repoSlug, ".proc.lock");
    const checkoutPath = path.join(guildRoot, "quests", state.repoSlug, "active-checkout.json");

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, questId: state.questId, repoSlug: state.repoSlug }) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      checkoutPath,
      JSON.stringify({ questId: state.questId, repoSlug: state.repoSlug, branchName: state.branchName }) + "\n",
      "utf8"
    );

    const liveInfo = readRepoLockInfo(guildRoot, state.repoSlug, state.questId);
    assert.equal(liveInfo.hasProcessLock, true);
    assert.equal(liveInfo.processLockStale, false);
    assert.equal(liveInfo.hasCheckoutLease, true);

    const liveVm = buildQuestViewModel({ state, lockInfo: liveInfo });
    assert.equal(liveVm.live.isLive, true);
    assert.equal(liveVm.live.processLockStale, false);

    // Simulate dead PID (ESRCH)
    const beforeContent = fs.readFileSync(lockPath, "utf8");
    const staleInfo = readRepoLockInfo(guildRoot, state.repoSlug, state.questId, {
      kill: () => {
        throw Object.assign(new Error("No such process"), { code: "ESRCH" });
      },
    });
    assert.equal(staleInfo.hasProcessLock, true);
    assert.equal(staleInfo.processLockStale, true);
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.readFileSync(lockPath, "utf8"), beforeContent);

    const staleVm = buildQuestViewModel({ state, lockInfo: staleInfo });
    assert.equal(staleVm.live.isLive, false);
    assert.equal(staleVm.live.processLockStale, true);
  });
});

describe("observer/reader: byte-safe incremental JSONL tailer", () => {
  it("tails incrementally, preserves split multi-byte UTF-8 characters, and recovers on truncation", () => {
    const guildRoot = makeTempDir();
    const { questDir, eventsPath } = createSampleQuest(guildRoot);

    const tailer = createEventTailer(eventsPath);
    assert.deepEqual(tailer.poll().added, []);

    // Append first event
    appendEvent(questDir, {
      eventType: "quest_started",
      actor: "guild",
      summary: "Started quest",
    });

    const p1 = tailer.poll();
    assert.equal(p1.reset, false);
    assert.equal(p1.added.length, 1);
    assert.equal(p1.lastSeq, 1);

    // No-op poll when unchanged
    const pIdle = tailer.poll();
    assert.equal(pIdle.added.length, 0);

    // Write a partial trailing JSON line split right inside the 4-byte emoji 🛑 (F0 9F 9B 91) and accented é (C3 A9)
    const unicodeLine =
      JSON.stringify({
        schemaVersion: 1,
        seq: 2,
        ts: "2026-12-07T16:00:00.000Z",
        eventType: "spec_ready",
        actor: "sage",
        summary: "Café checklist 🛑 ready — revisar!",
      }) + "\n";
    const fullBytes = Buffer.from(unicodeLine, "utf8");
    const emojiOffset = fullBytes.indexOf(Buffer.from("🛑", "utf8"));
    assert.ok(emojiOffset > 0);
    // Split mid-emoji (2 bytes into the 4-byte sequence)
    const part1 = fullBytes.subarray(0, emojiOffset + 2);
    const part2 = fullBytes.subarray(emojiOffset + 2);

    fs.appendFileSync(eventsPath, part1);
    const sizeBefore = fs.statSync(eventsPath).size;

    const pPartial = tailer.poll();
    assert.equal(pPartial.added.length, 0);
    assert.equal(pPartial.lastSeq, 1);
    assert.equal(fs.statSync(eventsPath).size, sizeBefore, "Observer must never modify events.jsonl");

    // Complete the line on disk
    fs.appendFileSync(eventsPath, part2);
    const pCompleted = tailer.poll();
    assert.equal(pCompleted.added.length, 1);
    assert.equal(pCompleted.added[0].seq, 2);
    assert.equal(pCompleted.added[0].summary, "Café checklist 🛑 ready — revisar!");
    assert.ok(!pCompleted.added[0].summary.includes("\uFFFD"));

    // Simulate repairChronicle() truncating/rewriting events.jsonl to a shorter file
    const rewrittenLine =
      JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        ts: "2026-12-07T16:05:00.000Z",
        eventType: "quest_started",
        actor: "guild",
        summary: "Truncated clean",
      }) + "\n";
    fs.writeFileSync(eventsPath, rewrittenLine, "utf8");

    const pReset = tailer.poll();
    assert.equal(pReset.reset, true);
    assert.equal(pReset.allEvents.length, 1);
    assert.equal(pReset.allEvents[0].summary, "Truncated clean");
    assert.equal(pReset.lastSeq, 1);
  });
});

describe("observer/reader: redaction defense-in-depth, retry limits, and path-jailed previews", () => {
  it("redacts secrets from env and guild.local.json across state, events, and artifacts", async () => {
    const guildRoot = makeTempDir();
    const customSecret = "super-secret-custom-token-987654321";
    const ghToken = "ghp_1234567890abcdefghij1234567890abcd";
    const pemKey = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEAtokenpayloadline1234567890",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");

    fs.writeFileSync(
      path.join(guildRoot, "guild.local.json"),
      JSON.stringify({ schemaVersion: 1, secretEnvVars: ["MY_CUSTOM_API_KEY"] }, null, 2),
      "utf8"
    );

    const secrets = loadObserverSecrets(guildRoot, {
      GH_TOKEN: ghToken,
      MY_CUSTOM_API_KEY: customSecret,
    });

    const { questDir, state } = createSampleQuest(guildRoot, {
      title: `Fix leak ${ghToken}`,
      body: `Contains ${customSecret}\n${pemKey}`,
      statePatch: {
        state: "BLOCKED_DM",
        interruptedState: "IMPLEMENTING",
        escalation: {
          reason: `Auth failure with ${customSecret}`,
          failedState: "IMPLEMENTING",
          summary: `Leaked ${ghToken}`,
          archiveDir: null,
          occurredAt: "2026-12-07T16:00:00.000Z",
        },
      },
    });

    // Write raw unredacted event line directly to test observer defense-in-depth
    fs.writeFileSync(
      path.join(questDir, "events.jsonl"),
      JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        ts: "2026-12-07T16:00:00.000Z",
        eventType: "quest_blocked",
        actor: "artificer",
        summary: `Failed with ${customSecret} and ${ghToken}`,
      }) + "\n",
      "utf8"
    );

    writeArtifact(questDir, "spec.md", `# Spec\nToken: ${customSecret}\n${pemKey}\n`);
    writeArtifact(
      questDir,
      "artifacts/gauntlet-report-1.json",
      JSON.stringify({
        schemaVersion: 1,
        attempt: 1,
        verdict: "FAIL",
        preflightOk: true,
        commands: [{ name: `cmd ${ghToken}`, required: true, exitCode: 1, durationMs: 100, passed: false }],
        excerpt: `Error: ${customSecret}`,
      })
    );

    const detail = await loadQuestDetail(guildRoot, state.questId, { secretValues: secrets });
    assert.equal(detail.ok, true);
    const serialized = JSON.stringify(detail);
    assert.ok(!serialized.includes(customSecret));
    assert.ok(!serialized.includes(ghToken));
    assert.ok(!serialized.includes("BEGIN RSA PRIVATE KEY"));
    assert.ok(detail.viewModel.encounter.title.includes("[REDACTED]"));
    assert.ok(detail.viewModel.encounter.bodyExcerpt.includes("[REDACTED]"));
    assert.ok(detail.viewModel.statusBanner.title.includes("[REDACTED]"));
    assert.ok(detail.events[0].summary.includes("[REDACTED]"));

    const specPreview = readQuestArtifactPreview(questDir, "spec.md", { secretValues: secrets });
    assert.equal(specPreview.ok, true);
    assert.ok(!specPreview.content.includes(customSecret));
    assert.ok(!specPreview.content.includes("BEGIN RSA PRIVATE KEY"));

    const gauntletPreview = readQuestArtifactPreview(questDir, "artifacts/gauntlet-report-1.json", {
      secretValues: secrets,
    });
    assert.equal(gauntletPreview.ok, true);
    assert.ok(!gauntletPreview.content.includes(customSecret));
    assert.ok(!JSON.stringify(gauntletPreview.parsedJson).includes(ghToken));
  });

  it("loads retryLimits from repos/<repoSlug>.json, merges grantedRetries, and falls back to defaults", () => {
    const guildRoot = makeTempDir();
    fs.mkdirSync(path.join(guildRoot, "repos"), { recursive: true });
    fs.writeFileSync(
      path.join(guildRoot, "repos", "custom-repo.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "custom-repo",
        baseBranch: "main",
        branchTemplate: "feat/{issue_number}-{slug}",
        commitStyle: "conventional",
        retryLimits: {
          spec: 7,
          illusionist: 4,
          gauntlet: 6,
          paladin: 3,
          maxArtificerAttempts: 8,
        },
        gauntlet: {
          commands: [{ name: "test", cmd: ["node", "-v"] }],
        },
      }),
      "utf8"
    );

    const customLimits = loadRepoRetryLimits(guildRoot, "custom-repo");
    assert.equal(customLimits.maxArtificerAttempts, 8);
    assert.equal(customLimits.gauntlet, 6);

    const fallbackLimits = loadRepoRetryLimits(guildRoot, "missing-repo");
    assert.deepEqual(fallbackLimits, { ...DEFAULT_RETRY_LIMITS });

    const vm = buildQuestViewModel({
      state: {
        questId: "q1",
        repoSlug: "custom-repo",
        state: "IMPLEMENTING",
        retryCounts: { artificerAttempts: 2, gauntlet: 1, spec: 1, illusionist: 0, paladin: 0 },
        grantedRetries: { artificerAttempts: 2, gauntlet: 0, spec: 0, illusionist: 0, paladin: 1 },
      },
      retryLimits: customLimits,
    });
    assert.equal(vm.retries.artificerAttempts.used, 2);
    assert.equal(vm.retries.artificerAttempts.baseLimit, 8);
    assert.equal(vm.retries.artificerAttempts.granted, 2);
    assert.equal(vm.retries.artificerAttempts.totalLimit, 10);
    assert.equal(vm.retries.paladin.totalLimit, 4);
  });

  it("enforces strict lexical-first, realpath-verified allowlist and UTF-8 safe truncation on previews", () => {
    const guildRoot = makeTempDir();
    const { questDir } = createSampleQuest(guildRoot);

    writeArtifact(questDir, "spec.md", "# Battle Plan\n- 🛑 Decision 1\n");
    writeArtifact(questDir, "design.md", "# Visual Spec\nClean design\n");
    writeArtifact(
      questDir,
      "artifacts/gauntlet-report-1.json",
      JSON.stringify({ schemaVersion: 1, attempt: 1, verdict: "PASS", preflightOk: true, commands: [] })
    );
    writeArtifact(
      questDir,
      "artifacts/review-report-2.json",
      JSON.stringify({ verdict: "APPROVE", summary: "Looks solid", findings: [] })
    );
    writeArtifact(questDir, "artifacts/artificer-attempt-1.md", "# Notes\nImplemented\n");
    writeArtifact(questDir, "drafts/article-en.md", "# Article EN\nContent\n");
    writeArtifact(questDir, "drafts/article-pt-BR.md", "# Artigo PT\nConteúdo\n");
    writeArtifact(questDir, "logs/run.log", "line 1\nline 2\n");

    // Create forbidden files on disk to verify 403
    const abortedEnvDir = path.join(questDir, "artifacts", "aborted-IMPLEMENTING-1", "files");
    fs.mkdirSync(abortedEnvDir, { recursive: true });
    fs.writeFileSync(path.join(abortedEnvDir, ".env"), "SECRET=123\n", "utf8");
    fs.writeFileSync(path.join(questDir, "spec.baseline.md"), "# baseline\n", "utf8");
    const nestedDir = path.join(questDir, "artifacts", "nested");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, "pr-body.md"), "nested", "utf8");

    // Outside file and sibling-prefix directory (questDir-evil)
    const outsideFile = path.join(path.dirname(questDir), "outside.txt");
    fs.writeFileSync(outsideFile, "outside secret", "utf8");
    const siblingEvilDir = `${questDir}-evil`;
    fs.mkdirSync(siblingEvilDir, { recursive: true });
    const siblingEvilFile = path.join(siblingEvilDir, "leak.md");
    fs.writeFileSync(siblingEvilFile, "sibling secret", "utf8");

    // Allowed reads succeed
    for (const allowed of [
      "spec.md",
      "design.md",
      "artifacts/gauntlet-report-1.json",
      "artifacts/review-report-2.json",
      "artifacts/artificer-attempt-1.md",
      "drafts/article-en.md",
      "logs/run.log",
    ]) {
      const res = readQuestArtifactPreview(questDir, allowed);
      assert.equal(res.ok, true, `Expected ${allowed} to be allowed`);
    }

    // Forbidden paths MUST return 403 (lexical check BEFORE existence check)
    for (const forbidden of [
      "../outside.txt",
      "../nonexistent.txt",
      outsideFile,
      "state.json",
      "spec.baseline.md",
      "design.baseline.md",
      "artifacts/aborted-IMPLEMENTING-1/files/.env",
      "artifacts/nested/pr-body.md",
      `../${path.basename(siblingEvilDir)}/leak.md`,
    ]) {
      const res = readQuestArtifactPreview(questDir, forbidden);
      assert.equal(res.ok, false);
      assert.equal(res.status, 403, `Expected 403 for ${forbidden}, got ${res.status}`);
    }

    // Missing allowlisted file returns 404
    const missingAllowed = readQuestArtifactPreview(questDir, "artifacts/pr-body.md");
    assert.equal(missingAllowed.ok, false);
    assert.equal(missingAllowed.status, 404);

    // Symlink escape test (guard for Windows environments without symlink privilege)
    const symlinkTarget = path.join(questDir, "artifacts", "pr-body.md");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(siblingEvilFile, symlinkTarget);
      symlinkCreated = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") {
        throw err;
      }
    }
    if (symlinkCreated) {
      const escaped = readQuestArtifactPreview(questDir, "artifacts/pr-body.md");
      assert.equal(escaped.ok, false);
      assert.equal(escaped.status, 403);
    }

    // Multi-byte UTF-8 safe truncation at maxBytes
    writeArtifact(questDir, "logs/unicode.log", "abc🛑def🛑ghi");
    // "abc" = 3 bytes, "🛑" = 4 bytes; maxBytes = 5 splits mid-emoji!
    const trunc = readQuestArtifactPreview(questDir, "logs/unicode.log", { maxBytes: 5 });
    assert.equal(trunc.ok, true);
    assert.equal(trunc.truncated, true);
    assert.equal(trunc.content, "abc");
    assert.ok(!trunc.content.includes("\uFFFD"));

    // Verify discoverQuestArtifacts parses Paladin attempt from filename, detects Bard drafts, and excludes aborted-*
    const discovered = discoverQuestArtifacts(questDir);
    const paladinEntry = discovered.find((a) => a.relPath === "artifacts/review-report-2.json");
    assert.ok(paladinEntry);
    assert.equal(paladinEntry.meta.attempt, 2);
    assert.equal(paladinEntry.meta.verdict, "APPROVE");

    const bardEntries = discovered.filter((a) => a.category === "bard");
    assert.deepEqual(
      bardEntries.map((a) => a.meta.lang),
      ["en", "pt-BR"]
    );
    assert.equal(
      discovered.some((a) => a.relPath.includes("aborted-") || a.relPath === "state.json"),
      false
    );
    // Ensure EVENT_TYPES includes the 4 new wave/worker chronicle events (22 total)
    assert.equal(EVENT_TYPES.length, 22);
  });

  it("allowlists wave artifacts with numeric (attempt, wave) sorting and blocks aborted wave dirs", () => {
    const guildRoot = makeTempDir();
    const { questDir } = createSampleQuest(guildRoot);

    writeArtifact(questDir, "artifacts/wave-plan-1.json", JSON.stringify({ mode: "waves", rationale: "r", waves: [] }));
    writeArtifact(questDir, "artifacts/attempt-1-wave-10.patch", "diff w10\n");
    writeArtifact(questDir, "artifacts/attempt-1-wave-2.patch", "diff w2\n");
    writeArtifact(questDir, "artifacts/artificer-attempt-1-w10-task-b.md", "notes w10\n");
    writeArtifact(questDir, "artifacts/artificer-attempt-1-w2-task-a.md", "notes w2\n");
    writeArtifact(questDir, "artifacts/aborted-IMPLEMENTING-1-w2/task-a/tracked.patch", "secret\n");

    const discovered = discoverQuestArtifacts(questDir);
    const wavePlan = discovered.find((a) => a.relPath === "artifacts/wave-plan-1.json");
    assert.ok(wavePlan);
    assert.equal(wavePlan.category, "artifacts");
    assert.equal(wavePlan.label, "Wave Plan #1");

    const wavePatches = discovered.filter((a) => /^artifacts\/attempt-1-wave-\d+\.patch$/.test(a.relPath));
    assert.deepEqual(
      wavePatches.map((a) => a.relPath),
      ["artifacts/attempt-1-wave-2.patch", "artifacts/attempt-1-wave-10.patch"]
    );
    assert.equal(wavePatches[0].label, "Attempt #1 Wave #2 Patch");
    assert.deepEqual(wavePatches[0].meta, { attempt: 1, wave: 2 });

    const workerNotes = discovered.filter((a) => /^artifacts\/artificer-attempt-1-w\d+/.test(a.relPath));
    assert.deepEqual(
      workerNotes.map((a) => a.relPath),
      ["artifacts/artificer-attempt-1-w2-task-a.md", "artifacts/artificer-attempt-1-w10-task-b.md"]
    );
    assert.equal(workerNotes[0].label, "Artificer Notes #1 W2 (task-a)");

    const previewOk = readQuestArtifactPreview(questDir, "artifacts/wave-plan-1.json");
    assert.equal(previewOk.ok, true);
    const previewBlocked = readQuestArtifactPreview(
      questDir,
      "artifacts/aborted-IMPLEMENTING-1-w2/task-a/tracked.patch"
    );
    assert.equal(previewBlocked.ok, false);
    assert.equal(previewBlocked.status, 403);
  });
});

describe("observer/viewmodel: shared RPG ViewModel & Replay projector", () => {
  it("derives ANALYZING sub-phases across initial, revise, and re_audit modes", () => {
    // 1. initial -> draft (Sage active)
    const vmDraft = buildQuestViewModel({
      state: {
        questId: "q",
        repoSlug: "r",
        state: "ANALYZING",
        specRevision: 1,
        lenses: ["zoom-out", "design", "readiness"],
        substeps: { "1": { mode: "initial", lenses: {} } },
      },
    });
    assert.equal(vmDraft.party.sage.status, "active");
    assert.equal(vmDraft.party.goldfish.status, "waiting");

    // 2. initial -> lenses (Goldfish active with 1/3)
    const vmLenses = buildQuestViewModel({
      state: {
        questId: "q",
        repoSlug: "r",
        state: "ANALYZING",
        specRevision: 1,
        lenses: ["zoom-out", "design", "readiness"],
        substeps: { "1": { mode: "initial", draft: { path: "artifacts/spec.draft.md" }, lenses: { "zoom-out": {} } } },
      },
    });
    assert.equal(vmLenses.party.goldfish.status, "active");
    assert.equal(vmLenses.party.goldfish.badge, "1/3");
    assert.equal(vmLenses.party.sage.status, "waiting");

    // 3. initial -> synthesize (Sage active, Goldfish done)
    const vmSynth = buildQuestViewModel({
      state: {
        questId: "q",
        repoSlug: "r",
        state: "ANALYZING",
        specRevision: 1,
        lenses: ["zoom-out", "design"],
        substeps: {
          "1": {
            mode: "initial",
            draft: {},
            lenses: { "zoom-out": {}, design: {} },
            summary: {},
          },
        },
      },
    });
    assert.equal(vmSynth.party.sage.status, "active");
    assert.equal(vmSynth.party.goldfish.status, "done");

    // 4. revise mode on specRevision 2 (Goldfish skipped/benched)
    const vmRevise = buildQuestViewModel({
      state: {
        questId: "q",
        repoSlug: "r",
        state: "ANALYZING",
        specRevision: 2,
        lenses: ["zoom-out", "design"],
        substeps: { "2": { mode: "revise", lenses: {} } },
      },
    });
    assert.equal(vmRevise.party.sage.status, "active");
    assert.equal(vmRevise.party.goldfish.status, "benched");

    // 5. re_audit mode -> after revise, Goldfish active
    const vmReAudit = buildQuestViewModel({
      state: {
        questId: "q",
        repoSlug: "r",
        state: "ANALYZING",
        specRevision: 2,
        lenses: ["zoom-out", "design"],
        substeps: { "2": { mode: "re_audit", revise: {}, lenses: {} } },
      },
    });
    assert.equal(vmReAudit.party.goldfish.status, "active");
    assert.equal(vmReAudit.party.goldfish.badge, "0/2");
  });

  it("handles all 14 FSM states, prUrl publishing fallback, URL sanitization, and Replay projection", () => {
    assert.equal(sanitizeHttpUrl("https://github.com/org/repo/pull/10"), "https://github.com/org/repo/pull/10");
    assert.equal(sanitizeHttpUrl("javascript:alert(1)"), "");
    assert.equal(sanitizeHttpUrl("file:///C:/secret.txt"), "");
    // Surrogate-pair safe truncation
    assert.equal(truncateText("ab🛑cd", 4), "ab…");

    const allStates = [
      "INIT",
      "ANALYZING",
      "DESIGNING",
      "AWAITING_SPEC_APPROVAL",
      "IMPLEMENTING",
      "GAUNTLET",
      "PALADIN",
      "PR_PUBLISHING",
      "AWAITING_PR_APPROVAL",
      "PAUSED_QUOTA",
      "BLOCKED_DM",
      "COMPLETED",
      "ABORTED",
      "FAILED",
    ];

    for (const fsmState of allStates) {
      const vm = buildQuestViewModel({
        state: {
          questId: "q-all",
          repoSlug: "the-guild",
          state: fsmState,
          interruptedState: fsmState === "PAUSED_QUOTA" || fsmState === "BLOCKED_DM" ? "IMPLEMENTING" : null,
          illusionistEnabled: true,
          paladinEnabled: true,
          issueSnapshot: { number: 9, title: "Boss fight", labels: ["boss"] },
          publishing:
            fsmState === "PR_PUBLISHING"
              ? { prNumber: 42, prUrl: "https://github.com/org/repo/pull/42" }
              : {},
          escalation: fsmState === "BLOCKED_DM" ? { reason: "RETRY_EXHAUSTED", failedState: "GAUNTLET" } : {},
        },
        artifacts: fsmState === "COMPLETED" ? [{ relPath: "drafts/article-pt-BR.md" }] : [],
      });

      assert.equal(vm.state, fsmState);
      assert.equal(vm.encounter.kind, "boss");
      assert.equal(vm.stagePipeline.stages.length, 9);
      assert.ok(vm.statusBanner.title.length > 0);
      if (fsmState === "PR_PUBLISHING") {
        assert.equal(vm.pr.number, 42);
        assert.equal(vm.pr.url, "https://github.com/org/repo/pull/42");
      }
      if (fsmState === "COMPLETED") {
        assert.equal(vm.encounter.hpPercent, 0);
        assert.equal(vm.encounter.posture, "defeated");
        assert.equal(vm.party.bard.status, "done");
        assert.equal(vm.party.bard.badge, "pt-BR");
      }
      if (fsmState === "PAUSED_QUOTA") {
        assert.equal(vm.party.artificer.status, "paused");
      }
      if (fsmState === "BLOCKED_DM") {
        assert.equal(vm.party.artificer.status, "blocked");
      }
    }

    // Replay projection across a multi-stage chronicle
    const baseVm = buildQuestViewModel({
      state: {
        questId: "q-replay",
        repoSlug: "the-guild",
        state: "COMPLETED",
        illusionistEnabled: true,
        paladinEnabled: true,
        lenses: ["zoom-out", "design"],
        issueSnapshot: { number: 9, title: "Guild Hall", labels: ["boss"] },
        pr: { number: 17, url: "https://github.com/org/repo/pull/17", state: "MERGED" },
      },
      artifacts: [{ relPath: "drafts/article-en.md" }],
    });

    const events = [
      { seq: 1, ts: "2026-12-07T15:00:00Z", eventType: "quest_started", actor: "guild" },
      { seq: 2, ts: "2026-12-07T15:01:00Z", eventType: "spec_ready", actor: "sage" },
      { seq: 3, ts: "2026-12-07T15:02:00Z", eventType: "illusionist_completed", actor: "illusionist" },
      { seq: 4, ts: "2026-12-07T15:03:00Z", eventType: "spec_approved", actor: "dm" },
      { seq: 5, ts: "2026-12-07T15:04:00Z", eventType: "attempt_started", actor: "artificer", attempt: 1 },
      { seq: 6, ts: "2026-12-07T15:05:00Z", eventType: "attempt_checkpointed", actor: "artificer" },
      { seq: 7, ts: "2026-12-07T15:06:00Z", eventType: "gauntlet_failed", actor: "gauntlet" },
      { seq: 8, ts: "2026-12-07T15:07:00Z", eventType: "gauntlet_passed", actor: "gauntlet" },
      { seq: 9, ts: "2026-12-07T15:08:00Z", eventType: "paladin_reviewed", actor: "paladin", verdict: "APPROVE" },
      { seq: 10, ts: "2026-12-07T15:09:00Z", eventType: "pr_opened", actor: "guild", prNumber: 17 },
      { seq: 11, ts: "2026-12-07T15:10:00Z", eventType: "quest_terminal", actor: "guild", terminalState: "COMPLETED" },
    ];

    const stepDesign = projectReplayViewModel({ baseViewModel: baseVm, events, upToIndex: 1 });
    assert.equal(stepDesign.state, "DESIGNING");
    assert.equal(stepDesign.party.illusionist.status, "active");

    const stepFail = projectReplayViewModel({ baseViewModel: baseVm, events, upToIndex: 6 });
    assert.equal(stepFail.state, "IMPLEMENTING");
    assert.equal(stepFail.party.artificer.status, "retrying");
    assert.equal(stepFail.retries.gauntlet.used, 1);
    assert.equal(stepFail.encounter.posture, "counter");

    const stepEnd = projectReplayViewModel({ baseViewModel: baseVm, events, upToIndex: 10 });
    assert.equal(stepEnd.state, "COMPLETED");
    assert.equal(stepEnd.encounter.hpPercent, 0);
    assert.equal(stepEnd.encounter.posture, "defeated");
    assert.equal(stepEnd.hasBardDraft, true);
  });

  it("projects wave_plan_ready, wave_started, worker_completed, and wave_checkpointed with attempt #1 in Replay Battle", () => {
    const baseVm = buildQuestViewModel({
      state: {
        questId: "q-waves",
        repoSlug: "the-guild",
        state: "COMPLETED",
        illusionistEnabled: false,
        paladinEnabled: false,
        lenses: ["combined"],
        issueSnapshot: { number: 22, title: "Parallel Artificer Waves", labels: ["enhancement"] },
      },
    });

    const events = [
      { seq: 1, ts: "2026-12-14T00:00:00Z", eventType: "quest_started", actor: "guild" },
      { seq: 2, ts: "2026-12-14T00:01:00Z", eventType: "spec_ready", actor: "sage" },
      { seq: 3, ts: "2026-12-14T00:02:00Z", eventType: "spec_approved", actor: "dm" },
      { seq: 4, ts: "2026-12-14T00:03:00Z", eventType: "attempt_started", actor: "guild", attempt: 1 },
      {
        seq: 5,
        ts: "2026-12-14T00:03:30Z",
        eventType: "wave_plan_ready",
        actor: "artificer",
        attempt: 1,
        mode: "waves",
        totalWaves: 3,
        maxWorkers: 2,
      },
      {
        seq: 6,
        ts: "2026-12-14T00:04:00Z",
        eventType: "wave_started",
        actor: "guild",
        attempt: 1,
        waveIndex: 1,
        waveTotal: 3,
        waveName: "foundation",
        waveKind: "foundation",
        workersTotal: 1,
        maxWorkers: 1,
      },
      {
        seq: 7,
        ts: "2026-12-14T00:05:00Z",
        eventType: "wave_checkpointed",
        actor: "artificer",
        attempt: 1,
        waveIndex: 1,
        waveTotal: 3,
        waveName: "foundation",
        status: "ok",
      },
      {
        seq: 8,
        ts: "2026-12-14T00:05:10Z",
        eventType: "wave_started",
        actor: "guild",
        attempt: 1,
        waveIndex: 2,
        waveTotal: 3,
        waveName: "parallel",
        waveKind: "parallel",
        workersTotal: 3,
        maxWorkers: 2,
      },
      {
        seq: 9,
        ts: "2026-12-14T00:06:00Z",
        eventType: "worker_completed",
        actor: "artificer",
        attempt: 1,
        waveIndex: 2,
        waveTotal: 3,
        taskId: "t-a",
        workersDone: 2,
        workersTotal: 3,
        status: "ok",
      },
      {
        seq: 10,
        ts: "2026-12-14T00:07:00Z",
        eventType: "attempt_checkpointed",
        actor: "artificer",
        attempt: 1,
      },
    ];

    const atPlan = projectReplayViewModel({ baseViewModel: baseVm, events, upToIndex: 4 });
    assert.equal(atPlan.state, "IMPLEMENTING");
    assert.equal(atPlan.party.artificer.badge, "attempt #1 · W1/3");
    assert.equal(atPlan.encounter.hpPercent, 75);

    const atWave1Done = projectReplayViewModel({ baseViewModel: baseVm, events, upToIndex: 6 });
    assert.equal(atWave1Done.state, "IMPLEMENTING");
    assert.equal(atWave1Done.party.artificer.badge, "attempt #1 · W1/3");
    assert.equal(atWave1Done.encounter.hpPercent, 67);

    const atWorkerDone = projectReplayViewModel({ baseViewModel: baseVm, events, upToIndex: 8 });
    assert.equal(atWorkerDone.state, "IMPLEMENTING");
    assert.equal(atWorkerDone.party.artificer.badge, "attempt #1 · W2/3");
    assert.equal(atWorkerDone.party.artificer.detail, "2/3 workers done");
    assert.ok(atWorkerDone.statusBanner.title.includes("Attempt #1"));

    const atAttemptDone = projectReplayViewModel({ baseViewModel: baseVm, events, upToIndex: 9 });
    assert.equal(atAttemptDone.state, "GAUNTLET");
    assert.equal(atAttemptDone.party.artificer.badge, "attempt #1");
  });
});
