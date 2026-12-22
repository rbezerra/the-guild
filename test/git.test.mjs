import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  HANDOFF_HOOK_COMMIT_MESSAGE,
  applyWorktreeChanges,
  archiveAndRollback,
  assertBranchAvailable,
  assertCleanWorkingTree,
  assertUnchangedRepo,
  auditWriteChanges,
  checkBaseSync,
  checkoutFeatureBranch,
  createCheckpointCommit,
  createHandoffHookCommit,
  createSquashedCommit,
  createWorktree,
  detectUnpersistedHandoffCommit,
  detectUnpersistedSquash,
  detectUnpersistedWaveCheckpoint,
  diffFilesNoIndex,
  findWorktreeForBranch,
  getBranchHeadSha,
  getCurrentBranch,
  getDiff,
  getDiffStat,
  getHeadSha,
  listChangedFiles,
  listModifiedPreexistingTests,
  listWorktrees,
  pruneWorktrees,
  pushBranch,
  removeWorktree,
  resolveRefSha,
  resolveWorktreeGitDirs,
  snapshotIgnoredFiles,
  switchBranch,
  writeRangePatch,
} from "../src/core/git.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-git-test-") {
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

function initMainRepo(dir, { withUserConfig = true } = {}) {
  rawGit(dir, ["init"]);
  rawGit(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  rawGit(dir, ["config", "core.autocrlf", "false"]);
  if (withUserConfig) {
    rawGit(dir, ["config", "user.name", "Test User"]);
    rawGit(dir, ["config", "user.email", "test@example.com"]);
  }
}

function createRepoWithRemote({ withUserConfig = true } = {}) {
  const root = makeTempDir();
  const bareDir = path.join(root, "origin.git");
  const repoDir = path.join(root, "repo");
  const guildRoot = path.join(root, "guild-root");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(guildRoot, { recursive: true });

  rawGit(bareDir, ["init", "--bare"]);
  rawGit(bareDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  initMainRepo(repoDir, { withUserConfig });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n*.log\n", "utf8");
  fs.mkdirSync(path.join(repoDir, "api/test"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "api"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "api/Dockerfile.dev"), "FROM node:22\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "api/test/arbiter_test.exs"), "defmodule ArbiterTest do\nend\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".env.example"), "API_KEY=\n", "utf8");

  rawGit(repoDir, ["add", "."]);
  rawGit(repoDir, [
    "-c",
    "user.name=Test User",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--no-verify",
    "-m",
    "chore: initial commit",
  ]);
  rawGit(repoDir, ["remote", "add", "origin", bareDir]);
  rawGit(repoDir, ["push", "-u", "origin", "main"]);

  return { root, bareDir, repoDir, guildRoot };
}

describe("preflight, branch management, and base sync", () => {
  it("checks clean working tree, branch, head SHA, diff, and branch switching", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };

    assert.equal(await getCurrentBranch(repoDir, opts), "main");
    const head1 = await getHeadSha(repoDir, opts);
    assert.match(head1, /^[0-9a-f]{40}$/);

    // Ignored files do not fail assertCleanWorkingTree
    fs.writeFileSync(path.join(repoDir, "debug.log"), "ignored\n", "utf8");
    const clean = await assertCleanWorkingTree(repoDir, opts);
    assert.equal(clean.clean, true);

    // Untracked non-ignored file fails assertCleanWorkingTree
    fs.writeFileSync(path.join(repoDir, "untracked.txt"), "dirty\n", "utf8");
    await assert.rejects(() => assertCleanWorkingTree(repoDir, opts), {
      code: "DIRTY_WORKING_TREE",
    });
    fs.unlinkSync(path.join(repoDir, "untracked.txt"));

    const { branchName, baseSha } = await checkoutFeatureBranch(
      repoDir,
      "main",
      "feature/issue-4-arbiter",
      opts
    );
    assert.equal(branchName, "feature/issue-4-arbiter");
    assert.equal(baseSha, head1);
    assert.equal(await getCurrentBranch(repoDir, opts), "feature/issue-4-arbiter");

    fs.writeFileSync(path.join(repoDir, "README.md"), "# Updated\n", "utf8");
    const diffWt = await getDiff(repoDir, baseSha, null, opts);
    assert.match(diffWt, /\+.# Updated|\+# Updated/);

    rawGit(repoDir, ["checkout", "--", "README.md"]);
    await switchBranch(repoDir, "main", opts);
    assert.equal(await getCurrentBranch(repoDir, opts), "main");
  });

  it("checks base sync in online and offline modes", async () => {
    const { root, bareDir, repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };

    // Create a second clone to push an upstream commit to origin/main
    const peerDir = path.join(root, "peer");
    rawGit(root, ["clone", bareDir, peerDir]);
    rawGit(peerDir, ["config", "user.name", "Peer"]);
    rawGit(peerDir, ["config", "user.email", "peer@example.com"]);
    fs.writeFileSync(path.join(peerDir, "upstream.txt"), "from peer\n", "utf8");
    rawGit(peerDir, ["add", "upstream.txt"]);
    rawGit(peerDir, ["commit", "-m", "feat: upstream commit"]);
    rawGit(peerDir, ["push", "origin", "main"]);
    const upstreamSha = rawGit(peerDir, ["rev-parse", "HEAD"]);

    // Offline does not fetch so behind stays 0
    const offlineSync = await checkBaseSync(repoDir, "main", { ...opts, offline: true });
    assert.equal(offlineSync.fetched, false);
    assert.equal(offlineSync.behind, 0);
    assert.equal(offlineSync.ahead, 0);

    // Online fetches and detects behind === 1
    const onlineSync = await checkBaseSync(repoDir, "main", { ...opts, offline: false });
    assert.equal(onlineSync.fetched, true);
    assert.equal(onlineSync.behind, 1);
    assert.equal(onlineSync.ahead, 0);
    assert.equal(onlineSync.originSha, upstreamSha);
  });

  it("refuses local and remote branch collisions", async () => {
    const { root, bareDir, repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };

    // Existing local branch collision
    rawGit(repoDir, ["branch", "feature/local-taken"]);
    await assert.rejects(
      () => assertBranchAvailable(repoDir, "feature/local-taken", opts),
      { code: "BRANCH_EXISTS" }
    );
    await assert.rejects(
      () => checkoutFeatureBranch(repoDir, "main", "feature/local-taken", opts),
      { code: "BRANCH_EXISTS" }
    );

    // Existing remote branch collision
    const peerDir = path.join(root, "peer-branch");
    rawGit(root, ["clone", bareDir, peerDir]);
    rawGit(peerDir, ["config", "user.name", "Peer"]);
    rawGit(peerDir, ["config", "user.email", "peer@example.com"]);
    rawGit(peerDir, ["checkout", "-b", "feature/remote-taken"]);
    rawGit(peerDir, ["push", "-u", "origin", "feature/remote-taken"]);

    await assert.rejects(
      () => assertBranchAvailable(repoDir, "feature/remote-taken", opts),
      { code: "BRANCH_EXISTS" }
    );
  });
});

describe("pre-subcommand gitGlobalArgs, empty hooks dir, and commit.gpgsign=false", () => {
  it("prepends gitGlobalArgs before subcommand and neutralizes failing repo hooks and gpgsign", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote({ withUserConfig: false });

    // Poison repo-local hooks, custom core.hooksPath, and gpg signing
    const repoHooksDir = path.join(repoDir, ".git/hooks");
    fs.mkdirSync(repoHooksDir, { recursive: true });
    fs.writeFileSync(path.join(repoHooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const customHooksDir = path.join(guildRoot, "poison-hooks");
    fs.mkdirSync(customHooksDir, { recursive: true });
    fs.writeFileSync(path.join(customHooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    rawGit(repoDir, ["config", "core.hooksPath", customHooksDir]);
    rawGit(repoDir, ["config", "commit.gpgsign", "true"]);
    rawGit(repoDir, ["config", "gpg.program", "nonexistent-gpg-binary"]);

    const opts = {
      guildRoot,
      gitGlobalArgs: ["-c", "user.name=Guild Control", "-c", "user.email=guild@example.com"],
    };

    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/hooks-test", opts);
    fs.writeFileSync(path.join(repoDir, "work.txt"), "hello\n", "utf8");
    const patchPath = path.join(guildRoot, "attempt-1.patch");

    const cp = await createCheckpointCommit(repoDir, 1, patchPath, opts);
    assert.match(cp.sha, /^[0-9a-f]{40}$/);
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%an", cp.sha]), "Guild Control");

    const { squashedSha } = await createSquashedCommit(
      repoDir,
      baseSha,
      cp.sha,
      "feat(issue-1): hooks neutralized",
      opts
    );
    assert.match(squashedSha, /^[0-9a-f]{40}$/);
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%an", squashedSha]), "Guild Control");
  });
});

describe("read-only and write-scoped security/boundary audits", () => {
  it("assertUnchangedRepo detects dirty working tree and HEAD changes", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const headSha = await getHeadSha(repoDir, opts);

    // Pre-existing ignored file is allowed
    fs.writeFileSync(path.join(repoDir, "runtime.log"), "ok\n", "utf8");
    const okRes = await assertUnchangedRepo(repoDir, headSha, opts);
    assert.equal(okRes.ok, true);

    // Tracked edit fails
    fs.writeFileSync(path.join(repoDir, "README.md"), "mutated\n", "utf8");
    await assert.rejects(() => assertUnchangedRepo(repoDir, headSha, opts), {
      code: "REPO_MUTATION_VIOLATION",
    });
    rawGit(repoDir, ["checkout", "--", "README.md"]);

    // Unexpected commit fails
    fs.writeFileSync(path.join(repoDir, "extra.txt"), "1\n", "utf8");
    rawGit(repoDir, ["add", "extra.txt"]);
    rawGit(repoDir, ["commit", "-m", "unauthorized"]);
    await assert.rejects(() => assertUnchangedRepo(repoDir, headSha, opts), {
      code: "REPO_MUTATION_VIOLATION",
    });
  });

  it("assertUnchangedRepo detects newly created gitignored files when preIgnoredSet is provided", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const headSha = await getHeadSha(repoDir, opts);

    // Pre-existing ignored file before snapshot
    fs.writeFileSync(path.join(repoDir, "preexisting.log"), "existing\n", "utf8");
    const preIgnoredSet = await snapshotIgnoredFiles(repoDir, opts);
    assert.equal(preIgnoredSet.has("preexisting.log"), true);

    // Passes when only pre-existing ignored file exists
    const okRes = await assertUnchangedRepo(repoDir, headSha, { ...opts, preIgnoredSet });
    assert.equal(okRes.ok, true);

    // Newly created gitignored file (.env) passes without preIgnoredSet (backward-compatible)
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=leaked\n", "utf8");
    const legacyRes = await assertUnchangedRepo(repoDir, headSha, opts);
    assert.equal(legacyRes.ok, true);

    // Newly created gitignored file fails with REPO_MUTATION_VIOLATION when preIgnoredSet is provided
    await assert.rejects(
      () => assertUnchangedRepo(repoDir, headSha, { ...opts, preIgnoredSet }),
      (err) => err.code === "REPO_MUTATION_VIOLATION" && err.files.includes(".env")
    );
  });

  it("blocks protected paths (including :(glob,icase) api/Dockerfile.dev), unauthorized commits, secrets, and zero-diff while exempting .env.example", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const protectedPaths = [
      ".github/workflows/**",
      "docker-compose*.yml",
      "**/Dockerfile*",
      "Makefile",
      "scripts/**",
    ];
    const testFilePatterns = ["**/test/**", "*_test.exs"];

    // Pre-existing ignored .env should be tolerated if unchanged/pre-existing
    fs.writeFileSync(path.join(repoDir, ".env"), "OLD_SECRET=1\n", "utf8");
    const preIgnored = await snapshotIgnoredFiles(repoDir, opts);
    assert.equal(preIgnored.has(".env"), true);

    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/audit-test", opts);

    // 1. Zero-diff fails
    await assert.rejects(
      () => auditWriteChanges(repoDir, baseSha, baseSha, protectedPaths, testFilePatterns, preIgnored, opts),
      { code: "ZERO_DIFF" }
    );

    // 2. Protected path match via :(glob,icase) on api/Dockerfile.dev
    fs.writeFileSync(path.join(repoDir, "api/Dockerfile.dev"), "FROM node:24\n", "utf8");
    await assert.rejects(
      () => auditWriteChanges(repoDir, baseSha, baseSha, protectedPaths, testFilePatterns, preIgnored, opts),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes("api/Dockerfile.dev")
    );
    rawGit(repoDir, ["checkout", "--", "api/Dockerfile.dev"]);

    // 3. Protected path match case-insensitively on Makefile / .github/workflows
    fs.mkdirSync(path.join(repoDir, ".GITHUB/workflows"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".GITHUB/workflows/ci.yml"), "name: ci\n", "utf8");
    await assert.rejects(
      () => auditWriteChanges(repoDir, baseSha, baseSha, protectedPaths, testFilePatterns, preIgnored, opts),
      { code: "PROTECTED_PATH_VIOLATION" }
    );
    fs.rmSync(path.join(repoDir, ".GITHUB"), { recursive: true, force: true });

    // 4. Newly created .env.local (ignored by .env*) or .pem fails
    fs.writeFileSync(path.join(repoDir, "server.pem"), "PEM\n", "utf8");
    await assert.rejects(
      () => auditWriteChanges(repoDir, baseSha, baseSha, protectedPaths, testFilePatterns, preIgnored, opts),
      (err) => err.code === "SECRET_FILE_VIOLATION" && err.files.includes("server.pem")
    );
    fs.unlinkSync(path.join(repoDir, "server.pem"));

    // 5. Exempt .env.example / .env.sample + flag modified pre-existing tests vs new tests
    fs.writeFileSync(path.join(repoDir, ".env.example"), "API_KEY=demo\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env.sample"), "SAMPLE=1\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "api/test/arbiter_test.exs"), "defmodule ArbiterTest do\n  # edited\nend\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "api/test/brand_new_test.exs"), "defmodule BrandNewTest do\nend\n", "utf8");

    const audit = await auditWriteChanges(
      repoDir,
      baseSha,
      baseSha,
      protectedPaths,
      testFilePatterns,
      preIgnored,
      opts
    );
    assert.equal(audit.ok, true);
    assert.deepEqual(audit.modifiedPreexistingTests, ["api/test/arbiter_test.exs"]);
    assert.equal(audit.filesChanged.includes("api/test/brand_new_test.exs"), true);

    // 6. Unauthorized commit check
    rawGit(repoDir, ["add", "."]);
    rawGit(repoDir, ["commit", "-m", "rogue commit"]);
    await assert.rejects(
      () => auditWriteChanges(repoDir, baseSha, baseSha, protectedPaths, testFilePatterns, preIgnored, opts),
      { code: "UNAUTHORIZED_COMMIT" }
    );
  });
});

describe("checkpoints, archiveAndRollback, squash, detectUnpersistedSquash, pushBranch, diffFilesNoIndex", () => {
  it("creates incremental checkpoints, lists modified pre-existing tests, squashes via commit-tree, detects unpersisted squash, and pushes idempotently", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/issue-7-squash", opts);

    // Attempt 1: modify README + modify pre-existing test
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Attempt 1\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "api/test/arbiter_test.exs"), "# modified test\n", "utf8");
    const patch1 = path.join(guildRoot, "artifacts/attempt-1.patch");
    const cp1 = await createCheckpointCommit(repoDir, 1, patch1, opts);
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%s", cp1.sha]), "wip(guild): attempt 1");
    assert.match(fs.readFileSync(patch1, "utf8"), /\+# Attempt 1/);

    // Attempt 2: add new source & new test
    fs.writeFileSync(path.join(repoDir, "api/arbiter.ex"), "defmodule Arbiter do\nend\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "api/test/new_test.exs"), "# new test\n", "utf8");
    const patch2 = path.join(guildRoot, "artifacts/attempt-2.patch");
    const cp2 = await createCheckpointCommit(repoDir, 2, patch2, opts);

    // Pre-existing modified test list across baseSha..cp2 excludes brand new test
    const modTests = await listModifiedPreexistingTests(
      repoDir,
      baseSha,
      cp2.sha,
      ["api/test/**", "*_test.exs"],
      opts
    );
    assert.deepEqual(modTests, ["api/test/arbiter_test.exs"]);

    // Before squash, detectUnpersistedSquash returns null
    assert.equal(await detectUnpersistedSquash(repoDir, baseSha, cp2.sha, opts), null);

    // Squash via commit-tree
    const { squashedSha } = await createSquashedCommit(
      repoDir,
      baseSha,
      cp2.sha,
      "feat(issue-7): implement arbiter",
      opts
    );
    assert.equal(await getHeadSha(repoDir, opts), squashedSha);
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%P", squashedSha]), baseSha);
    assert.equal(
      rawGit(repoDir, ["rev-parse", `${squashedSha}^{tree}`]),
      rawGit(repoDir, ["rev-parse", `${cp2.sha}^{tree}`])
    );

    // detectUnpersistedSquash finds squashedSha
    assert.equal(await detectUnpersistedSquash(repoDir, baseSha, cp2.sha, opts), squashedSha);

    // First push succeeds
    const push1 = await pushBranch(repoDir, "feature/issue-7-squash", squashedSha, opts);
    assert.deepEqual(push1, { pushed: true, remoteSha: squashedSha });

    // Second push with same expected SHA skips idempotently
    const push2 = await pushBranch(repoDir, "feature/issue-7-squash", squashedSha, opts);
    assert.deepEqual(push2, { pushed: false, remoteSha: squashedSha });

    // Diverged expected SHA throws REMOTE_DIVERGED without force-pushing
    await assert.rejects(
      () => pushBranch(repoDir, "feature/issue-7-squash", "0".repeat(40), opts),
      { code: "REMOTE_DIVERGED" }
    );
  });

  it("archiveAndRollback preserves pre-existing .env and tracked .env.example while removing newly introduced .env", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };

    // Pre-existing ignored .env and .gitignore change for .env.local
    fs.writeFileSync(path.join(repoDir, ".env"), "KEEP_ME=1\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env*\n!.env.example\n*.log\n", "utf8");
    rawGit(repoDir, ["add", ".gitignore"]);
    rawGit(repoDir, ["commit", "-m", "chore: ignore .env*"]);

    const preIgnored = await snapshotIgnoredFiles(repoDir, opts);
    assert.equal(preIgnored.has(".env"), true);

    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/rollback-test", opts);

    // Attempt 1 checkpoint
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Checkpoint 1\n", "utf8");
    const cp1 = await createCheckpointCommit(
      repoDir,
      1,
      path.join(guildRoot, "artifacts/attempt-1.patch"),
      opts
    );
    assert.notEqual(cp1.sha, baseSha);

    // Attempt 2 leaves tracked diff, untracked file, and newly created ignored .env.local
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Broken Attempt 2\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "scratch-new.txt"), "untracked work\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env.local"), "LEAKED=secret\n", "utf8");

    const archiveDir = path.join(guildRoot, "artifacts/aborted-implementing-2");
    const archived = await archiveAndRollback(repoDir, cp1.sha, archiveDir, preIgnored, opts);

    assert.equal(fs.existsSync(archived.trackedPatchPath), true);
    assert.match(fs.readFileSync(archived.trackedPatchPath, "utf8"), /\+# Broken Attempt 2/);
    assert.equal(archived.copiedFiles.includes("scratch-new.txt"), true);
    assert.equal(archived.copiedFiles.includes(".env.local"), true);
    assert.equal(
      fs.readFileSync(path.join(archiveDir, "files/scratch-new.txt"), "utf8"),
      "untracked work\n"
    );
    assert.equal(
      fs.readFileSync(path.join(archiveDir, "files/.env.local"), "utf8"),
      "LEAKED=secret\n"
    );

    // Repo restored to cp1.sha, untracked & newly ignored removed, pre-existing .env & .env.example preserved
    assert.equal(await getHeadSha(repoDir, opts), cp1.sha);
    assert.equal(fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), "# Checkpoint 1\n");
    assert.equal(fs.existsSync(path.join(repoDir, "scratch-new.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, ".env.local")), false);
    assert.equal(fs.readFileSync(path.join(repoDir, ".env"), "utf8"), "KEEP_ME=1\n");
    assert.equal(fs.existsSync(path.join(repoDir, ".env.example")), true);
  });

  it("diffFilesNoIndex normalizes LF, handles exit 0 and exit 1, and rejects invalid paths", async () => {
    const dir = makeTempDir("guild-noindex-");
    const guildRoot = path.join(dir, "guild");
    const baseline = path.join(dir, "spec.baseline.md");
    const edited = path.join(dir, "spec.md");

    // CRLF vs LF identical content -> exit 0 -> empty diff
    fs.writeFileSync(baseline, "# Spec\r\nLine 1\r\n", "utf8");
    fs.writeFileSync(edited, "# Spec\nLine 1\n", "utf8");
    const noDiff = await diffFilesNoIndex(baseline, edited, { guildRoot });
    assert.equal(noDiff, "");

    // Modified content -> exit 1 -> non-empty unified diff
    fs.writeFileSync(edited, "# Spec\nLine 1\nLine 2\n", "utf8");
    const withDiff = await diffFilesNoIndex(baseline, edited, { guildRoot });
    assert.match(withDiff, /\+Line 2/);
    assert.match(withDiff, /spec\.baseline\.md/);
    assert.match(withDiff, /spec\.md/);

    // Missing file -> error
    await assert.rejects(
      () => diffFilesNoIndex(path.join(dir, "missing.md"), edited, { guildRoot })
    );
  });
});

describe("worktree primitives, ownedPaths audit, deterministic merge, and per-wave checkpoints", () => {
  it("creates, lists, removes (with transient EBUSY retries), and prunes worktrees safely", async () => {
    const { root, repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const headSha = await getHeadSha(repoDir, opts);

    // Reject worktree nested inside repoDir
    await assert.rejects(
      () => createWorktree(repoDir, path.join(repoDir, "nested-wt"), headSha, opts),
      { code: "INVALID_WORKTREE_PATH" }
    );

    // Detached worktree
    const wtDetached = path.join(root, "wt-detached");
    const createdDetached = await createWorktree(repoDir, wtDetached, headSha, opts);
    assert.equal(createdDetached.headSha, headSha);
    assert.equal(createdDetached.branchName, null);
    assert.equal(fs.existsSync(wtDetached), true);

    // Named-branch worktree
    const wtBranch = path.join(root, "wt-branch");
    const createdBranch = await createWorktree(repoDir, wtBranch, headSha, {
      ...opts,
      branchName: "feature/wt-test",
    });
    assert.equal(createdBranch.branchName, "feature/wt-test");
    assert.equal(await getCurrentBranch(wtBranch, opts), "feature/wt-test");

    const listed = await listWorktrees(repoDir, opts);
    assert.ok(listed.length >= 3);
    assert.ok(listed.some((w) => w.detached));
    assert.ok(listed.some((w) => w.branch === "refs/heads/feature/wt-test"));

    // Simulate transient EBUSY twice before succeeding on 3rd attempt
    let removeCalls = 0;
    const sleepCalls = [];
    const retryRes = await removeWorktree(repoDir, wtDetached, {
      ...opts,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      runGitFn: async (rp, args) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          removeCalls += 1;
          if (removeCalls <= 2) {
            const e = new Error("EBUSY: resource busy or locked");
            e.code = "EBUSY";
            throw e;
          }
          fs.rmSync(wtDetached, { recursive: true, force: true });
          return { exitCode: 0, stdoutText: "", stderrText: "" };
        }
        return { exitCode: 0, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(removeCalls, 3);
    assert.deepEqual(sleepCalls, [100, 250]);
    assert.equal(retryRes.removed, true);
    assert.equal(retryRes.pruned, true);

    // Real remove + idempotent second call
    const realRemove = await removeWorktree(repoDir, wtBranch, opts);
    assert.equal(realRemove.removed, true);
    assert.equal(fs.existsSync(wtBranch), false);
    const idempotent = await removeWorktree(repoDir, wtBranch, opts);
    assert.equal(idempotent.removed, true);

    const pruned = await pruneWorktrees(repoDir, opts);
    assert.equal(pruned.ok, true);
  });

  it("enforces ownedPaths (including renames) and allowZeroDiff in auditWriteChanges", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/owned-audit", opts);
    const preIgnored = await snapshotIgnoredFiles(repoDir, opts);

    // allowZeroDiff returns ok with empty lists
    const zeroOk = await auditWriteChanges(
      repoDir,
      baseSha,
      baseSha,
      ["**/Dockerfile*"],
      ["test/**"],
      preIgnored,
      { ...opts, ownedPaths: ["src/**"], allowZeroDiff: true }
    );
    assert.equal(zeroOk.ok, true);
    assert.equal(zeroOk.zeroDiff, true);
    assert.deepEqual(zeroOk.touchedPaths, []);

    // In-scope file creation passes
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/ok.mjs"), "export const x = 1;\n", "utf8");
    const inScope = await auditWriteChanges(
      repoDir,
      baseSha,
      baseSha,
      ["**/Dockerfile*"],
      ["test/**"],
      preIgnored,
      { ...opts, ownedPaths: ["src/**"] }
    );
    assert.equal(inScope.ok, true);
    assert.deepEqual(inScope.filesChanged, ["src/ok.mjs"]);
    assert.deepEqual(inScope.touchedPaths, ["src/ok.mjs"]);

    // Out-of-scope edit fails with OWNED_PATH_VIOLATION
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Out of scope\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          ["**/Dockerfile*"],
          ["test/**"],
          preIgnored,
          { ...opts, ownedPaths: ["src/**"] }
        ),
      { code: "OWNED_PATH_VIOLATION" }
    );
    rawGit(repoDir, ["checkout", "--", "README.md"]);

    // Rename from out-of-scope source into in-scope target is caught via origPath
    rawGit(repoDir, ["mv", "README.md", "src/README.md"]);
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          ["**/Dockerfile*"],
          ["test/**"],
          preIgnored,
          { ...opts, ownedPaths: ["src/**"] }
        ),
      { code: "OWNED_PATH_VIOLATION" }
    );
    rawGit(repoDir, ["reset", "--hard", baseSha]);
    rawGit(repoDir, ["clean", "-fd"]);

    // Newly created ignored .env still blocked even with ownedPaths
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=1\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          ["**/Dockerfile*"],
          ["test/**"],
          preIgnored,
          { ...opts, ownedPaths: ["src/**"] }
        ),
      { code: "SECRET_FILE_VIOLATION" }
    );
    fs.unlinkSync(path.join(repoDir, ".env"));
  });

  it("applyWorktreeChanges handles additions, deletes, binaries, and file-replaced-by-directory; wave checkpoints squash cleanly", async () => {
    const { root, repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };

    // Add a plain file `foo` on main so we can test replacing file `foo` with directory `foo/bar.js`
    fs.writeFileSync(path.join(repoDir, "foo"), "plain file\n", "utf8");
    rawGit(repoDir, ["add", "foo"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "chore: add foo file"]);

    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/wave-merge", opts);
    const wt1 = path.join(root, "wt-wave1");
    await createWorktree(repoDir, wt1, baseSha, opts);

    // Replace file `foo` with directory `foo/bar.js`, add binary file, modify README.md
    fs.unlinkSync(path.join(wt1, "foo"));
    fs.mkdirSync(path.join(wt1, "foo"), { recursive: true });
    fs.writeFileSync(path.join(wt1, "foo/bar.js"), "export const bar = true;\n", "utf8");
    const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    fs.writeFileSync(path.join(wt1, "icon.bin"), binaryPayload);
    fs.writeFileSync(path.join(wt1, "README.md"), "# Wave 1\n", "utf8");

    const applied = await applyWorktreeChanges(repoDir, wt1, baseSha, opts);
    assert.deepEqual(applied.deleted, ["foo"]);
    assert.ok(applied.addedOrModified.includes("foo/bar.js"));
    assert.ok(applied.addedOrModified.includes("icon.bin"));
    assert.equal(fs.readFileSync(path.join(repoDir, "foo/bar.js"), "utf8"), "export const bar = true;\n");
    assert.deepEqual(fs.readFileSync(path.join(repoDir, "icon.bin")), binaryPayload);
    await removeWorktree(repoDir, wt1, opts);

    // Wave 1 checkpoint commit
    const wave1Patch = path.join(guildRoot, "artifacts/attempt-1-wave-1.patch");
    const w1 = await createCheckpointCommit(repoDir, 1, wave1Patch, { ...opts, waveNumber: 1 });
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%s", w1.sha]), "wip(guild): attempt 1 wave 1");

    // Detect unpersisted wave checkpoint
    const detected = await detectUnpersistedWaveCheckpoint(repoDir, baseSha, 1, 1, opts);
    assert.equal(detected, w1.sha);
    const wrongWave = await detectUnpersistedWaveCheckpoint(repoDir, baseSha, 1, 2, opts);
    assert.equal(wrongWave, null);

    // Wave 2 checkpoint commit + writeRangePatch + squash
    fs.writeFileSync(path.join(repoDir, "wave2.txt"), "wave 2 content\n", "utf8");
    const wave2Patch = path.join(guildRoot, "artifacts/attempt-1-wave-2.patch");
    const w2 = await createCheckpointCommit(repoDir, 1, wave2Patch, { ...opts, waveNumber: 2 });
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%s", w2.sha]), "wip(guild): attempt 1 wave 2");

    const consolidatedPatch = path.join(guildRoot, "artifacts/attempt-1.patch");
    await writeRangePatch(repoDir, baseSha, w2.sha, consolidatedPatch, opts);
    const patchContent = fs.readFileSync(consolidatedPatch, "utf8");
    assert.ok(patchContent.includes("foo/bar.js"));
    assert.ok(patchContent.includes("wave2.txt"));

    const changed = await listChangedFiles(repoDir, baseSha, w2.sha, opts);
    assert.ok(changed.includes("foo/bar.js"));
    assert.ok(changed.includes("wave2.txt"));

    const { squashedSha } = await createSquashedCommit(
      repoDir,
      baseSha,
      w2.sha,
      "feat(issue-22): wave squashed",
      opts
    );
    assert.equal(rawGit(repoDir, ["rev-list", "--count", `${baseSha}..${squashedSha}`]), "1");
  });
});

describe("allowedProtectedPaths audit and handoff hook commit/recovery", () => {
  it("allows exact control-plane working-tree edits via allowedProtectedPaths while rejecting siblings, renames, non-owned files, secrets, and omitted allowlists", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };

    fs.mkdirSync(path.join(repoDir, "docs/notes"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "docs/notes/progress.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "docs/notes/other.md"), "# Other Notes\n", "utf8");
    rawGit(repoDir, ["add", "docs/notes"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "chore: add notes"]);

    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/handoff-audit", opts);
    const preIgnored = await snapshotIgnoredFiles(repoDir, opts);
    const protectedPaths = ["docs/notes/**", "**/Dockerfile*"];
    const testFilePatterns = ["test/**"];

    // 1. Allows exact working-tree edit when path is in both ownedPaths and allowedProtectedPaths
    fs.writeFileSync(path.join(repoDir, "docs/notes/progress.md"), "# Progress\n\n- Entry 1\n", "utf8");
    const allowed = await auditWriteChanges(
      repoDir,
      baseSha,
      baseSha,
      protectedPaths,
      testFilePatterns,
      preIgnored,
      {
        ...opts,
        ownedPaths: ["docs/notes/progress.md"],
        allowedProtectedPaths: ["docs/notes/progress.md"],
        allowZeroDiff: true,
      }
    );
    assert.equal(allowed.ok, true);
    assert.deepEqual(allowed.filesChanged, ["docs/notes/progress.md"]);

    // Verifies ./ prefix, backslash, and case-insensitive normalization in allowedProtectedPaths
    const allowedNormalized = await auditWriteChanges(
      repoDir,
      baseSha,
      baseSha,
      protectedPaths,
      testFilePatterns,
      preIgnored,
      {
        ...opts,
        ownedPaths: ["docs/notes/progress.md"],
        allowedProtectedPaths: [".\\Docs\\Notes\\Progress.md"],
        allowZeroDiff: true,
      }
    );
    assert.equal(allowedNormalized.ok, true);

    // 2. Rejects protected path when allowedProtectedPaths is omitted (LLM audit path)
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          protectedPaths,
          testFilePatterns,
          preIgnored,
          { ...opts, ownedPaths: ["docs/notes/progress.md"] }
        ),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes("docs/notes/progress.md")
    );

    // 3. Rejects sibling protected file under docs/notes/**
    fs.writeFileSync(path.join(repoDir, "docs/notes/other.md"), "# Tampered\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          protectedPaths,
          testFilePatterns,
          preIgnored,
          {
            ...opts,
            ownedPaths: ["docs/notes/progress.md", "docs/notes/other.md"],
            allowedProtectedPaths: ["docs/notes/progress.md"],
          }
        ),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes("docs/notes/other.md")
    );
    rawGit(repoDir, ["checkout", "--", "docs/notes/other.md"]);

    // 4. Rejects rename away from a protected origPath into an allowed target path
    rawGit(repoDir, ["checkout", "--", "docs/notes/progress.md"]);
    rawGit(repoDir, ["mv", "docs/notes/other.md", "docs/notes/new-log.md"]);
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          protectedPaths,
          testFilePatterns,
          preIgnored,
          {
            ...opts,
            ownedPaths: ["docs/notes/new-log.md"],
            allowedProtectedPaths: ["docs/notes/new-log.md"],
          }
        ),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes("docs/notes/other.md")
    );
    rawGit(repoDir, ["reset", "--hard", baseSha]);
    rawGit(repoDir, ["clean", "-fd"]);

    // 5. Rejects non-owned files with OWNED_PATH_VIOLATION
    fs.writeFileSync(path.join(repoDir, "docs/notes/progress.md"), "# Progress\n\n- Entry 2\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Out of scope\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          protectedPaths,
          testFilePatterns,
          preIgnored,
          {
            ...opts,
            ownedPaths: ["docs/notes/progress.md"],
            allowedProtectedPaths: ["docs/notes/progress.md"],
          }
        ),
      (err) => err.code === "OWNED_PATH_VIOLATION" && err.files.includes("README.md")
    );
    rawGit(repoDir, ["checkout", "--", "README.md"]);

    // 6. Rejects newly created secret files with SECRET_FILE_VIOLATION
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_TOKEN=leaked\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          baseSha,
          protectedPaths,
          testFilePatterns,
          preIgnored,
          {
            ...opts,
            ownedPaths: ["docs/notes/progress.md"],
            allowedProtectedPaths: ["docs/notes/progress.md"],
          }
        ),
      (err) => err.code === "SECRET_FILE_VIOLATION" && err.files.includes(".env")
    );
    fs.unlinkSync(path.join(repoDir, ".env"));

    // 7. Still rejects committed protected paths between baseSha and expectedHeadSha
    rawGit(repoDir, ["add", "docs/notes/progress.md"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "rogue protected commit"]);
    const committedSha = await getHeadSha(repoDir, opts);
    await assert.rejects(
      () =>
        auditWriteChanges(
          repoDir,
          baseSha,
          committedSha,
          protectedPaths,
          testFilePatterns,
          preIgnored,
          {
            ...opts,
            ownedPaths: ["docs/notes/progress.md"],
            allowedProtectedPaths: ["docs/notes/progress.md"],
            allowZeroDiff: true,
          }
        ),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes("docs/notes/progress.md")
    );
  });

  it("creates handoff hook commits with redacted patches and detects unpersisted handoff commits safely", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/handoff-commit", opts);

    fs.writeFileSync(path.join(repoDir, "README.md"), "# Attempt 1\n", "utf8");
    const cp1 = await createCheckpointCommit(
      repoDir,
      1,
      path.join(guildRoot, "artifacts/attempt-1.patch"),
      opts
    );
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%s", cp1.sha]), "wip(guild): attempt 1");

    // No unpersisted handoff commit yet (falsy SHA or HEAD === expected)
    assert.equal(await detectUnpersistedHandoffCommit(repoDir, null, opts), null);
    assert.equal(await detectUnpersistedHandoffCommit(repoDir, "", opts), null);
    assert.equal(await detectUnpersistedHandoffCommit(repoDir, cp1.sha, opts), null);

    // Custom commitMessage override works and blank override falls back to default message
    fs.writeFileSync(path.join(repoDir, "override.txt"), "custom\n", "utf8");
    const customCp = await createCheckpointCommit(
      repoDir,
      2,
      path.join(guildRoot, "artifacts/attempt-2.patch"),
      { ...opts, commitMessage: "wip(guild): custom checkpoint" }
    );
    assert.equal(
      rawGit(repoDir, ["show", "-s", "--format=%s", customCp.sha]),
      "wip(guild): custom checkpoint"
    );

    fs.writeFileSync(path.join(repoDir, "blank-override.txt"), "fallback\n", "utf8");
    const fallbackCp = await createCheckpointCommit(
      repoDir,
      3,
      path.join(guildRoot, "artifacts/attempt-3.patch"),
      { ...opts, commitMessage: "   " }
    );
    assert.equal(
      rawGit(repoDir, ["show", "-s", "--format=%s", fallbackCp.sha]),
      "wip(guild): attempt 3"
    );

    // createHandoffHookCommit uses HANDOFF_HOOK_COMMIT_MESSAGE and writes redacted patch
    const fakeSecret = "super_secret_token_987654";
    fs.mkdirSync(path.join(repoDir, "docs/notes"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "docs/notes/progress.md"),
      `# Progress\n\n- Issue #3 note with ${fakeSecret}\n`,
      "utf8"
    );
    const hookPatchPath = path.join(guildRoot, "artifacts/handoff-hooks.patch");
    const hookCommit = await createHandoffHookCommit(repoDir, hookPatchPath, {
      ...opts,
      secretValues: [fakeSecret],
    });

    assert.match(hookCommit.sha, /^[0-9a-f]{40}$/);
    assert.equal(hookCommit.patchPath, hookPatchPath);
    assert.equal(HANDOFF_HOOK_COMMIT_MESSAGE, "wip(guild): handoff hooks");
    assert.equal(
      rawGit(repoDir, ["show", "-s", "--format=%s", hookCommit.sha]),
      HANDOFF_HOOK_COMMIT_MESSAGE
    );
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%P", hookCommit.sha]), fallbackCp.sha);

    const patchText = fs.readFileSync(hookPatchPath, "utf8");
    assert.ok(patchText.includes("docs/notes/progress.md"));
    assert.ok(patchText.includes("[REDACTED]"));
    assert.equal(patchText.includes(fakeSecret), false);

    // Adopts when single parent and commit subject both match
    assert.equal(
      await detectUnpersistedHandoffCommit(repoDir, fallbackCp.sha, opts),
      hookCommit.sha
    );

    // Returns null when expected parent differs
    assert.equal(await detectUnpersistedHandoffCommit(repoDir, cp1.sha, opts), null);
    assert.equal(await detectUnpersistedHandoffCommit(repoDir, baseSha, opts), null);

    // Returns null when parent matches but commit subject differs
    fs.writeFileSync(path.join(repoDir, "other.txt"), "non-handoff\n", "utf8");
    const nonHookCommit = await createCheckpointCommit(
      repoDir,
      4,
      path.join(guildRoot, "artifacts/attempt-4.patch"),
      opts
    );
    assert.equal(rawGit(repoDir, ["show", "-s", "--format=%P", nonHookCommit.sha]), hookCommit.sha);
    assert.equal(await detectUnpersistedHandoffCommit(repoDir, hookCommit.sha, opts), null);
  });

  it("getDiffStat returns accurate --stat output, handles identical SHAs, and redacts secretValues", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/diff-stat-test", opts);

    // Identical SHAs -> empty string
    assert.equal(await getDiffStat(repoDir, baseSha, baseSha, opts), "");
    assert.equal(await getDiffStat(repoDir, null, baseSha, opts), "");

    const secretToken = "ghp_secretfilename1234567890";
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Updated README\nLine 2\n", "utf8");
    fs.writeFileSync(path.join(repoDir, `note-${secretToken}.txt`), "hello\n", "utf8");
    const cp = await createCheckpointCommit(
      repoDir,
      1,
      path.join(guildRoot, "artifacts/diff-stat-1.patch"),
      opts
    );

    const stat = await getDiffStat(repoDir, baseSha, cp.sha, {
      ...opts,
      secretValues: [secretToken],
    });
    assert.ok(stat.includes("README.md"));
    assert.ok(stat.includes("2 files changed"));
    assert.equal(stat.includes(secretToken), false);
    assert.ok(stat.includes("[REDACTED]"));
  });

  it("getBranchHeadSha resolves local branch refs without checkout and returns null when missing", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const mainSha = await getHeadSha(repoDir, opts);
    assert.equal(await getBranchHeadSha(repoDir, "main", opts), mainSha);

    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/branch-head-test", opts);
    assert.equal(baseSha, mainSha);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Feature edit\n", "utf8");
    const cp = await createCheckpointCommit(
      repoDir,
      1,
      path.join(guildRoot, "artifacts/attempt-1.patch"),
      opts
    );

    // Switch back to main and resolve feature branch head without switching back
    await switchBranch(repoDir, "main", opts);
    assert.equal(await getCurrentBranch(repoDir, opts), "main");
    const featureSha = await getBranchHeadSha(repoDir, "feature/branch-head-test", opts);
    assert.match(featureSha, /^[0-9a-f]{40}$/);
    assert.equal(featureSha, cp.sha);
    assert.equal(await getBranchHeadSha(repoDir, "feature/does-not-exist", opts), null);
    assert.equal(await getBranchHeadSha(repoDir, "", opts), null);
  });

  it("pushBranch supports fast-forward rework pushes via expectedRemoteSha and rejects unexpected divergence", async () => {
    const { repoDir, bareDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const branch = "feature/rework-push";
    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", branch, opts);

    // Round 0 initial commit S1
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Round 0\n", "utf8");
    const cp1 = await createCheckpointCommit(
      repoDir,
      1,
      path.join(guildRoot, "artifacts/attempt-1.patch"),
      opts
    );
    const { squashedSha: s1 } = await createSquashedCommit(
      repoDir,
      baseSha,
      cp1.sha,
      "feat(issue-2): initial implementation",
      opts
    );
    const initialPush = await pushBranch(repoDir, branch, s1, opts);
    assert.equal(initialPush.pushed, true);
    assert.equal(initialPush.remoteSha, s1);

    // Round 1 fast-forward commit S2 parented on S1
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Round 1 rework\n", "utf8");
    const cp2 = await createCheckpointCommit(
      repoDir,
      2,
      path.join(guildRoot, "artifacts/attempt-2.patch"),
      opts
    );
    const { squashedSha: s2 } = await createSquashedCommit(
      repoDir,
      s1,
      cp2.sha,
      "fix(issue-2): address PR #1 review feedback (r1)",
      opts
    );

    // Without expectedRemoteSha, existing remote S1 is still rejected as REMOTE_DIVERGED
    await assert.rejects(
      () => pushBranch(repoDir, branch, s2, opts),
      (err) => err.code === "REMOTE_DIVERGED"
    );

    // With matching expectedRemoteSha === s1, fast-forward push succeeds
    const reworkPush = await pushBranch(repoDir, branch, s2, { ...opts, expectedRemoteSha: s1 });
    assert.equal(reworkPush.pushed, true);
    assert.equal(reworkPush.remoteSha, s2);
    assert.equal(rawGit(bareDir, ["rev-parse", `refs/heads/${branch}`]), s2);

    // Re-pushing identical squashedSha is idempotent
    const idemPush = await pushBranch(repoDir, branch, s2, { ...opts, expectedRemoteSha: s1 });
    assert.equal(idemPush.pushed, false);
    assert.equal(idemPush.remoteSha, s2);

    // Simulate concurrent remote push M1 from a second clone
    const cloneDir = makeTempDir("guild-git-clone-");
    rawGit(cloneDir, ["clone", bareDir, "."]);
    rawGit(cloneDir, ["config", "user.name", "Other Dev"]);
    rawGit(cloneDir, ["config", "user.email", "other@example.com"]);
    rawGit(cloneDir, ["checkout", branch]);
    fs.writeFileSync(path.join(cloneDir, "manual.txt"), "manual remote edit\n", "utf8");
    rawGit(cloneDir, ["add", "manual.txt"]);
    rawGit(cloneDir, ["commit", "--no-verify", "-m", "chore: manual remote commit"]);
    rawGit(cloneDir, ["push", "origin", branch]);
    const remoteM1 = rawGit(bareDir, ["rev-parse", `refs/heads/${branch}`]);

    // Local round 2 commit S3 still expects s2 -> must fail with REMOTE_DIVERGED and NOT force-push
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Round 2 rework\n", "utf8");
    const cp3 = await createCheckpointCommit(
      repoDir,
      3,
      path.join(guildRoot, "artifacts/attempt-3.patch"),
      opts
    );
    const { squashedSha: s3 } = await createSquashedCommit(
      repoDir,
      s2,
      cp3.sha,
      "fix(issue-2): address PR #1 review feedback (r2)",
      opts
    );
    await assert.rejects(
      () => pushBranch(repoDir, branch, s3, { ...opts, expectedRemoteSha: s2 }),
      (err) => err.code === "REMOTE_DIVERGED" && err.remoteSha === remoteM1
    );
    assert.equal(rawGit(bareDir, ["rev-parse", `refs/heads/${branch}`]), remoteM1);
  });

  it("auditWriteChanges allows committed handoff-hook protected paths via allowedCommittedProtectedPaths while still blocking working-tree edits and non-allowlisted committed paths", async () => {
    const { repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const { baseSha } = await checkoutFeatureBranch(repoDir, "main", "feature/rework-audit", opts);

    // Commit a handoff-hook protected file (docs/notes/progress.md) in the initial PR commit
    fs.mkdirSync(path.join(repoDir, "docs/notes"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "docs/notes/progress.md"), "# Progress\n- Initial\n", "utf8");
    rawGit(repoDir, ["add", "docs/notes/progress.md"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "feat(issue-2): initial PR with handoff hook"]);
    const s1 = await getHeadSha(repoDir, opts);

    const protectedPaths = [".github/workflows/**", "docs/notes/progress.md"];
    const testFilePatterns = ["test/**", "*.test.*"];
    const preIgnored = await snapshotIgnoredFiles(repoDir, opts);

    // Artificer edits README.md during rework
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Rework fix\n", "utf8");

    // Without allowedCommittedProtectedPaths, fails on committed docs/notes/progress.md
    await assert.rejects(
      () => auditWriteChanges(repoDir, baseSha, s1, protectedPaths, testFilePatterns, preIgnored, opts),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes("docs/notes/progress.md")
    );

    // With allowedCommittedProtectedPaths: ["docs/notes/progress.md"], rework edit passes
    const okRes = await auditWriteChanges(
      repoDir,
      baseSha,
      s1,
      protectedPaths,
      testFilePatterns,
      preIgnored,
      { ...opts, allowedCommittedProtectedPaths: ["docs/notes/progress.md"] }
    );
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.filesChanged, ["README.md"]);

    // Working-tree edit to docs/notes/progress.md is STILL rejected even with allowedCommittedProtectedPaths
    fs.writeFileSync(path.join(repoDir, "docs/notes/progress.md"), "# Progress\n- Tampered by LLM\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(repoDir, baseSha, s1, protectedPaths, testFilePatterns, preIgnored, {
          ...opts,
          allowedCommittedProtectedPaths: ["docs/notes/progress.md"],
        }),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes("docs/notes/progress.md")
    );
    rawGit(repoDir, ["checkout", "--", "docs/notes/progress.md"]);

    // Non-allowlisted committed protected path (.github/workflows/ci.yml) is STILL rejected
    fs.mkdirSync(path.join(repoDir, ".github/workflows"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".github/workflows/ci.yml"), "name: Tampered\n", "utf8");
    rawGit(repoDir, ["add", ".github/workflows/ci.yml"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "rogue ci edit"]);
    const sBad = await getHeadSha(repoDir, opts);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Rework fix 2\n", "utf8");
    await assert.rejects(
      () =>
        auditWriteChanges(repoDir, baseSha, sBad, protectedPaths, testFilePatterns, preIgnored, {
          ...opts,
          allowedCommittedProtectedPaths: ["docs/notes/progress.md"],
        }),
      (err) => err.code === "PROTECTED_PATH_VIOLATION" && err.files.includes(".github/workflows/ci.yml")
    );
  });

  it("supports existingBranch worktree attachment, findWorktreeForBranch, resolveRefSha, and resolveWorktreeGitDirs", async () => {
    const { root, repoDir, guildRoot } = createRepoWithRemote();
    const opts = { guildRoot };
    const mainSha = await getHeadSha(repoDir, opts);

    // Create a local feature branch without keeping it checked out in main repo
    rawGit(repoDir, ["branch", "feature/issue-6-wt", mainSha]);
    // Switch main repo to another branch to prove resolveRefSha resolves `main` regardless of HEAD
    rawGit(repoDir, ["checkout", "-b", "other-branch"]);
    fs.writeFileSync(path.join(repoDir, "other.txt"), "other\n", "utf8");
    rawGit(repoDir, ["add", "other.txt"]);
    rawGit(repoDir, ["commit", "--no-verify", "-m", "chore: other branch"]);
    assert.equal(await resolveRefSha(repoDir, "main", opts), mainSha);

    // Reject existingBranch without branchName
    const wtPath = path.join(root, "wt-existing");
    await assert.rejects(
      () => createWorktree(repoDir, wtPath, "feature/issue-6-wt", { ...opts, existingBranch: true }),
      (err) => err.code === "INVALID_WORKTREE_OPTIONS"
    );

    // Branch is not yet checked out in any worktree
    assert.equal(await findWorktreeForBranch(repoDir, "feature/issue-6-wt", opts), null);

    // Attach worktree to existing local branch
    const attached = await createWorktree(repoDir, wtPath, "feature/issue-6-wt", {
      ...opts,
      existingBranch: true,
      branchName: "feature/issue-6-wt",
    });
    assert.equal(attached.branchName, "feature/issue-6-wt");
    assert.equal(attached.headSha, mainSha);

    const found = await findWorktreeForBranch(repoDir, "feature/issue-6-wt", opts);
    assert.ok(found);
    assert.equal(found.branch, "refs/heads/feature/issue-6-wt");

    // resolveWorktreeGitDirs on standard repo vs linked worktree
    const mainDirs = resolveWorktreeGitDirs(repoDir);
    assert.equal(mainDirs.isLinkedWorktree, false);
    assert.equal(mainDirs.worktreeName, null);

    const linkedDirs = resolveWorktreeGitDirs(wtPath);
    assert.equal(linkedDirs.isLinkedWorktree, true);
    assert.equal(linkedDirs.worktreeName, path.basename(wtPath));
    assert.equal(
      linkedDirs.commonGitDir.replace(/\\/g, "/").toLowerCase(),
      path.join(repoDir, ".git").replace(/\\/g, "/").toLowerCase()
    );

    await removeWorktree(repoDir, wtPath, opts);
    assert.equal(await findWorktreeForBranch(repoDir, "feature/issue-6-wt", opts), null);

    // Synthetic Windows gitdir pointer + missing commondir fallback + explicit commondir override
    const synthWinWt = path.join(root, "synth-win-wt");
    fs.mkdirSync(synthWinWt, { recursive: true });
    fs.writeFileSync(
      path.join(synthWinWt, ".git"),
      "gitdir: D:/Repos/demo/.git/worktrees/demo-i6-abcd1234\r\n",
      "utf8"
    );
    const winDirs = resolveWorktreeGitDirs(synthWinWt);
    assert.equal(winDirs.isLinkedWorktree, true);
    assert.equal(winDirs.hasWindowsHostPath, true);
    assert.equal(winDirs.worktreeName, "demo-i6-abcd1234");
    assert.equal(winDirs.commonGitDir.replace(/\\/g, "/").toLowerCase(), "d:/repos/demo/.git");

    // Explicit commondir file pointing elsewhere is honored over ../.. fallback
    const customCommon = path.join(root, "custom-common-git");
    const customWtGitDir = path.join(customCommon, "worktrees", "nested", "wt-a");
    fs.mkdirSync(customWtGitDir, { recursive: true });
    fs.writeFileSync(path.join(customWtGitDir, "commondir"), "../../..\n", "utf8");
    const synthCustomWt = path.join(root, "synth-custom-wt");
    fs.mkdirSync(synthCustomWt, { recursive: true });
    fs.writeFileSync(path.join(synthCustomWt, ".git"), `gitdir: ${customWtGitDir}\n`, "utf8");
    const customDirs = resolveWorktreeGitDirs(synthCustomWt);
    assert.equal(customDirs.isLinkedWorktree, true);
    assert.equal(
      customDirs.commonGitDir.replace(/\\/g, "/").toLowerCase(),
      customCommon.replace(/\\/g, "/").toLowerCase()
    );
    assert.equal(customDirs.worktreeName, "nested/wt-a");
  });
});
