import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import { createSquashedCommit } from "../src/core/git.mjs";
import {
  computeSha256,
  createInitialState,
  initQuestStore,
  readEvents,
  writeArtifact,
} from "../src/core/store.mjs";
import { approveSpec, resumeQuest, startQuest } from "../src/fsm/engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

const DEFAULT_ISSUE = Object.freeze({
  number: 42,
  title: "Implement Phase Four Feature",
  body: "Please update value() to return 2 and ensure tests pass.",
  labels: ["enhancement"],
  state: "OPEN",
  url: "https://github.com/example/sample-repo/issues/42",
});

function makeTempDir(prefix = "guild-fsm-handoff-test-") {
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
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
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
  preExistingEnv = false,
  initialRepoFiles = {},
  copyTemplates = false,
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
  fs.writeFileSync(path.join(repoDir, ".env.example"), "TOKEN=\n", "utf8");
  fs.mkdirSync(path.join(repoDir, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

  for (const [relPath, content] of Object.entries(initialRepoFiles)) {
    const absPath = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }

  if (preExistingEnv) {
    fs.writeFileSync(path.join(repoDir, ".env"), "PREEXISTING=keep-me\n", "utf8");
  }

  rawGit(repoDir, ["add", "."]);
  rawGit(repoDir, ["commit", "--no-verify", "-m", "chore: initial commit"]);
  rawGit(repoDir, ["remote", "add", "origin", bareDir]);
  rawGit(repoDir, ["push", "-u", "origin", "main"]);

  if (copyTemplates) {
    // Copy prompts & schemas into temp guildRoot so role modules resolve templates cleanly
    fs.cpSync(path.join(REPO_ROOT, "prompts"), path.join(guildRoot, "prompts"), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, "schemas"), path.join(guildRoot, "schemas"), { recursive: true });
  }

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

  return { root, bareDir, repoDir, guildRoot, repoSlug, manifest };
}

function makeFakeGithub(overrides = {}) {
  const state = {
    issue: { ...DEFAULT_ISSUE, ...(overrides.issue ?? {}) },
    openPr: overrides.openPr ?? null,
    prState: overrides.prState ?? "OPEN",
    createdPrs: [],
    issueComments: [],
    pushCount: 0,
  };

  const api = {
    async checkAuth() {
      if (overrides.authOk === false) {
        return { ok: false, details: "not logged in" };
      }
      return { ok: true, details: "Logged in as test-user" };
    },
    async listOpenIssues() {
      return overrides.openIssues ?? [state.issue];
    },
    async viewIssue(_repoPath, num) {
      return { ...state.issue, number: Number(num) };
    },
    async findOpenPullRequest() {
      if (overrides.findPrError) {
        throw new Error(overrides.findPrError);
      }
      return state.openPr;
    },
    async createPullRequest({ base, head, title, bodyFile }) {
      if (overrides.createPrError) {
        throw new Error(overrides.createPrError);
      }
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
    async commentOnIssue({ repoPath, issueNumber, bodyFile }) {
      if (overrides.commentError) {
        throw new Error(overrides.commentError);
      }
      const bodyText = fs.readFileSync(bodyFile, "utf8");
      const entry = {
        repoPath,
        issueNumber: Number(issueNumber),
        bodyFile,
        bodyText,
      };
      if (typeof overrides.onComment === "function") {
        await overrides.onComment(entry);
      }
      state.issueComments.push(entry);
      return {
        number: Number(issueNumber),
        url: `https://github.com/example/sample-repo/issues/${issueNumber}#issuecomment-${state.issueComments.length}`,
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
  "- [MAJOR] Clarify return value contract in app.mjs.",
  "",
].join("\n");

function seedAwaitingSpecQuest({ guildRoot, repoSlug, issue = DEFAULT_ISSUE, specText = VALID_SPEC_RESOLVED }) {
  const issueSnapshot = { ...DEFAULT_ISSUE, ...issue };
  const branchName = `feature/issue-${issueSnapshot.number}-implement-phase-four-feature`;
  const questId = `${repoSlug}-issue-${issueSnapshot.number}-20261214-120000-0001`;
  const initialState = createInitialState({
    questId,
    repoSlug,
    adapter: "mock",
    lenses: ["combined"],
    baseBranch: "main",
    branchName,
    issueSnapshot,
  });
  initialState.state = "AWAITING_SPEC_APPROVAL";
  initialState.substeps = {
    1: {
      mode: "initial",
      draft: true,
      lenses: { combined: { completed: true } },
      synthesize: true,
    },
  };

  const { questDir } = initQuestStore(guildRoot, initialState);
  writeArtifact(questDir, "spec.md", specText);
  writeArtifact(questDir, "spec.baseline.md", specText);
  writeArtifact(
    questDir,
    "artifacts/context-pack.md",
    `# Context Pack\n\n## 1. Issue Snapshot\n- Issue #${issueSnapshot.number}: ${issueSnapshot.title}\n`
  );
  return { questId, questDir, state: initialState, branchName };
}

function seedPrPublishingQuest({
  guildRoot,
  repoDir,
  repoSlug,
  issue = DEFAULT_ISSUE,
  artificerSummary = "Updated app and tests.\n",
  gauntletReport = null,
}) {
  const issueSnapshot = { ...DEFAULT_ISSUE, ...issue };
  const branchName = `feature/issue-${issueSnapshot.number}-implement-phase-four-feature`;
  const baseSha = rawGit(repoDir, ["rev-parse", "HEAD"]);

  rawGit(repoDir, ["checkout", "-b", branchName]);
  fs.writeFileSync(path.join(repoDir, "app.mjs"), "export function value() { return 2; }\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "test", "app.test.mjs"),
    'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
    "utf8"
  );
  rawGit(repoDir, ["add", "-A"]);
  rawGit(repoDir, ["commit", "--no-verify", "-m", "wip(guild): attempt 1"]);
  const checkpointSha = rawGit(repoDir, ["rev-parse", "HEAD"]);

  const questId = `${repoSlug}-issue-${issueSnapshot.number}-20261214-120000-0001`;
  const initialState = createInitialState({
    questId,
    repoSlug,
    adapter: "mock",
    lenses: ["combined"],
    baseBranch: "main",
    branchName,
    issueSnapshot,
  });
  initialState.state = "PR_PUBLISHING";
  initialState.baseSha = baseSha;
  initialState.lastCheckpointSha = checkpointSha;
  initialState.retryCounts.artificerAttempts = 1;

  const { questDir } = initQuestStore(guildRoot, initialState);
  writeArtifact(questDir, "spec.md", VALID_SPEC_RESOLVED);
  writeArtifact(questDir, "artifacts/artificer-attempt-1.md", artificerSummary);
  writeArtifact(
    questDir,
    "artifacts/gauntlet-report-1.json",
    JSON.stringify(
      gauntletReport ?? {
        verdict: "PASS",
        attempt: 1,
        preflightOk: true,
        commands: [
          {
            name: "test",
            required: true,
            passed: true,
            exitCode: 0,
            durationMs: 42,
          },
        ],
      },
      null,
      2
    ) + "\n"
  );

  return { questId, questDir, state: initialState, baseSha, checkpointSha, branchName };
}

describe("Declarative handoff hooks FSM integration", () => {
  async function startResolvedQuest({ guildRoot, repoSlug, github, sleepFn, issueNumber = 42 }) {
    setMockScenario([
      { resultText: "# Draft\n\nValid draft specification with sufficient content for validation." },
      { resultText: VALID_GOLDFISH },
      { resultText: VALID_SPEC_RESOLVED },
    ]);
    const startRes = await startQuest({
      guildRoot,
      repoArg: repoSlug,
      issueNumber,
      github,
      sleepFn,
    });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.state.state, "AWAITING_SPEC_APPROVAL");
    return startRes;
  }

  it("(a) prepend_after_marker happy path with protectedPaths, secret redaction, event ordering, and single squashed commit", async () => {
    const secretVal = "SUPER_SECRET_HANDOFF_TOKEN_98765";
    const ghPatternSecret = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    const prevEnv = process.env.GUILD_TEST_HANDOFF_SECRET;
    process.env.GUILD_TEST_HANDOFF_SECRET = secretVal;

    try {
      const { guildRoot, repoDir, repoSlug } = setupTestEnv({
        repoSlug: "handoff-prepend",
        copyTemplates: true,
        initialRepoFiles: {
          "docs/notes/progress.md":
            "# Progress Log\n\n<!-- GUILD:HANDOFF -->\n\n## 2026-01-01 — Existing Entry\n- Previous work.\n",
        },
        manifestOverrides: {
          protectedPaths: [".github/workflows/**", "Makefile", "docs/notes/**"],
          handoffHooks: [
            {
              name: "progress-log",
              path: "docs/notes/progress.md",
              mode: "prepend_after_marker",
              marker: "<!-- GUILD:HANDOFF -->",
              template:
                "\n## {{date}} — Issue #{{issue_number}}: {{issue_title}}\n\n{{pr_summary}}\n\n### Verification ({{gauntlet_verdict}})\n{{gauntlet_results}}\n\n### Files\n{{changed_files}}\n",
            },
          ],
        },
        localConfigOverrides: {
          secretEnvVars: ["GUILD_TEST_HANDOFF_SECRET"],
        },
      });

      const gh = makeFakeGithub({
        issue: {
          title: `Ship handoff feature with ${secretVal}`,
        },
      });
      const sleepFn = async () => {};
      const startRes = await startResolvedQuest({
        guildRoot,
        repoSlug,
        github: gh.api,
        sleepFn,
      });

      setMockScenario([
        {
          resultText: `Implemented value() === 2 safely; leaked ${secretVal} and ${ghPatternSecret}.`,
          mutateFiles: {
            "app.mjs": "export function value() { return 2; }\n",
            "test/app.test.mjs":
              'import { value } from "../app.mjs";\nif (value() !== 2) process.exit(1);\n',
          },
        },
      ]);

      const appRes = await approveSpec({
        guildRoot,
        questId: startRes.questId,
        github: gh.api,
        sleepFn,
      });
      assert.equal(appRes.ok, true, appRes.reason);
      assert.equal(appRes.state.state, "AWAITING_PR_APPROVAL");
      assert.equal(appRes.state.publishing.handoffHooksApplied, true);
      assert.ok(appRes.state.publishing.handoffHooksSha);
      assert.ok(appRes.state.publishing.squashedSha);
      assert.equal(gh.state.createdPrs.length, 1);

      // Single squashed commit contains both code changes and handoff-log update
      assert.equal(
        rawGit(repoDir, ["rev-list", "--count", `${appRes.state.baseSha}..HEAD`]),
        "1"
      );
      const squashedFiles = rawGit(repoDir, [
        "diff",
        "--name-only",
        appRes.state.baseSha,
        "HEAD",
      ])
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      assert.deepEqual(squashedFiles, ["app.mjs", "docs/notes/progress.md", "test/app.test.mjs"]);

      const progressContent = fs.readFileSync(
        path.join(repoDir, "docs", "notes", "progress.md"),
        "utf8"
      );
      const markerIdx = progressContent.indexOf("<!-- GUILD:HANDOFF -->");
      const insertedIdx = progressContent.indexOf("Issue #42");
      const existingIdx = progressContent.indexOf("## 2026-01-01 — Existing Entry");
      assert.ok(markerIdx >= 0);
      assert.ok(insertedIdx > markerIdx);
      assert.ok(existingIdx > insertedIdx);
      assert.ok(progressContent.includes("### Verification (PASS)"));
      assert.ok(progressContent.includes("- `test` (required): **PASS**"));
      assert.ok(progressContent.includes("- `app.mjs`"));
      assert.ok(progressContent.includes("- `test/app.test.mjs`"));
      assert.ok(progressContent.includes("Implemented value() === 2 safely"));
      assert.equal(progressContent.includes(secretVal), false);
      assert.equal(progressContent.includes(ghPatternSecret), false);
      assert.ok(progressContent.includes("[REDACTED]"));

      const patchAbsPath = path.join(startRes.questDir, "artifacts", "handoff-hooks.patch");
      assert.equal(fs.existsSync(patchAbsPath), true);
      const patchText = fs.readFileSync(patchAbsPath, "utf8");
      assert.equal(patchText.includes(secretVal), false);
      assert.equal(patchText.includes(ghPatternSecret), false);

      // Verify handoff_hooks_applied occurs before pr_squashed with filesChanged and artifactRefs
      const events = readEvents(startRes.questDir);
      const hookIdx = events.findIndex((e) => e.eventType === "handoff_hooks_applied");
      const squashIdx = events.findIndex((e) => e.eventType === "pr_squashed");
      assert.ok(hookIdx >= 0);
      assert.ok(squashIdx > hookIdx);
      const hookEvent = events[hookIdx];
      assert.equal(hookEvent.status, "ok");
      assert.deepEqual(hookEvent.filesChanged, ["docs/notes/progress.md"]);
      assert.equal(hookEvent.artifactRefs.length, 1);
      assert.equal(hookEvent.artifactRefs[0].name, "handoff_hooks_patch");
      assert.equal(hookEvent.artifactRefs[0].path, "artifacts/handoff-hooks.patch");
      assert.equal(hookEvent.artifactRefs[0].sha256, computeSha256(patchAbsPath));
    } finally {
      if (prevEnv === undefined) {
        delete process.env.GUILD_TEST_HANDOFF_SECRET;
      } else {
        process.env.GUILD_TEST_HANDOFF_SECRET = prevEnv;
      }
    }
  });

  it("(b) append happy path updates an existing file and creates a missing file with createIfMissing: true", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      repoSlug: "handoff-append",
      initialRepoFiles: {
        "CHANGELOG.md": "# Changelog\n\n- Initial release\n",
      },
      manifestOverrides: {
        handoffHooks: [
          {
            name: "changelog",
            path: "CHANGELOG.md",
            mode: "append",
            template: "- Issue #{{issue_number}}: {{issue_title}} ({{gauntlet_verdict}})\n",
          },
          {
            name: "new-log",
            path: "docs/handoff/history.md",
            mode: "append",
            createIfMissing: true,
            template: "# Handoff History\n- #{{issue_number}} on {{branch_name}}\n",
          },
        ],
      },
    });

    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const seeded = seedPrPublishingQuest({ guildRoot, repoDir, repoSlug });

    const appRes = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(appRes.ok, true, appRes.reason);
    assert.equal(appRes.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(appRes.state.publishing.handoffHooksApplied, true);

    const changelog = fs.readFileSync(path.join(repoDir, "CHANGELOG.md"), "utf8");
    assert.equal(
      changelog,
      "# Changelog\n\n- Initial release\n- Issue #42: Implement Phase Four Feature (PASS)\n"
    );

    const createdLog = fs.readFileSync(
      path.join(repoDir, "docs", "handoff", "history.md"),
      "utf8"
    );
    assert.equal(
      createdLog,
      `# Handoff History\n- #42 on ${appRes.state.branchName}\n`
    );

    assert.equal(
      rawGit(repoDir, ["rev-list", "--count", `${appRes.state.baseSha}..HEAD`]),
      "1"
    );
    const squashedFiles = rawGit(repoDir, [
      "diff",
      "--name-only",
      appRes.state.baseSha,
      "HEAD",
    ])
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    assert.deepEqual(squashedFiles, [
      "CHANGELOG.md",
      "app.mjs",
      "docs/handoff/history.md",
      "test/app.test.mjs",
    ]);

    const hookEvent = readEvents(seeded.questDir).find(
      (e) => e.eventType === "handoff_hooks_applied"
    );
    assert.ok(hookEvent);
    assert.deepEqual(hookEvent.filesChanged, ["CHANGELOG.md", "docs/handoff/history.md"]);
  });

  it("(c) missing marker fails transactionally (BLOCKED_DM, archiveDir: null, zero writes) and recovers via resumeQuest after fixing manifest", async () => {
    const initialChangelog = "# Changelog\n";
    const initialProgress = "# Progress\n\n<!-- GUILD:HANDOFF -->\n";
    const { guildRoot, repoDir, bareDir, repoSlug, manifest } = setupTestEnv({
      repoSlug: "handoff-missing-marker",
      initialRepoFiles: {
        "CHANGELOG.md": initialChangelog,
        "docs/notes/progress.md": initialProgress,
      },
      manifestOverrides: {
        handoffHooks: [
          {
            name: "changelog",
            path: "CHANGELOG.md",
            mode: "append",
            template: "- Issue #{{issue_number}}\n",
          },
          {
            name: "progress-log",
            path: "docs/notes/progress.md",
            mode: "prepend_after_marker",
            marker: "<!-- MISSING:MARKER -->",
            template: "## Issue #{{issue_number}}: {{issue_title}}\n",
          },
        ],
      },
    });

    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const seeded = seedPrPublishingQuest({ guildRoot, repoDir, repoSlug });

    const blockedRes = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.pauseOrBlock, "BLOCKED_DM");
    assert.equal(blockedRes.state.state, "BLOCKED_DM");
    assert.equal(blockedRes.state.interruptedState, "PR_PUBLISHING");
    assert.equal(blockedRes.state.escalation.archiveDir, null);
    assert.equal(blockedRes.state.publishing.handoffHooksApplied, false);
    assert.ok(blockedRes.reason.includes("HANDOFF_MARKER_NOT_FOUND"));
    assert.ok(blockedRes.reason.includes("progress-log"));
    assert.ok(blockedRes.reason.includes("<!-- MISSING:MARKER -->"));

    // Transactional zero-write guarantee: neither hook modified disk, no push, no PR
    assert.equal(fs.readFileSync(path.join(repoDir, "CHANGELOG.md"), "utf8"), initialChangelog);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "docs", "notes", "progress.md"), "utf8"),
      initialProgress
    );
    assert.equal(rawGit(repoDir, ["status", "--porcelain"]), "");
    assert.equal(rawGit(bareDir, ["branch", "--list", blockedRes.state.branchName]), "");
    assert.equal(gh.state.createdPrs.length, 0);

    // Fix manifest marker and resume cleanly
    const fixedManifest = structuredClone(manifest);
    fixedManifest.handoffHooks[1].marker = "<!-- GUILD:HANDOFF -->";
    fs.writeFileSync(
      path.join(guildRoot, "repos", `${repoSlug}.json`),
      JSON.stringify(fixedManifest, null, 2) + "\n",
      "utf8"
    );

    const resumedRes = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumedRes.ok, true, resumedRes.reason);
    assert.equal(resumedRes.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(resumedRes.state.publishing.handoffHooksApplied, true);
    assert.equal(gh.state.createdPrs.length, 1);
    assert.ok(
      fs.readFileSync(path.join(repoDir, "CHANGELOG.md"), "utf8").includes("- Issue #42")
    );
    assert.ok(
      fs
        .readFileSync(path.join(repoDir, "docs", "notes", "progress.md"), "utf8")
        .includes("## Issue #42: Implement Phase Four Feature")
    );
  });

  it("(d) gitignored hook target fails closed (HANDOFF_TARGET_IGNORED), rolls back created ignored file, populates archiveDir, and blocks DM", async () => {
    const { guildRoot, repoDir, bareDir, repoSlug } = setupTestEnv({
      repoSlug: "handoff-ignored-target",
      preExistingEnv: true,
      manifestOverrides: {
        handoffHooks: [
          {
            name: "ignored-log",
            path: "handoff.log",
            mode: "append",
            createIfMissing: true,
            template: "## {{date}} Issue #{{issue_number}}\n",
          },
        ],
      },
    });

    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const seeded = seedPrPublishingQuest({ guildRoot, repoDir, repoSlug });

    const blockedRes = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.pauseOrBlock, "BLOCKED_DM");
    assert.equal(blockedRes.state.state, "BLOCKED_DM");
    assert.equal(blockedRes.state.interruptedState, "PR_PUBLISHING");
    assert.equal(blockedRes.state.publishing.handoffHooksApplied, false);
    assert.ok(blockedRes.reason.includes("HANDOFF_TARGET_IGNORED"));
    assert.ok(blockedRes.reason.includes("handoff.log"));

    const archiveDir = blockedRes.state.escalation.archiveDir;
    assert.ok(archiveDir);
    assert.equal(fs.existsSync(archiveDir), true);
    assert.equal(fs.existsSync(path.join(archiveDir, "files", "handoff.log")), true);

    // Rolled back newly created ignored file while preserving pre-existing .env
    assert.equal(fs.existsSync(path.join(repoDir, "handoff.log")), false);
    assert.equal(fs.existsSync(path.join(repoDir, ".env")), true);
    assert.equal(gh.state.createdPrs.length, 0);
    assert.equal(rawGit(bareDir, ["branch", "--list", blockedRes.state.branchName]), "");
  });

  it("(e) Artificer attempting to edit a handoffHooks target omitted from protectedPaths fails with PROTECTED_PATH_VIOLATION", async () => {
    const initialProgress = "# Progress\n\n<!-- GUILD:HANDOFF -->\n";
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      repoSlug: "handoff-artificer-protected",
      copyTemplates: true,
      initialRepoFiles: {
        "docs/notes/progress.md": initialProgress,
      },
      manifestOverrides: {
        protectedPaths: [".github/workflows/**", "Makefile"],
        handoffHooks: [
          {
            name: "progress-log",
            path: "docs/notes/progress.md",
            mode: "prepend_after_marker",
            marker: "<!-- GUILD:HANDOFF -->",
            template: "- Issue #{{issue_number}}\n",
          },
        ],
      },
    });

    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const seeded = seedAwaitingSpecQuest({ guildRoot, repoSlug });

    setMockScenario([
      {
        resultText: "Attempted to edit handoff log directly.",
        mutateFiles: {
          "app.mjs": "export function value() { return 2; }\n",
          "docs/notes/progress.md": "# Progress\n\nUnauthorized LLM edit\n",
        },
      },
    ]);

    const blockedRes = await approveSpec({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.pauseOrBlock, "BLOCKED_DM");
    assert.equal(blockedRes.state.state, "BLOCKED_DM");
    assert.equal(blockedRes.state.interruptedState, "IMPLEMENTING");
    assert.match(blockedRes.reason, /Protected path modification violation/i);
    assert.ok(blockedRes.reason.includes("docs/notes/progress.md"));
    assert.equal(
      fs.readFileSync(path.join(repoDir, "docs", "notes", "progress.md"), "utf8"),
      initialProgress
    );
    assert.equal(rawGit(repoDir, ["status", "--porcelain"]), "");
  });

  it("(f) push failure after hooks commit does not duplicate handoff entries on resumeQuest", async () => {
    const { root, guildRoot, repoDir, bareDir, repoSlug } = setupTestEnv({
      repoSlug: "handoff-push-retry",
      initialRepoFiles: {
        "docs/notes/progress.md": "# Progress\n\n<!-- GUILD:HANDOFF -->\n",
      },
      manifestOverrides: {
        handoffHooks: [
          {
            name: "progress-log",
            path: "docs/notes/progress.md",
            mode: "prepend_after_marker",
            marker: "<!-- GUILD:HANDOFF -->",
            template: "## Issue #{{issue_number}}: {{issue_title}}\n",
          },
        ],
      },
    });

    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const seeded = seedPrPublishingQuest({ guildRoot, repoDir, repoSlug });

    // Break origin URL right when pr_push starts (after hooks + squash commits succeeded)
    const blockedPush = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
      onProgress: (ev) => {
        if (ev.type === "step_started" && ev.step === "pr_push") {
          rawGit(repoDir, ["remote", "set-url", "origin", path.join(root, "missing-origin.git")]);
        }
      },
    });
    assert.equal(blockedPush.ok, false);
    assert.equal(blockedPush.state.state, "BLOCKED_DM");
    assert.equal(blockedPush.state.interruptedState, "PR_PUBLISHING");
    assert.equal(blockedPush.state.publishing.handoffHooksApplied, true);
    assert.ok(blockedPush.state.publishing.handoffHooksSha);
    assert.ok(blockedPush.state.publishing.squashedSha);
    assert.equal(blockedPush.state.publishing.pushedSha, null);

    // Restore origin and resume -> push succeeds without re-running hooks
    rawGit(repoDir, ["remote", "set-url", "origin", bareDir]);
    const resumed = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");

    const progressContent = fs.readFileSync(
      path.join(repoDir, "docs", "notes", "progress.md"),
      "utf8"
    );
    const occurrences = progressContent.match(/## Issue #42: Implement Phase Four Feature/g) ?? [];
    assert.equal(occurrences.length, 1);

    const hookEvents = readEvents(seeded.questDir).filter(
      (e) => e.eventType === "handoff_hooks_applied"
    );
    assert.equal(hookEvents.length, 1);
  });

  it("(g) unpersisted wip(guild): handoff hooks commit is adopted cleanly via resumeQuest without duplicating entries", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      repoSlug: "handoff-unpersisted-commit",
      initialRepoFiles: {
        "docs/notes/progress.md": "# Progress\n\n<!-- GUILD:HANDOFF -->\n",
      },
      manifestOverrides: {
        handoffHooks: [
          {
            name: "progress-log",
            path: "docs/notes/progress.md",
            mode: "prepend_after_marker",
            marker: "<!-- GUILD:HANDOFF -->",
            template: "## Issue #{{issue_number}}: Fresh Template Entry\n",
          },
        ],
      },
    });

    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const seeded = seedPrPublishingQuest({ guildRoot, repoDir, repoSlug });
    const attemptCheckpointSha = seeded.checkpointSha;

    // Simulate an unpersisted `wip(guild): handoff hooks` commit crash before state.json persisted
    fs.writeFileSync(
      path.join(repoDir, "docs", "notes", "progress.md"),
      "# Progress\n\n<!-- GUILD:HANDOFF -->\n## Issue #42: Adopted Crash Entry\n",
      "utf8"
    );
    rawGit(repoDir, ["add", "-A"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "wip(guild): handoff hooks"]);
    const unpersistedHookSha = rawGit(repoDir, ["rev-parse", "HEAD"]);

    const resumed = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(resumed.state.publishing.handoffHooksApplied, true);
    assert.equal(resumed.state.publishing.handoffHooksSha, unpersistedHookSha);
    assert.equal(resumed.state.lastCheckpointSha, unpersistedHookSha);

    const patchAbsPath = path.join(seeded.questDir, "artifacts", "handoff-hooks.patch");
    assert.equal(fs.existsSync(patchAbsPath), true);

    const hookEvents = readEvents(seeded.questDir).filter(
      (e) => e.eventType === "handoff_hooks_applied"
    );
    assert.equal(hookEvents.length, 1);
    assert.equal(hookEvents[0].status, "ok");
    assert.equal(hookEvents[0].gitShaBefore, attemptCheckpointSha);
    assert.equal(hookEvents[0].gitShaAfter, unpersistedHookSha);
    assert.deepEqual(hookEvents[0].filesChanged, ["docs/notes/progress.md"]);
    assert.equal(hookEvents[0].artifactRefs.length, 1);
    assert.equal(hookEvents[0].artifactRefs[0].name, "handoff_hooks_patch");
    assert.equal(hookEvents[0].artifactRefs[0].path, "artifacts/handoff-hooks.patch");
    assert.equal(hookEvents[0].artifactRefs[0].sha256, computeSha256(patchAbsPath));
    assert.ok(hookEvents[0].summary.includes("Adopted unpersisted handoff hooks commit"));

    // Verify adopted entry was preserved without duplicating a second entry
    const progressContent = fs.readFileSync(
      path.join(repoDir, "docs", "notes", "progress.md"),
      "utf8"
    );
    assert.ok(progressContent.includes("## Issue #42: Adopted Crash Entry"));
    assert.equal(progressContent.includes("Fresh Template Entry"), false);
    assert.equal((progressContent.match(/Issue #42/g) ?? []).length, 1);
  });

  it("(h) unpersisted squashed commit crash recovery on a repo without handoffHooks falls through to detectUnpersistedSquash", async () => {
    const { guildRoot, repoDir, repoSlug } = setupTestEnv({
      repoSlug: "handoff-nohooks-squash-crash",
    });

    const gh = makeFakeGithub();
    const sleepFn = async () => {};
    const seeded = seedPrPublishingQuest({ guildRoot, repoDir, repoSlug });

    // Simulate crash right after createSquashedCommit before state.json persistence
    const { squashedSha } = await createSquashedCommit(
      repoDir,
      seeded.baseSha,
      seeded.checkpointSha,
      "feat(issue-42): Implement Phase Four Feature",
      { guildRoot }
    );
    assert.ok(squashedSha);

    const resumed = await resumeQuest({
      guildRoot,
      questId: seeded.questId,
      github: gh.api,
      sleepFn,
    });
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.state.state, "AWAITING_PR_APPROVAL");
    assert.equal(resumed.state.publishing.squashedSha, squashedSha);
    assert.equal(resumed.state.publishing.handoffHooksApplied, false);
    assert.equal(resumed.state.publishing.handoffHooksSha, null);

    const events = readEvents(seeded.questDir);
    assert.equal(
      events.some((e) => e.eventType === "handoff_hooks_applied"),
      false
    );
    assert.ok(
      events.some(
        (e) =>
          e.eventType === "pr_squashed" &&
          e.gitShaAfter === squashedSha &&
          e.summary.includes("Adopted unpersisted squashed commit")
      )
    );
  });
});
