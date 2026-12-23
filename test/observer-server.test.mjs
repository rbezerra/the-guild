import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { formatHelpText, parseGuildCliArgs, runGuildCli } from "../bin/guild.mjs";
import {
  appendEvent,
  createInitialState,
  initQuestStore,
  writeArtifact,
  writeState,
} from "../src/core/store.mjs";
import { recordTokenUsageInState } from "../src/core/usage.mjs";
import { openUrlInBrowser, runObserverCommand } from "../src/observer/command.mjs";
import { createObserverServer } from "../src/observer/server.mjs";

const tempDirs = [];
const activeServers = [];

function makeTempDir(prefix = "guild-observer-server-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    await srv.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function createSampleQuest(guildRoot, overrides = {}) {
  const repoSlug = overrides.repoSlug ?? "the-guild";
  const issueNumber = overrides.issueNumber ?? 9;
  const questId = overrides.questId ?? `${repoSlug}-issue-${issueNumber}-20261207-155159-7302`;
  const initial = createInitialState({
    questId,
    repoSlug,
    adapter: "agy",
    paladinEnabled: true,
    illusionistEnabled: true,
    lenses: ["zoom-out", "design"],
    baseBranch: "main",
    branchName: `feature/issue-${issueNumber}-ui`,
    issueSnapshot: {
      number: issueNumber,
      title: overrides.title ?? "Visual Observer integration test",
      body: "Body text",
      labels: overrides.labels ?? ["boss"],
      state: "OPEN",
      url: `https://github.com/acme/${repoSlug}/issues/${issueNumber}`,
    },
    now: new Date("2026-12-07T15:51:59.000Z"),
  });
  return initQuestStore(guildRoot, initial);
}

function rawHttpRequest({ port, host = "127.0.0.1", path: reqPath = "/", method = "GET", headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function openSseClient({ port, reqPath, headers = {} }) {
  const frames = [];
  let buffer = "";
  let resRef = null;
  let reqRef = null;
  const waiters = [];

  function notifyWaiters() {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(frames)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(frames);
      }
    }
  }

  function parseBlocks() {
    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx !== -1) {
      const rawBlock = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);

      if (rawBlock.trim().length > 0 && !rawBlock.startsWith(":")) {
        let event = "message";
        let id = null;
        const dataLines = [];
        for (const line of rawBlock.split("\n")) {
          if (line.startsWith("event:")) {
            event = line.slice(6).trim();
          } else if (line.startsWith("id:")) {
            id = line.slice(3).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
        const rawData = dataLines.join("\n");
        let data = rawData;
        try {
          data = JSON.parse(rawData);
        } catch {
          // keep raw string
        }
        frames.push({ event, id, data });
        notifyWaiters();
      }
      sepIdx = buffer.indexOf("\n\n");
    }
  }

  const ready = new Promise((resolve, reject) => {
    reqRef = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          ...headers,
        },
      },
      (res) => {
        resRef = res;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          parseBlocks();
        });
        resolve({ status: res.statusCode, headers: res.headers });
      }
    );
    reqRef.on("error", reject);
    reqRef.end();
  });

  function waitFor(predicate, timeoutMs = 4000) {
    if (predicate(frames)) {
      return Promise.resolve(frames);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE frame. Received: ${JSON.stringify(frames.map((f) => f.event))}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  }

  function close() {
    if (reqRef) reqRef.destroy();
    if (resRef) resRef.destroy();
  }

  return { ready, frames, waitFor, close };
}

function makeMemoryStream() {
  let out = "";
  return {
    write(chunk) {
      out += String(chunk);
      return true;
    },
    toString() {
      return out;
    },
  };
}

describe("observer/server: HTTP security, static assets, and REST API", () => {
  it("enforces Host header validation, read-only methods, CSP headers, static MIME types, and REST endpoints", async () => {
    const guildRoot = makeTempDir();
    const q1 = createSampleQuest(guildRoot);
    writeArtifact(q1.questDir, "spec.md", "# Spec\nRead-only artifact content\n");
    appendEvent(q1.questDir, { eventType: "quest_started", actor: "guild", summary: "Quest started" });
    appendEvent(q1.questDir, { eventType: "spec_ready", actor: "sage", summary: "Spec ready" });

    const stateMtimeBefore = fs.statSync(q1.statePath).mtimeMs;
    const eventsBefore = fs.readFileSync(q1.eventsPath, "utf8");

    const srv = createObserverServer({ guildRoot, host: "127.0.0.1", port: 0, pollIntervalMs: 60 });
    activeServers.push(srv);
    const { port } = await srv.start();

    // 1. DNS rebinding protection: evil Host header rejected with 403
    const evilHostRes = await rawHttpRequest({
      port,
      path: "/api/health",
      headers: { Host: "evil.example:4173" },
    });
    assert.equal(evilHostRes.status, 403);

    // 2. Read-only enforcement: POST/PUT/DELETE rejected with 405
    for (const method of ["POST", "PUT", "DELETE"]) {
      const mRes = await rawHttpRequest({ port, path: "/api/quests", method });
      assert.equal(mRes.status, 405);
      assert.equal(mRes.headers.allow, "GET, HEAD");
    }

    // 3. Static routes return 200, correct MIME types, and security headers
    const staticChecks = [
      ["/", "text/html"],
      ["/assets/styles.css", "text/css"],
      ["/assets/viewmodel.js", "application/javascript"],
      ["/assets/markdown.js", "application/javascript"],
      ["/assets/sprites.js", "application/javascript"],
      ["/assets/app.js", "application/javascript"],
    ];
    for (const [assetPath, expectedMime] of staticChecks) {
      const res = await rawHttpRequest({ port, path: assetPath });
      assert.equal(res.status, 200, `Expected 200 for ${assetPath}`);
      assert.ok(String(res.headers["content-type"]).includes(expectedMime));
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["referrer-policy"], "no-referrer");
      assert.ok(String(res.headers["content-security-policy"]).includes("default-src 'self'"));
      if (assetPath === "/") {
        assert.ok(res.body.includes('id="drawer-markdown"'));
      }
      if (assetPath === "/assets/app.js") {
        assert.ok(res.body.includes('from "/assets/markdown.js"'));
      }
    }

    // 4. REST API routes
    const health = await rawHttpRequest({ port, path: "/api/health" });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).mode, "read-only");

    const listRes = await rawHttpRequest({ port, path: "/api/quests" });
    assert.equal(listRes.status, 200);
    assert.equal(JSON.parse(listRes.body).quests.length, 1);

    const detailRes = await rawHttpRequest({ port, path: `/api/quests/${q1.state.questId}` });
    assert.equal(detailRes.status, 200);
    const detailBody = JSON.parse(detailRes.body);
    assert.equal(detailBody.viewModel.questId, q1.state.questId);
    assert.equal(detailBody.events.length, 2);

    const sinceRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q1.state.questId}/events?sinceSeq=1`,
    });
    assert.equal(sinceRes.status, 200);
    const sinceBody = JSON.parse(sinceRes.body);
    assert.equal(sinceBody.events.length, 1);
    assert.equal(sinceBody.events[0].seq, 2);

    // Artifact preview allowlist vs 403/404/400
    const specRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q1.state.questId}/artifact?path=spec.md`,
    });
    assert.equal(specRes.status, 200);
    assert.ok(JSON.parse(specRes.body).content.includes("Read-only artifact content"));

    const forbiddenRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q1.state.questId}/artifact?path=state.json`,
    });
    assert.equal(forbiddenRes.status, 403);

    const traversalRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q1.state.questId}/artifact?path=${encodeURIComponent("../missing.txt")}`,
    });
    assert.equal(traversalRes.status, 403);

    const missingArtifactRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q1.state.questId}/artifact?path=design.md`,
    });
    assert.equal(missingArtifactRes.status, 404);

    const invalidQuestRes = await rawHttpRequest({
      port,
      path: `/api/quests/${encodeURIComponent("..bad")}`,
    });
    assert.equal(invalidQuestRes.status, 400);

    const notFoundQuestRes = await rawHttpRequest({
      port,
      path: "/api/quests/nonexistent-quest-id",
    });
    assert.equal(notFoundQuestRes.status, 404);

    // 5. Ambiguous questId across two repos returns 409, resolved when ?repo= is passed
    const dupId = "dup-quest-20261207-120000-1111";
    createSampleQuest(guildRoot, { repoSlug: "repo-one", issueNumber: 1, questId: dupId });
    createSampleQuest(guildRoot, { repoSlug: "repo-two", issueNumber: 1, questId: dupId });

    const conflictRes = await rawHttpRequest({ port, path: `/api/quests/${dupId}` });
    assert.equal(conflictRes.status, 409);
    assert.equal(JSON.parse(conflictRes.body).matches.length, 2);

    const resolvedRes = await rawHttpRequest({ port, path: `/api/quests/${dupId}?repo=repo-two` });
    assert.equal(resolvedRes.status, 200);
    assert.equal(JSON.parse(resolvedRes.body).viewModel.repoSlug, "repo-two");

    // Verify quests/ files were never modified by any observer request
    assert.equal(fs.statSync(q1.statePath).mtimeMs, stateMtimeBefore);
    assert.equal(fs.readFileSync(q1.eventsPath, "utf8"), eventsBefore);
  });

  it("exposes Gold catalog and ViewModel ledger payloads on /api/quests and /api/quests/:questId read-only", async () => {
    const guildRoot = makeTempDir();

    const qMeasured = createSampleQuest(guildRoot, {
      repoSlug: "the-guild",
      issueNumber: 18,
      questId: "the-guild-issue-18-gold-api",
      title: "Gold API payload test",
    });
    recordTokenUsageInState(qMeasured.state, {
      persona: "sage",
      task: "sage-draft",
      durationMs: 3200,
      usage: {
        inputTokens: 2000,
        outputTokens: 600,
        thinkingTokens: 200,
        cacheReadTokens: 1200,
        totalTokens: 4000,
        estimated: false,
      },
    });
    recordTokenUsageInState(qMeasured.state, {
      persona: "artificer",
      task: "artificer-a1-w1-ui",
      durationMs: 9500,
      usage: {
        inputTokens: 5000,
        outputTokens: 1500,
        thinkingTokens: 500,
        cacheReadTokens: 2000,
        totalTokens: 9000,
        estimated: false,
      },
    });
    writeState(qMeasured.questDir, qMeasured.state);
    appendEvent(qMeasured.questDir, {
      eventType: "substep_completed",
      actor: "sage",
      step: "sage-draft",
      durationMs: 3200,
      usage: {
        inputTokens: 2000,
        outputTokens: 600,
        thinkingTokens: 200,
        cacheReadTokens: 1200,
        totalTokens: 4000,
        estimated: false,
      },
      summary: "Drafted spec",
    });
    appendEvent(qMeasured.questDir, {
      eventType: "invocation_failed",
      actor: "artificer",
      step: "artificer-plan-1",
      status: "rate_limited",
      summary: "Hit rate limit",
    });
    appendEvent(qMeasured.questDir, {
      eventType: "bard_completed",
      actor: "bard",
      step: "bard-en",
      lang: "en",
      artifactRefs: ["drafts/article-en.md"],
      summary: "Drafted en ballad",
    });

    const qEstimated = createSampleQuest(guildRoot, {
      repoSlug: "the-guild",
      issueNumber: 19,
      questId: "the-guild-issue-19-gold-est",
      title: "Estimated Gold API test",
    });
    recordTokenUsageInState(qEstimated.state, {
      persona: "sage",
      task: "sage-draft",
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, estimated: true },
    });
    writeState(qEstimated.questDir, qEstimated.state);

    const stateMtimeBefore = fs.statSync(qMeasured.statePath).mtimeMs;
    const eventsBefore = fs.readFileSync(qMeasured.eventsPath, "utf8");

    const srv = createObserverServer({ guildRoot, host: "127.0.0.1", port: 0, pollIntervalMs: 60 });
    activeServers.push(srv);
    const { port } = await srv.start();

    const listRes = await rawHttpRequest({ port, path: "/api/quests" });
    assert.equal(listRes.status, 200);
    const quests = JSON.parse(listRes.body).quests;
    const measuredRow = quests.find((q) => q.questId === "the-guild-issue-18-gold-api");
    const estimatedRow = quests.find((q) => q.questId === "the-guild-issue-19-gold-est");
    assert.ok(measuredRow);
    assert.equal(measuredRow.totalGold, 13000);
    assert.equal(measuredRow.goldEstimated, false);
    assert.ok(estimatedRow);
    assert.equal(estimatedRow.totalGold, 150);
    assert.equal(estimatedRow.goldEstimated, true);

    const detailRes = await rawHttpRequest({ port, path: "/api/quests/the-guild-issue-18-gold-api" });
    assert.equal(detailRes.status, 200);
    const detail = JSON.parse(detailRes.body);
    assert.equal(detail.viewModel.gold.total, 13000);
    assert.equal(detail.viewModel.gold.calls, 2);
    assert.equal(detail.viewModel.gold.estimated, false);
    assert.equal(detail.viewModel.gold.bottleneckPersona, "artificer");
    assert.equal(detail.viewModel.gold.bottleneckTask.task, "artificer-a1-w1-ui");
    assert.equal(detail.viewModel.party.artificer.gold.totalTokens, 9000);
    assert.equal(detail.viewModel.party.artificer.gold.isBottleneck, true);
    assert.equal(detail.viewModel.party.gauntlet.gold.totalTokens, 0);
    assert.equal(detail.events.length, 3);
    assert.equal(detail.events[0].usage.totalTokens, 4000);
    assert.equal(detail.events[1].eventType, "invocation_failed");
    assert.equal(detail.events[2].eventType, "bard_completed");
    assert.equal(detail.events[2].lang, "en");

    // Strictly read-only verification
    assert.equal(fs.statSync(qMeasured.statePath).mtimeMs, stateMtimeBefore);
    assert.equal(fs.readFileSync(qMeasured.eventsPath, "utf8"), eventsBefore);
  });

  it("returns structured redacted artifactRefs over REST & SSE, serves spec-rev previews, enforces strict allowlist casing, and stays read-only", async () => {
    const guildRoot = makeTempDir();
    const secretToken = "ghp_secret1234567890abcdefghij1234567890";
    const q = createSampleQuest(guildRoot, {
      repoSlug: "the-guild",
      issueNumber: 20,
      questId: "the-guild-issue-20-chronicle-refs",
      title: "Live Chronicle structured artifactRefs test",
    });

    writeArtifact(q.questDir, "artifacts/spec-rev-1.md", `# Spec Rev 1\nSecret: ${secretToken}\n`);
    writeArtifact(q.questDir, "artifacts/spec.draft.md", "# Spec Draft\n");
    fs.writeFileSync(path.join(q.questDir, "spec.baseline.md"), "# Baseline\n", "utf8");

    // Write raw event with structured artifactRefs containing a leaked secret inside name
    fs.writeFileSync(
      q.eventsPath,
      JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        ts: "2026-12-14T15:00:00.000Z",
        eventType: "spec_revised",
        actor: "sage",
        summary: "Archived spec revision 1",
        artifactRefs: [
          {
            name: `archived_spec_${secretToken}`,
            path: "artifacts/spec-rev-1.md",
            sha256: "1234567890abcdef1234567890abcdef",
          },
        ],
      }) + "\n",
      "utf8"
    );

    const stateMtimeBefore = fs.statSync(q.statePath).mtimeMs;
    const eventsBefore = fs.readFileSync(q.eventsPath, "utf8");

    const srv = createObserverServer({
      guildRoot,
      host: "127.0.0.1",
      port: 0,
      pollIntervalMs: 50,
      secretValues: [secretToken],
    });
    activeServers.push(srv);
    const { port } = await srv.start();

    // 1. REST /api/quests/:questId preserves structured artifactRefs with defense-in-depth redaction
    const detailRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q.state.questId}`,
    });
    assert.equal(detailRes.status, 200);
    assert.ok(!detailRes.body.includes(secretToken), "REST response must redact secrets inside artifactRefs");
    const detailBody = JSON.parse(detailRes.body);
    assert.equal(detailBody.events.length, 1);
    assert.deepEqual(detailBody.events[0].artifactRefs, [
      {
        name: "archived_spec_[REDACTED]",
        path: "artifacts/spec-rev-1.md",
        sha256: "1234567890abcdef1234567890abcdef",
      },
    ]);

    // 2. Artifact preview allows artifacts/spec-rev-1.md (redacted) and rejects uppercase dir & spec.baseline.md with 403
    const specRevRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q.state.questId}/artifact?path=${encodeURIComponent("artifacts/spec-rev-1.md")}`,
    });
    assert.equal(specRevRes.status, 200);
    const specRevBody = JSON.parse(specRevRes.body);
    assert.ok(specRevBody.content.includes("Spec Rev 1"));
    assert.ok(specRevBody.content.includes("[REDACTED]"));
    assert.ok(!specRevBody.content.includes(secretToken));

    const upperDirRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q.state.questId}/artifact?path=${encodeURIComponent("ARTIFACTS/spec.draft.md")}`,
    });
    assert.equal(upperDirRes.status, 403);

    const baselineRes = await rawHttpRequest({
      port,
      path: `/api/quests/${q.state.questId}/artifact?path=${encodeURIComponent("spec.baseline.md")}`,
    });
    assert.equal(baselineRes.status, 403);

    // 3. Static JS assets serve cleanly with updated chronicle helpers
    const appJsRes = await rawHttpRequest({ port, path: "/assets/app.js" });
    assert.equal(appJsRes.status, 200);
    assert.ok(appJsRes.body.includes("normalizeArtifactRefs"));
    assert.ok(!appJsRes.body.includes("ALLOWLISTED_REF_PATTERNS"));

    const vmJsRes = await rawHttpRequest({ port, path: "/assets/viewmodel.js" });
    assert.equal(vmJsRes.status, 200);
    assert.ok(vmJsRes.body.includes("export function normalizeArtifactRefs"));
    assert.ok(vmJsRes.body.includes("export function validateArtifactRelPath"));

    // Verify strictly read-only invariant before mutating for SSE test
    assert.equal(fs.statSync(q.statePath).mtimeMs, stateMtimeBefore);
    assert.equal(fs.readFileSync(q.eventsPath, "utf8"), eventsBefore);

    // 4. Live SSE snapshot & chronicle frames return structured redacted artifactRefs
    const sse = openSseClient({
      port,
      reqPath: `/api/stream?questId=${encodeURIComponent(q.state.questId)}`,
    });
    try {
      const init = await sse.ready;
      assert.equal(init.status, 200);
      await sse.waitFor((fsList) => fsList.some((f) => f.event === "snapshot"));

      const snapFrame = sse.frames.find((f) => f.event === "snapshot");
      assert.ok(!JSON.stringify(snapFrame.data).includes(secretToken));
      assert.deepEqual(snapFrame.data.events[0].artifactRefs, [
        {
          name: "archived_spec_[REDACTED]",
          path: "artifacts/spec-rev-1.md",
          sha256: "1234567890abcdef1234567890abcdef",
        },
      ]);

      // Append a live structured chronicle event containing a secret in artifactRefs
      fs.appendFileSync(
        q.eventsPath,
        JSON.stringify({
          schemaVersion: 1,
          seq: 2,
          ts: "2026-12-14T15:01:00.000Z",
          eventType: "gauntlet_passed",
          actor: "gauntlet",
          summary: "All checks passed",
          artifactRefs: [
            {
              name: `gauntlet_report_${secretToken}`,
              path: "artifacts/gauntlet-report-1.json",
              sha256: "fedcba9876543210fedcba9876543210",
            },
            {
              name: "gauntlet_log_1",
              path: "logs/gauntlet-1.log",
              sha256: "00112233445566778899aabbccddeeff",
            },
          ],
        }) + "\n",
        "utf8"
      );

      await sse.waitFor((fsList) => fsList.some((f) => f.event === "chronicle" && f.data?.seq === 2));
      const chronicleFrame = sse.frames.find((f) => f.event === "chronicle" && f.data?.seq === 2);
      assert.ok(!JSON.stringify(chronicleFrame.data).includes(secretToken));
      assert.deepEqual(chronicleFrame.data.artifactRefs, [
        {
          name: "gauntlet_report_[REDACTED]",
          path: "artifacts/gauntlet-report-1.json",
          sha256: "fedcba9876543210fedcba9876543210",
        },
        {
          name: "gauntlet_log_1",
          path: "logs/gauntlet-1.log",
          sha256: "00112233445566778899aabbccddeeff",
        },
      ]);
    } finally {
      sse.close();
    }

    assert.equal(fs.statSync(q.statePath).mtimeMs, stateMtimeBefore);
  });
});

describe("observer/server & watcher: live SSE streaming, Last-Event-ID, lazy watch, and removal", () => {
  it("streams live chronicle/state frames with strict SSE id: framing and deduplicates via Last-Event-ID", async () => {
    const guildRoot = makeTempDir();
    const q = createSampleQuest(guildRoot);
    appendEvent(q.questDir, { eventType: "quest_started", actor: "guild", summary: "Booted" });

    const srv = createObserverServer({ guildRoot, host: "127.0.0.1", port: 0, pollIntervalMs: 50 });
    activeServers.push(srv);
    const { port } = await srv.start();

    const sse1 = openSseClient({
      port,
      reqPath: `/api/stream?questId=${encodeURIComponent(q.state.questId)}`,
    });
    try {
      const init = await sse1.ready;
      assert.equal(init.status, 200);

      await sse1.waitFor((fsList) => fsList.some((f) => f.event === "snapshot"));

      // Verify id: is omitted on quest_list and snapshot
      const qlFrame = sse1.frames.find((f) => f.event === "quest_list");
      const snapFrame = sse1.frames.find((f) => f.event === "snapshot");
      assert.equal(qlFrame.id, null);
      assert.equal(snapFrame.id, null);
      assert.equal(snapFrame.data.events.length, 1);

      // Mutate quest store via core CLI helpers
      q.state.state = "ANALYZING";
      q.state.updatedAt = "2026-12-07T16:00:00.000Z";
      writeState(q.questDir, q.state);
      appendEvent(q.questDir, { eventType: "spec_ready", actor: "sage", summary: "Spec synthesized" });

      await sse1.waitFor(
        (fsList) =>
          fsList.some((f) => f.event === "chronicle" && f.data?.seq === 2) &&
          fsList.some((f) => f.event === "state" && f.data?.viewModel?.state === "ANALYZING")
      );

      // Assert strict SSE id: contract across ALL received frames
      for (const frame of sse1.frames) {
        if (frame.event === "chronicle") {
          assert.equal(frame.id, String(frame.data.seq));
        } else {
          assert.equal(frame.id, null, `Unexpected id on non-chronicle frame "${frame.event}"`);
        }
      }
    } finally {
      sse1.close();
    }

    // Reconnect with Last-Event-ID: 1 -> should receive incremental snapshot + only seq > 1 chronicle
    const sse2 = openSseClient({
      port,
      reqPath: `/api/stream?questId=${encodeURIComponent(q.state.questId)}`,
      headers: { "Last-Event-ID": "1" },
    });
    try {
      await sse2.ready;
      await sse2.waitFor((fsList) => fsList.some((f) => f.event === "chronicle" && f.data?.seq === 2));

      const snap2 = sse2.frames.find((f) => f.event === "snapshot");
      assert.equal(snap2.data.incremental, true);
      assert.equal(snap2.id, null);

      const chronicleSeqs = sse2.frames
        .filter((f) => f.event === "chronicle")
        .map((f) => f.data.seq);
      assert.deepEqual(chronicleSeqs, [2]);
    } finally {
      sse2.close();
    }
  });

  it("lazily detects quests/ created after startup and emits removed when a subscribed quest is deleted", async () => {
    const guildRoot = makeTempDir();
    // Note: quests/ does NOT exist yet when server boots
    const srv = createObserverServer({ guildRoot, host: "127.0.0.1", port: 0, pollIntervalMs: 50 });
    activeServers.push(srv);
    const { port } = await srv.start();

    const globalSse = openSseClient({ port, reqPath: "/api/stream" });
    let questSse = null;
    try {
      await globalSse.ready;
      await globalSse.waitFor((fsList) => fsList.some((f) => f.event === "quest_list"));
      assert.deepEqual(globalSse.frames[0].data.quests, []);

      // Create quests/ and first quest AFTER server startup
      const q = createSampleQuest(guildRoot);
      await globalSse.waitFor((fsList) =>
        fsList.some((f) => f.event === "quest_list" && f.data?.quests?.length === 1)
      );

      // Subscribe to the new quest and then delete its directory
      questSse = openSseClient({
        port,
        reqPath: `/api/stream?questId=${encodeURIComponent(q.state.questId)}`,
      });
      await questSse.ready;
      await questSse.waitFor((fsList) => fsList.some((f) => f.event === "snapshot"));

      fs.rmSync(q.questDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await questSse.waitFor((fsList) => fsList.some((f) => f.event === "removed"));
      const removedFrame = questSse.frames.find((f) => f.event === "removed");
      assert.equal(removedFrame.id, null);
      assert.equal(removedFrame.data.questId, q.state.questId);
    } finally {
      globalSse.close();
      if (questSse) questSse.close();
    }
  });
});

describe("observer/command & CLI wiring: browser launch, arg parsing, warning, and clean SIGINT shutdown", () => {
  it("openUrlInBrowser builds safe shell: false argv per platform and rejects non-HTTP(S) URLs", () => {
    const calls = [];
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { on() {}, unref() {} };
    };

    openUrlInBrowser("http://127.0.0.1:4173/?quest=a&repo=b", {
      spawnFn: fakeSpawn,
      platform: "win32",
    });
    assert.equal(calls[0].cmd, "rundll32.exe");
    assert.deepEqual(calls[0].args, [
      "url.dll,FileProtocolHandler",
      "http://127.0.0.1:4173/?quest=a&repo=b",
    ]);
    assert.equal(calls[0].opts.shell, false);

    openUrlInBrowser("http://127.0.0.1:4173/", { spawnFn: fakeSpawn, platform: "darwin" });
    assert.equal(calls[1].cmd, "open");
    assert.deepEqual(calls[1].args, ["http://127.0.0.1:4173/"]);
    assert.equal(calls[1].opts.shell, false);

    openUrlInBrowser("https://example.test/ui", { spawnFn: fakeSpawn, platform: "linux" });
    assert.equal(calls[2].cmd, "xdg-open");
    assert.deepEqual(calls[2].args, ["https://example.test/ui"]);
    assert.equal(calls[2].opts.shell, false);

    assert.throws(() => openUrlInBrowser("file:///etc/passwd", { spawnFn: fakeSpawn }));
    assert.throws(() => openUrlInBrowser("javascript:alert(1)", { spawnFn: fakeSpawn }));
  });

  it("parses guild ui CLI options, prints help text, warns on non-loopback host, and exits 0 cleanly on SIGINT", async () => {
    const parsed = parseGuildCliArgs([
      "ui",
      "--port",
      "4175",
      "--host",
      "127.0.0.1",
      "--quest",
      "my-quest-1",
      "--poll-ms",
      "250",
      "--open",
    ]);
    assert.equal(parsed.positionals[0], "ui");
    assert.equal(parsed.values.port, "4175");
    assert.equal(parsed.values.host, "127.0.0.1");
    assert.equal(parsed.values.quest, "my-quest-1");
    assert.equal(parsed.values["poll-ms"], "250");
    assert.equal(parsed.values.open, true);

    assert.ok(formatHelpText().includes("guild ui"));

    // Non-loopback host emits security warning on stderr
    const warnOut = makeMemoryStream();
    const warnErr = makeMemoryStream();
    const mockSignals = new EventEmitter();
    let stoppedMock = false;
    const warnResult = await runObserverCommand({
      guildRoot: makeTempDir(),
      values: { host: "0.0.0.0", port: "4173" },
      stdout: warnOut,
      stderr: warnErr,
      signalTarget: mockSignals,
      createServerFn: () => ({
        async start() {
          return { host: "0.0.0.0", port: 4173, url: "http://0.0.0.0:4173" };
        },
        async stop() {
          stoppedMock = true;
        },
      }),
      onReady: () => {
        setImmediate(() => mockSignals.emit("SIGINT"));
      },
    });
    assert.equal(warnResult.exitCode, 0);
    assert.equal(stoppedMock, true);
    assert.ok(warnErr.toString().includes("NO authentication"));

    // End-to-end `runGuildCli(["ui", "--port", "0", "--poll-ms", "100"])` cleanly awaits server.stop() and returns 0
    const guildRoot = makeTempDir();
    const cliOut = makeMemoryStream();
    const cliErr = makeMemoryStream();
    const cliSignals = new EventEmitter();
    let boundServer = null;

    const exitCode = await runGuildCli(["ui", "--port", "0", "--poll-ms", "100"], {
      guildRoot,
      stdout: cliOut,
      stderr: cliErr,
      signalTarget: cliSignals,
      onReady: ({ server }) => {
        boundServer = server;
        setImmediate(() => cliSignals.emit("SIGINT"));
      },
    });

    assert.equal(exitCode, 0);
    assert.equal(cliErr.toString(), "");
    assert.ok(cliOut.toString().includes("Listening on http://127.0.0.1:"));
    assert.ok(cliOut.toString().includes("stopped cleanly"));
    assert.equal(boundServer.getAddress(), null, "Server should be stopped after SIGINT");
  });
});
