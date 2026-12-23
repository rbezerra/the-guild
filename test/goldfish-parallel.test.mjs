import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseGuildCliArgs } from "../bin/guild.mjs";
import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { runQuestCommand } from "../src/commands/quest.mjs";
import {
  computeSha256,
  readEvents,
  readState,
  writeState,
} from "../src/core/store.mjs";
import {
  resumeQuest,
  reviseSpec,
  startQuest,
} from "../src/fsm/engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-gf-parallel-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMemoryStream() {
  const chunks = [];
  return {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    text() {
      return chunks.join("");
    },
  };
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

  rawGit(repoDir, ["init"]);
  rawGit(repoDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  rawGit(repoDir, ["config", "core.autocrlf", "false"]);
  rawGit(repoDir, ["config", "user.name", "Test User"]);
  rawGit(repoDir, ["config", "user.email", "test@example.com"]);

  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n*.log\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.mjs"), "export function value() { return 1; }\n", "utf8");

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
      commands: [{ name: "test", cmd: [process.execPath, "-e", "process.exit(0)"] }],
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

function makeBossGithub(overrides = {}) {
  const issue = {
    number: 4,
    title: "Support bounded parallel Goldfish lens execution",
    body: "Implement bounded parallel Goldfish lens execution with deterministic ordering.",
    labels: ["boss"],
    state: "OPEN",
    url: "https://github.com/example/sample-repo/issues/4",
    ...(overrides.issue ?? {}),
  };
  const state = {
    issue,
    issueComments: [],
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
    async commentOnIssue({ repoPath, issueNumber, bodyFile }) {
      const bodyText = fs.readFileSync(bodyFile, "utf8");
      state.issueComments.push({ repoPath, issueNumber: Number(issueNumber), bodyText });
      return {
        number: Number(issueNumber),
        url: `https://github.com/example/sample-repo/issues/${issueNumber}#issuecomment-${state.issueComments.length}`,
      };
    },
  };
  return { api, state };
}

const DRAFT_MD = "# Draft Battle Plan\n\nDetailed draft specification covering parallel Goldfish execution.";
const FINAL_SPEC_MD = "# Final Battle Plan\n\nSynthesized specification after Goldfish council audit.";

const LENS_OUTPUTS = {
  "zoom-out": [
    "# Goldfish Review (zoom-out)",
    "",
    "- [MAJOR] Keep default concurrency at 1 to protect rate-limit headroom.",
    "- [NIT] Clarify manifest schema description.",
    "",
  ].join("\n"),
  design: [
    "# Goldfish Review (design)",
    "",
    "- [BLOCKER] Serialize all state.json and events.jsonl writes under withQuestStoreLock.",
    "- [MAJOR] Ensure post-abort repo mutation rollback runs unconditionally.",
    "",
  ].join("\n"),
  readiness: [
    "# Goldfish Review (readiness)",
    "",
    "- [NIT] Document --goldfish-concurrency in README and CLI help text.",
    "",
  ].join("\n"),
};

function makeDispatcherScenario(count, handler) {
  return Array.from({ length: count }, () => handler);
}

describe("Bounded parallel Goldfish lens execution (Issue #4)", () => {
  it("preserves sequential execution by default (goldfishConcurrency omitted -> peak concurrency 1)", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeBossGithub();
    const sleepFn = async () => {};

    let inFlight = 0;
    let peakInFlight = 0;
    const executedSteps = [];

    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        executedSteps.push(req.step);
        if (req.role === "goldfish") {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => {
            setTimeout(r, 15);
          });
          inFlight -= 1;
          const lens = req.step.replace(/^goldfish-/, "");
          return { resultText: LENS_OUTPUTS[lens], durationMs: 20 };
        }
        if (req.step === "sage-draft") {
          return { resultText: DRAFT_MD, durationMs: 10 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 10 };
      })
    );

    const res = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 4,
      github: gh.api,
      sleepFn,
    });

    assert.equal(res.ok, true);
    assert.equal(res.state.goldfishConcurrency, 1);
    assert.equal(peakInFlight, 1);
    assert.deepEqual(executedSteps, [
      "sage-draft",
      "goldfish-zoom-out",
      "goldfish-design",
      "goldfish-readiness",
      "sage-synthesize",
    ]);
  });

  it("enforces bounded concurrency cap, produces byte-identical summary & canonical comment on out-of-order completion, and serializes state/chronicle/usage", async () => {
    // 1. Capture sequential baseline summary for byte-for-byte parity comparison
    const seqEnv = setupTestEnv();
    const seqGh = makeBossGithub();
    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        if (req.role === "goldfish") {
          const lens = req.step.replace(/^goldfish-/, "");
          return { resultText: LENS_OUTPUTS[lens], durationMs: 30_000 };
        }
        return {
          resultText: req.step === "sage-draft" ? DRAFT_MD : FINAL_SPEC_MD,
          durationMs: 500,
        };
      })
    );
    const seqRes = await startQuest({
      guildRoot: seqEnv.guildRoot,
      repoArg: seqEnv.repoSlug,
      issueNumber: 4,
      goldfishConcurrency: 1,
      github: seqGh.api,
      sleepFn: async () => {},
    });
    assert.equal(seqRes.ok, true);
    const seqSummaryBytes = fs.readFileSync(
      path.join(seqRes.questDir, "artifacts", "goldfish-summary.md"),
      "utf8"
    );

    // 2. Parallel run with cap = 2 and barriers forcing completion order: design -> readiness -> zoom-out
    const parEnv = setupTestEnv();
    const parGh = makeBossGithub();

    let inFlight = 0;
    let peakInFlight = 0;
    const seenLogPrefixes = new Map();
    const completionOrder = [];
    const bothInitialStarted = createDeferred();
    let initialStartedCount = 0;
    const allowZoomOutFinish = createDeferred();

    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        if (req.step === "sage-draft") {
          return {
            resultText: DRAFT_MD,
            durationMs: 100,
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          };
        }
        if (req.role === "goldfish") {
          const lens = req.step.replace(/^goldfish-/, "");
          seenLogPrefixes.set(lens, req.logPrefix);
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);

          if (lens === "zoom-out") {
            initialStartedCount += 1;
            if (initialStartedCount === 2) bothInitialStarted.resolve();
            await allowZoomOutFinish.promise;
          } else if (lens === "design") {
            initialStartedCount += 1;
            if (initialStartedCount === 2) bothInitialStarted.resolve();
            await bothInitialStarted.promise;
          } else if (lens === "readiness") {
            // readiness runs in slot 2 while zoom-out is still active in slot 1
            await new Promise((r) => {
              setTimeout(r, 15);
            });
          }

          inFlight -= 1;
          completionOrder.push(lens);
          if (lens === "readiness") {
            allowZoomOutFinish.resolve();
          }

          return {
            resultText: LENS_OUTPUTS[lens],
            durationMs: 30_000,
            usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
          };
        }
        return {
          resultText: FINAL_SPEC_MD,
          durationMs: 100,
          usage: { inputTokens: 150, outputTokens: 50, totalTokens: 200 },
        };
      })
    );

    const parRes = await startQuest({
      guildRoot: parEnv.guildRoot,
      repoArg: parEnv.repoSlug,
      issueNumber: 4,
      goldfishConcurrency: 2,
      github: parGh.api,
      sleepFn: async () => {},
    });

    assert.equal(parRes.ok, true);
    assert.equal(parRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(parRes.state.goldfishConcurrency, 2);
    assert.equal(peakInFlight, 2, "Peak in-flight Goldfish lenses must be bounded to cap=2 (never 3)");
    assert.deepEqual(completionOrder, ["design", "readiness", "zoom-out"]);

    // Distinct per-lens logPrefix values prevent stdout/stderr log collisions
    assert.equal(seenLogPrefixes.get("zoom-out"), "goldfish-zoom-out");
    assert.equal(seenLogPrefixes.get("design"), "goldfish-design");
    assert.equal(seenLogPrefixes.get("readiness"), "goldfish-readiness");

    // Byte-for-byte parity on artifacts/goldfish-summary.md
    const parSummaryBytes = fs.readFileSync(
      path.join(parRes.questDir, "artifacts", "goldfish-summary.md"),
      "utf8"
    );
    assert.equal(parSummaryBytes, seqSummaryBytes);

    // GitHub Goldfish comment rows strictly in canonical order and duration not 3x summed
    const goldfishComment = parGh.state.issueComments.find((c) =>
      c.bodyText.includes("Goldfish Council")
    );
    assert.ok(goldfishComment, "Expected Goldfish issue comment to be posted");
    const zoomIdx = goldfishComment.bodyText.indexOf("| zoom-out |");
    const designIdx = goldfishComment.bodyText.indexOf("| design |");
    const readinessIdx = goldfishComment.bodyText.indexOf("| readiness |");
    assert.ok(zoomIdx > 0 && designIdx > zoomIdx && readinessIdx > designIdx);
    assert.equal(
      goldfishComment.bodyText.includes("Duration: 1m 30s"),
      false,
      `Parallel Goldfish duration should not sum overlapping lenses: ${goldfishComment.bodyText}`
    );
    assert.match(goldfishComment.bodyText, /Duration: 30\.\ds/);

    // Verify in-memory and on-disk state parity (substeps + tokenUsage with zero regression)
    const diskState = readState(parRes.questDir);
    for (const st of [parRes.state, diskState]) {
      assert.deepEqual(
        Object.keys(st.substeps["1"].lenses).sort(),
        ["design", "readiness", "zoom-out"]
      );
      for (const lens of ["zoom-out", "design", "readiness"]) {
        const rec = st.substeps["1"].lenses[lens];
        assert.equal(rec.path, `artifacts/goldfish-${lens}.md`);
        assert.equal(rec.sha256, computeSha256(path.join(parRes.questDir, rec.path)));
      }
      assert.equal(st.tokenUsage.totals.calls, 5);
      assert.equal(st.tokenUsage.totals.totalTokens, 150 + 300 * 3 + 200);
    }

    // Strictly monotonic chronicle seq and 3 goldfish_completed events
    const events = readEvents(parRes.questDir);
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: events.length }, (_, i) => i + 1)
    );
    const gfCompleted = events.filter((e) => e.eventType === "goldfish_completed");
    assert.equal(gfCompleted.length, 3);
    assert.deepEqual(
      gfCompleted.map((e) => e.lens).sort(),
      ["design", "readiness", "zoom-out"]
    );
  });

  it("checkpoints completed lens on quota_exhausted, aborts sibling without crash event, and resumes skipping cached lens (stepping down to concurrency=1)", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeBossGithub();

    const readinessStarted = createDeferred();
    let readinessAborted = false;

    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        if (req.step === "sage-draft") {
          return { resultText: DRAFT_MD, durationMs: 10 };
        }
        if (req.step === "goldfish-zoom-out") {
          return { resultText: LENS_OUTPUTS["zoom-out"], durationMs: 10 };
        }
        if (req.step === "goldfish-design") {
          // Wait until zoom-out finishes and slot 1 starts readiness
          await readinessStarted.promise;
          return { status: "quota_exhausted", error: "429 quota exceeded", durationMs: 10 };
        }
        if (req.step === "goldfish-readiness") {
          readinessStarted.resolve();
          await new Promise((resolve) => {
            if (req.signal?.aborted) {
              readinessAborted = true;
              resolve();
              return;
            }
            req.signal?.addEventListener(
              "abort",
              () => {
                readinessAborted = true;
                resolve();
              },
              { once: true }
            );
          });
          return { status: "aborted", durationMs: 10 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 10 };
      })
    );

    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 4,
      goldfishConcurrency: 2,
      github: gh.api,
      sleepFn: async () => {},
    });

    assert.equal(startRes.ok, false);
    assert.equal(startRes.state.state, "PAUSED_QUOTA");
    assert.equal(readinessAborted, true, "In-flight sibling lens must be aborted on failure");

    const pausedDisk = readState(startRes.questDir);
    assert.ok(pausedDisk.substeps["1"].lenses["zoom-out"], "Completed lens must be checkpointed");
    assert.equal(pausedDisk.substeps["1"].lenses["design"], undefined);
    assert.equal(pausedDisk.substeps["1"].lenses["readiness"], undefined);

    // Canceled sibling emits no spurious invocation_failed event
    const pausedEvents = readEvents(startRes.questDir);
    const failedEvents = pausedEvents.filter((e) => e.eventType === "invocation_failed");
    assert.equal(failedEvents.length, 1);
    assert.equal(failedEvents[0].step, "goldfish-design");
    assert.equal(failedEvents[0].status, "quota_exhausted");

    // Resume stepping down concurrency to 1 -> skips cached zoom-out and runs only design + readiness + synthesize
    const resumedSteps = [];
    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        resumedSteps.push(req.step);
        if (req.role === "goldfish") {
          const lens = req.step.replace(/^goldfish-/, "");
          return { resultText: LENS_OUTPUTS[lens], durationMs: 15 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 15 };
      })
    );

    const resumeRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      goldfishConcurrency: 1,
      github: gh.api,
      sleepFn: async () => {},
    });

    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(resumeRes.state.goldfishConcurrency, 1);
    assert.deepEqual(resumedSteps, ["goldfish-design", "goldfish-readiness", "sage-synthesize"]);

    const summary = fs.readFileSync(
      path.join(startRes.questDir, "artifacts", "goldfish-summary.md"),
      "utf8"
    );
    const zIdx = summary.indexOf("## Lens: zoom-out");
    const dIdx = summary.indexOf("## Lens: design");
    const rIdx = summary.indexOf("## Lens: readiness");
    assert.ok(zIdx > 0 && dIdx > zIdx && rIdx > dIdx, "Summary must keep canonical order after resume");
  });

  it("checkpoints completed lens on timeout (BLOCKED_DM) and resumes skipping cached lens", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeBossGithub();

    const readinessStarted = createDeferred();

    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        if (req.step === "sage-draft") {
          return { resultText: DRAFT_MD, durationMs: 10 };
        }
        if (req.step === "goldfish-zoom-out") {
          return { resultText: LENS_OUTPUTS["zoom-out"], durationMs: 10 };
        }
        if (req.step === "goldfish-design") {
          await readinessStarted.promise;
          return { status: "timeout", error: "timed out after 30s", durationMs: 10 };
        }
        if (req.step === "goldfish-readiness") {
          readinessStarted.resolve();
          await new Promise((resolve) => {
            if (req.signal?.aborted) {
              resolve();
              return;
            }
            req.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { status: "aborted", durationMs: 10 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 10 };
      })
    );

    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 4,
      goldfishConcurrency: 2,
      github: gh.api,
      sleepFn: async () => {},
    });

    assert.equal(startRes.ok, false);
    assert.equal(startRes.state.state, "BLOCKED_DM");
    assert.ok(readState(startRes.questDir).substeps["1"].lenses["zoom-out"]);

    const resumedSteps = [];
    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        resumedSteps.push(req.step);
        if (req.role === "goldfish") {
          const lens = req.step.replace(/^goldfish-/, "");
          return { resultText: LENS_OUTPUTS[lens], durationMs: 10 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 10 };
      })
    );

    const resumeRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn: async () => {},
    });
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(resumedSteps.includes("goldfish-zoom-out"), false);
    assert.equal(resumedSteps.includes("goldfish-design"), true);
    assert.equal(resumedSteps.includes("goldfish-readiness"), true);
  });

  it("detects post-abort repo mutation (tracked edit + ignored .env), rolls back once, escalates BLOCKED_DM over PAUSED_QUOTA, and allows clean resume", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv();
    const gh = makeBossGithub();

    const bothStarted = createDeferred();
    let startedCount = 0;

    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        if (req.step === "sage-draft") {
          return { resultText: DRAFT_MD, durationMs: 10 };
        }
        if (req.step === "goldfish-zoom-out") {
          startedCount += 1;
          if (startedCount === 2) bothStarted.resolve();
          await bothStarted.promise;
          return { status: "quota_exhausted", error: "quota hit", durationMs: 10 };
        }
        if (req.step === "goldfish-design") {
          startedCount += 1;
          if (startedCount === 2) bothStarted.resolve();
          await new Promise((resolve) => {
            if (req.signal?.aborted) {
              resolve();
              return;
            }
            req.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          // Mutate tracked file AND create ignored .env after abort signal fires
          fs.writeFileSync(path.join(req.cwd, "app.mjs"), "// dirty post-abort mutation\n", "utf8");
          fs.writeFileSync(path.join(req.cwd, ".env"), "LEAKED=1\n", "utf8");
          return { status: "aborted", durationMs: 10 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 10 };
      })
    );

    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 4,
      goldfishConcurrency: 2,
      github: gh.api,
      sleepFn: async () => {},
    });

    assert.equal(startRes.ok, false);
    assert.equal(
      startRes.state.state,
      "BLOCKED_DM",
      "Post-abort repo mutation must override PAUSED_QUOTA with BLOCKED_DM"
    );
    assert.ok(startRes.state.escalation.archiveDir, "Expected rollback archiveDir to be recorded");
    assert.equal(fs.existsSync(startRes.state.escalation.archiveDir), true);

    // Working tree must be completely clean and .env removed
    assert.equal(rawGit(repoDir, ["status", "--porcelain"]), "");
    assert.equal(fs.existsSync(path.join(repoDir, ".env")), false);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "app.mjs"), "utf8"),
      "export function value() { return 1; }\n"
    );

    const rollbackEvents = readEvents(startRes.questDir).filter(
      (e) => e.eventType === "invocation_failed" && e.status === "rollback"
    );
    assert.equal(rollbackEvents.length, 1);

    // Subsequent resume passes assertCleanWorkingTree and succeeds cleanly
    setMockScenario(
      makeDispatcherScenario(6, async (req) => {
        if (req.role === "goldfish") {
          const lens = req.step.replace(/^goldfish-/, "");
          return { resultText: LENS_OUTPUTS[lens], durationMs: 10 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 10 };
      })
    );
    const resumeRes = await resumeQuest({
      guildRoot,
      questId: startRes.questId,
      github: gh.api,
      sleepFn: async () => {},
    });
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.state.state, "AWAITING_SPEC_APPROVAL");
  });

  it("serializes concurrent Markdown validation retries with distinct retry logPrefix and invalid-* files", async () => {
    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeBossGithub();

    const bothFirstAttempts = createDeferred();
    let firstAttemptCount = 0;
    const perLensCalls = new Map();
    const seenPrefixes = [];

    setMockScenario(
      makeDispatcherScenario(8, async (req) => {
        if (req.step === "sage-draft") {
          return { resultText: DRAFT_MD, durationMs: 10 };
        }
        if (req.role === "goldfish") {
          const lens = req.step.replace(/^goldfish-/, "");
          const callNum = (perLensCalls.get(lens) ?? 0) + 1;
          perLensCalls.set(lens, callNum);
          seenPrefixes.push(req.logPrefix);

          if (callNum === 1) {
            firstAttemptCount += 1;
            if (firstAttemptCount === 2) bothFirstAttempts.resolve();
            await bothFirstAttempts.promise;
            return { resultText: "malformed short output", durationMs: 10 };
          }
          return { resultText: LENS_OUTPUTS[lens], durationMs: 10 };
        }
        return { resultText: FINAL_SPEC_MD, durationMs: 10 };
      })
    );

    const res = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber: 4,
      lenses: ["zoom-out", "design"],
      goldfishConcurrency: 2,
      github: gh.api,
      sleepFn: async () => {},
    });

    assert.equal(res.ok, true);
    assert.equal(res.state.state, "AWAITING_SPEC_APPROVAL");
    assert.equal(res.state.retryCounts.spec, 2);
    assert.equal(readState(res.questDir).retryCounts.spec, 2);

    assert.ok(seenPrefixes.includes("goldfish-zoom-out"));
    assert.ok(seenPrefixes.includes("goldfish-zoom-out-r1"));
    assert.ok(seenPrefixes.includes("goldfish-design"));
    assert.ok(seenPrefixes.includes("goldfish-design-r1"));

    const logsDir = path.join(res.questDir, "logs");
    const invalidFiles = fs.readdirSync(logsDir).filter((f) => f.startsWith("invalid-goldfish-"));
    assert.equal(invalidFiles.length, 2);
    assert.ok(invalidFiles.some((f) => f.startsWith("invalid-goldfish-zoom-out-retry")));
    assert.ok(invalidFiles.some((f) => f.startsWith("invalid-goldfish-design-retry")));
  });

  it("handles malformed state.goldfishConcurrency gracefully, preserves state on rejected revise, and wires CLI flags & status display", async () => {
    // 1. CLI arg parser accepts --goldfish-concurrency
    const parsed = parseGuildCliArgs([
      "quest",
      "start",
      "--repo",
      "sample-repo",
      "--issue",
      "4",
      "--goldfish-concurrency",
      "2",
    ]);
    assert.equal(parsed.values["goldfish-concurrency"], "2");

    const { guildRoot, repoSlug } = setupTestEnv();
    const gh = makeBossGithub();

    // 2. CLI rejects invalid --goldfish-concurrency on start, revise, resume with exit code 1
    for (const badVal of ["0", "5", "abc"]) {
      const stderr = makeMemoryStream();
      const res = await runQuestCommand({
        guildRoot,
        positionals: ["quest", "start"],
        values: {
          repo: repoSlug,
          issue: "4",
          "goldfish-concurrency": badVal,
          "no-anim": true,
        },
        stdout: makeMemoryStream(),
        stderr,
        isTTY: false,
        github: gh.api,
      });
      assert.equal(res.exitCode, 1);
      assert.match(stderr.text(), /Invalid --goldfish-concurrency/);
    }

    // 3. CLI start with --goldfish-concurrency 2
    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        if (req.role === "goldfish") {
          const lens = req.step.replace(/^goldfish-/, "");
          return { resultText: LENS_OUTPUTS[lens], durationMs: 10 };
        }
        return { resultText: req.step === "sage-draft" ? DRAFT_MD : FINAL_SPEC_MD, durationMs: 10 };
      })
    );

    const startStdout = makeMemoryStream();
    const startCliRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "start"],
      values: {
        repo: repoSlug,
        issue: "4",
        "goldfish-concurrency": "2",
        "no-anim": true,
      },
      stdout: startStdout,
      stderr: makeMemoryStream(),
      isTTY: false,
      github: gh.api,
    });
    assert.equal(startCliRes.exitCode, 0);
    const questId = startCliRes.result.questId;
    const questDir = startCliRes.result.questDir;
    assert.equal(readState(questDir).goldfishConcurrency, 2);

    // 4. `guild quest status <id>` displays concurrency=2
    const statusOut = makeMemoryStream();
    const statusRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "status", questId],
      values: {},
      stdout: statusOut,
      stderr: makeMemoryStream(),
      isTTY: false,
      github: gh.api,
    });
    assert.equal(statusRes.exitCode, 0);
    assert.ok(
      statusOut.text().includes("concurrency=2"),
      `Expected concurrency=2 in status output:\n${statusOut.text()}`
    );

    // 5. Rejected revise (ZERO_SPEC_DIFF and INVALID_STATE) must NOT mutate persisted state.goldfishConcurrency
    await assert.rejects(
      () =>
        reviseSpec({
          guildRoot,
          questId,
          reAudit: true,
          goldfishConcurrency: 3,
          github: gh.api,
          sleepFn: async () => {},
        }),
      (err) => err.code === "ZERO_SPEC_DIFF"
    );
    assert.equal(readState(questDir).goldfishConcurrency, 2);

    const savedBeforeInvalidState = readState(questDir);
    writeState(questDir, { ...savedBeforeInvalidState, state: "COMPLETED" });
    await assert.rejects(
      () =>
        reviseSpec({
          guildRoot,
          questId,
          reAudit: true,
          goldfishConcurrency: 4,
          github: gh.api,
          sleepFn: async () => {},
        }),
      (err) => err.code === "INVALID_STATE"
    );
    assert.equal(readState(questDir).goldfishConcurrency, 2);
    writeState(questDir, savedBeforeInvalidState);

    // 6. Malformed state.goldfishConcurrency (0 / 99) does not crash reviseSpec or resumeQuest
    const corrupted = readState(questDir);
    corrupted.goldfishConcurrency = 99;
    writeState(questDir, corrupted);

    const resumeMalformedRes = await resumeQuest({
      guildRoot,
      questId,
      github: gh.api,
      sleepFn: async () => {},
    });
    assert.equal(resumeMalformedRes.ok, true);
    assert.equal(resumeMalformedRes.state.goldfishConcurrency, 1);

    // Invalid --goldfish-concurrency rejected on revise & resume
    for (const subcmd of ["revise", "resume"]) {
      const errStream = makeMemoryStream();
      const badRes = await runQuestCommand({
        guildRoot,
        positionals: ["quest", subcmd, questId],
        values: {
          "goldfish-concurrency": "5",
          "no-anim": true,
        },
        stdout: makeMemoryStream(),
        stderr: errStream,
        isTTY: false,
        github: gh.api,
      });
      assert.equal(badRes.exitCode, 1);
      assert.match(errStream.text(), /Invalid --goldfish-concurrency/);
    }

    // 7. Malformed state.goldfishConcurrency = 0 + CLI `revise --re-audit --goldfish-concurrency 3`
    const corruptedZero = readState(questDir);
    corruptedZero.goldfishConcurrency = 0;
    writeState(questDir, corruptedZero);

    fs.writeFileSync(
      path.join(questDir, "spec.md"),
      FINAL_SPEC_MD + "\n<!-- REVIEW: Re-audit with concurrency 3 -->\n",
      "utf8"
    );

    let reAuditPeak = 0;
    let reAuditInFlight = 0;
    const allThreeReAuditStarted = createDeferred();
    setMockScenario(
      makeDispatcherScenario(5, async (req) => {
        if (req.role === "goldfish") {
          reAuditInFlight += 1;
          reAuditPeak = Math.max(reAuditPeak, reAuditInFlight);
          if (reAuditInFlight === 3) {
            allThreeReAuditStarted.resolve();
          }
          await allThreeReAuditStarted.promise;
          reAuditInFlight -= 1;
          const lens = req.step.replace(/^goldfish-/, "").replace(/-rev\d+$/, "");
          return { resultText: LENS_OUTPUTS[lens], durationMs: 25 };
        }
        return {
          resultText: req.step.includes("revise") ? DRAFT_MD : FINAL_SPEC_MD + "\nRev 2.\n",
          durationMs: 10,
        };
      })
    );

    const revCliRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "revise", questId],
      values: {
        "re-audit": true,
        "goldfish-concurrency": "3",
        "no-anim": true,
      },
      stdout: makeMemoryStream(),
      stderr: makeMemoryStream(),
      isTTY: false,
      github: gh.api,
    });
    assert.equal(revCliRes.exitCode, 0);
    assert.equal(readState(questDir).goldfishConcurrency, 3);
    assert.equal(reAuditPeak, 3, `Expected parallel re-audit peak 3, got ${reAuditPeak}`);

    // 8. CLI `resume --goldfish-concurrency 1` updates persisted concurrency and omits concurrency= in status
    const resCliRes = await runQuestCommand({
      guildRoot,
      positionals: ["quest", "resume", questId],
      values: {
        "goldfish-concurrency": "1",
        "no-anim": true,
      },
      stdout: makeMemoryStream(),
      stderr: makeMemoryStream(),
      isTTY: false,
      github: gh.api,
    });
    assert.equal(resCliRes.exitCode, 0);
    assert.equal(readState(questDir).goldfishConcurrency, 1);

    const statusOut1 = makeMemoryStream();
    await runQuestCommand({
      guildRoot,
      positionals: ["quest", "status", questId],
      values: {},
      stdout: statusOut1,
      stderr: makeMemoryStream(),
      isTTY: false,
      github: gh.api,
    });
    assert.equal(
      statusOut1.text().includes("concurrency="),
      false,
      "Status output should omit concurrency when concurrency === 1"
    );
  });
});
