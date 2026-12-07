import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRuntimeDirs, spawnProcess } from "./process.mjs";
import { redact } from "./redactor.mjs";

const DEFAULT_GUILD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_GIT_TIMEOUT_MS = 60000;

function normalizeOpts(opts) {
  if (Array.isArray(opts)) {
    return { gitGlobalArgs: opts };
  }
  return opts && typeof opts === "object" ? opts : {};
}

function resolveEmptyHooksDir(opts) {
  if (typeof opts.emptyHooksDir === "string" && opts.emptyHooksDir.length > 0) {
    fs.mkdirSync(opts.emptyHooksDir, { recursive: true });
    return opts.emptyHooksDir;
  }
  const guildRoot =
    typeof opts.guildRoot === "string" && opts.guildRoot.length > 0
      ? opts.guildRoot
      : DEFAULT_GUILD_ROOT;
  return ensureRuntimeDirs(guildRoot).emptyHooksDir;
}

function createGitError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Executes a control-plane `git` command via `spawnProcess` with `gitGlobalArgs`,
 * empty `core.hooksPath`, and `commit.gpgsign=false` prepended before the subcommand.
 */
async function runGit(repoPath, subcommandArgs, opts = {}, extra = {}) {
  const normalized = normalizeOpts(opts);
  const gitGlobalArgs = Array.isArray(normalized.gitGlobalArgs)
    ? normalized.gitGlobalArgs.map(String)
    : [];
  const emptyHooksDir = resolveEmptyHooksDir(normalized);
  const secretValues = Array.isArray(normalized.secretValues) ? normalized.secretValues : [];
  const prefixArgs = [
    ...gitGlobalArgs,
    "-c",
    `core.hooksPath=${emptyHooksDir}`,
    "-c",
    "commit.gpgsign=false",
  ];
  const preSubcommandExtra = Array.isArray(extra.extraGlobalArgs) ? extra.extraGlobalArgs : [];
  const args = [...prefixArgs, ...preSubcommandExtra, ...subcommandArgs];
  const allowExitCodes = Array.isArray(extra.allowExitCodes) ? extra.allowExitCodes : [0];
  const timeoutMs =
    typeof normalized.timeoutMs === "number" && normalized.timeoutMs > 0
      ? normalized.timeoutMs
      : DEFAULT_GIT_TIMEOUT_MS;

  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    ...(normalized.env && typeof normalized.env === "object" ? normalized.env : {}),
  };

  const result = await spawnProcess({
    command: "git",
    args,
    cwd: repoPath,
    env,
    stdinText: extra.stdinText ?? null,
    timeoutMs,
    secretValues,
    onVerboseLine: normalized.onVerboseLine ?? null,
  });

  if (result.timedOut) {
    const detail = redact(result.stderrText || result.stdoutText || "", secretValues).trim();
    throw createGitError(
      `git ${subcommandArgs[0] ?? ""} timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`,
      "GIT_TIMEOUT",
      { exitCode: result.exitCode, stderr: detail }
    );
  }

  if (!allowExitCodes.includes(result.exitCode)) {
    const stderr = redact(result.stderrText || "", secretValues).trim();
    const stdout = redact(result.stdoutText || "", secretValues).trim();
    const detail = stderr || stdout || `exit code ${result.exitCode}`;
    throw createGitError(
      `git ${subcommandArgs.join(" ")} failed (exit ${result.exitCode}): ${detail}`,
      "GIT_ERROR",
      { exitCode: result.exitCode, stderr, stdout }
    );
  }

  return result;
}

function unquoteGitPath(rawPath) {
  let p = rawPath;
  if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
    p = p.slice(1, -1).replace(/\\(["\\tnr])/g, (_, ch) => {
      if (ch === "t") return "\t";
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      return ch;
    });
  }
  return p.replace(/\\/g, "/");
}

function parsePorcelainStatus(stdoutText) {
  if (!stdoutText) {
    return [];
  }
  const lines = stdoutText.split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    if (!line || line.length < 4) {
      continue;
    }
    const status = line.slice(0, 2);
    const body = line.slice(3);
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const arrowIdx = body.indexOf(" -> ");
      if (arrowIdx !== -1) {
        entries.push({
          status,
          origPath: unquoteGitPath(body.slice(0, arrowIdx)),
          path: unquoteGitPath(body.slice(arrowIdx + 4)),
        });
        continue;
      }
    }
    entries.push({
      status,
      origPath: null,
      path: unquoteGitPath(body),
    });
  }
  return entries;
}

function parseNameOnlyLines(stdoutText) {
  if (!stdoutText) {
    return [];
  }
  const seen = new Set();
  for (const line of stdoutText.split(/\r?\n/)) {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed) {
      continue;
    }
    seen.add(unquoteGitPath(trimmed));
  }
  return [...seen].sort();
}

function normalizeGlobPattern(pattern, { matchAnywhereIfNoSlash = false } = {}) {
  let normalized = String(pattern).trim().replace(/\\/g, "/");
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (matchAnywhereIfNoSlash && !normalized.includes("/")) {
    normalized = `**/${normalized}`;
  }
  return `:(glob,icase)${normalized}`;
}

function isPreIgnored(entryPath, preIgnoredSet) {
  if (!preIgnoredSet || preIgnoredSet.size === 0) {
    return false;
  }
  const normalized = entryPath.replace(/\\/g, "/");
  if (preIgnoredSet.has(normalized)) {
    return true;
  }
  for (const existing of preIgnoredSet) {
    if (existing.endsWith("/") && normalized.startsWith(existing)) {
      return true;
    }
  }
  return false;
}

function isForbiddenSecretFile(relPath) {
  const base = path.posix.basename(relPath.replace(/\\/g, "/")).toLowerCase();
  if (base === ".env.example" || base === ".env.sample") {
    return false;
  }
  if (base.startsWith(".env")) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key")) {
    return true;
  }
  return false;
}

async function resolveOriginRemoteExists(repoPath, opts) {
  const result = await runGit(repoPath, ["remote"], opts);
  const remotes = result.stdoutText
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  return remotes.includes("origin");
}

/**
 * Verifies the target repository working tree has no tracked or untracked changes.
 */
export async function assertCleanWorkingTree(repoPath, opts = {}) {
  const result = await runGit(
    repoPath,
    ["status", "--porcelain"],
    opts,
    { extraGlobalArgs: ["-c", "core.quotepath=false"] }
  );
  const entries = parsePorcelainStatus(result.stdoutText);
  if (entries.length > 0) {
    const preview = entries.slice(0, 10).map((e) => `${e.status} ${e.path}`).join(", ");
    throw createGitError(
      `Working tree is not clean in ${repoPath}: ${preview}`,
      "DIRTY_WORKING_TREE",
      { files: entries.map((e) => e.path) }
    );
  }
  return { clean: true };
}

/**
 * Returns the current checked-out branch name (or "HEAD" if detached).
 */
export async function getCurrentBranch(repoPath, opts = {}) {
  const sym = await runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"], opts, {
    allowExitCodes: [0, 1],
  });
  if (sym.exitCode === 0 && sym.stdoutText.trim()) {
    return sym.stdoutText.trim();
  }
  const rev = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"], opts);
  return rev.stdoutText.trim();
}

/**
 * Returns the full commit SHA at HEAD.
 */
export async function getHeadSha(repoPath, opts = {}) {
  const result = await runGit(repoPath, ["rev-parse", "--verify", "HEAD"], opts);
  return result.stdoutText.trim();
}

/**
 * Switches to an existing branch using `git checkout`.
 */
export async function switchBranch(repoPath, branchName, opts = {}) {
  await runGit(repoPath, ["checkout", branchName], opts);
  const headSha = await getHeadSha(repoPath, opts);
  return { branchName, headSha };
}

/**
 * Returns the diff between `fromSha` and `toSha` (or working tree when `toSha` is omitted).
 */
export async function getDiff(repoPath, fromSha, toSha = null, opts = {}) {
  const args = ["diff", "--no-ext-diff", fromSha];
  if (toSha) {
    args.push(toSha);
  }
  const result = await runGit(repoPath, args, opts);
  return result.stdoutText;
}

/**
 * Fetches `origin <baseBranch>` unless `opts.offline` is true, and returns ahead/behind counts.
 */
export async function checkBaseSync(repoPath, baseBranch, opts = {}) {
  const normalized = normalizeOpts(opts);
  const offline = Boolean(normalized.offline);
  let fetched = false;

  if (!offline) {
    await runGit(repoPath, ["fetch", "origin", baseBranch], normalized);
    fetched = true;
  }

  const localRefResult = await runGit(
    repoPath,
    ["rev-parse", "--verify", `refs/heads/${baseBranch}`],
    normalized,
    { allowExitCodes: [0, 128] }
  );
  const headSha =
    localRefResult.exitCode === 0
      ? localRefResult.stdoutText.trim()
      : await getHeadSha(repoPath, normalized);

  let originSha = null;
  const remoteRefResult = await runGit(
    repoPath,
    ["rev-parse", "--verify", `refs/remotes/origin/${baseBranch}`],
    normalized,
    { allowExitCodes: [0, 128] }
  );
  if (remoteRefResult.exitCode === 0) {
    originSha = remoteRefResult.stdoutText.trim();
  } else if (fetched) {
    const fetchHeadResult = await runGit(
      repoPath,
      ["rev-parse", "--verify", "FETCH_HEAD"],
      normalized,
      { allowExitCodes: [0, 128] }
    );
    if (fetchHeadResult.exitCode === 0) {
      originSha = fetchHeadResult.stdoutText.trim();
    }
  }

  if (!originSha) {
    return {
      ahead: 0,
      behind: 0,
      headSha,
      originSha: null,
      fetched,
    };
  }

  const countsResult = await runGit(
    repoPath,
    ["rev-list", "--left-right", "--count", `${headSha}...${originSha}`],
    normalized
  );
  const [aheadRaw = "0", behindRaw = "0"] = countsResult.stdoutText.trim().split(/\s+/);
  return {
    ahead: Number.parseInt(aheadRaw, 10) || 0,
    behind: Number.parseInt(behindRaw, 10) || 0,
    headSha,
    originSha,
    fetched,
  };
}

/**
 * Ensures `branchName` does not already exist locally or on `origin`.
 */
export async function assertBranchAvailable(repoPath, branchName, opts = {}) {
  const normalized = normalizeOpts(opts);
  const localRef = `refs/heads/${branchName}`;
  const localCheck = await runGit(
    repoPath,
    ["show-ref", "--verify", "--quiet", localRef],
    normalized,
    { allowExitCodes: [0, 1] }
  );
  if (localCheck.exitCode === 0) {
    throw createGitError(
      `Branch "${branchName}" already exists locally (${localRef}).`,
      "BRANCH_EXISTS",
      { branchName, location: "local" }
    );
  }

  if (!normalized.offline && (await resolveOriginRemoteExists(repoPath, normalized))) {
    const remoteCheck = await runGit(
      repoPath,
      ["ls-remote", "origin", localRef],
      normalized
    );
    if (remoteCheck.stdoutText.trim().length > 0) {
      throw createGitError(
        `Branch "${branchName}" already exists on origin (${localRef}).`,
        "BRANCH_EXISTS",
        { branchName, location: "remote" }
      );
    }
  }

  return { available: true, branchName };
}

/**
 * Verifies a clean working tree and unused branch name, then checks out a new branch from `baseBranch`.
 */
export async function checkoutFeatureBranch(repoPath, baseBranch, branchName, opts = {}) {
  await assertCleanWorkingTree(repoPath, opts);
  await assertBranchAvailable(repoPath, branchName, opts);

  const baseRef = await runGit(
    repoPath,
    ["rev-parse", "--verify", `refs/heads/${baseBranch}`],
    opts,
    { allowExitCodes: [0, 128] }
  );
  const baseSha =
    baseRef.exitCode === 0
      ? baseRef.stdoutText.trim()
      : (await runGit(repoPath, ["rev-parse", "--verify", baseBranch], opts)).stdoutText.trim();

  await runGit(repoPath, ["checkout", "-b", branchName, baseSha], opts);
  return { branchName, baseSha };
}

/**
 * Idempotently pushes `branchName` to `origin`, verifying remote state against `expectedSquashedSha`.
 */
export async function pushBranch(repoPath, branchName, expectedSquashedSha, opts = {}) {
  const ref = `refs/heads/${branchName}`;
  const lsRemote = await runGit(repoPath, ["ls-remote", "origin", ref], opts);
  const firstLine = lsRemote.stdoutText.trim().split(/\r?\n/).filter(Boolean)[0] ?? "";
  const remoteSha = firstLine ? firstLine.split(/\s+/)[0] : null;

  if (remoteSha) {
    if (remoteSha === expectedSquashedSha) {
      return { pushed: false, remoteSha };
    }
    throw createGitError(
      `Remote branch "origin/${branchName}" already exists at ${remoteSha}, expected ${expectedSquashedSha}. Refusing to force-push.`,
      "REMOTE_DIVERGED",
      { branchName, remoteSha, expectedSha: expectedSquashedSha }
    );
  }

  await runGit(repoPath, ["push", "-u", "origin", branchName], opts);
  return { pushed: true, remoteSha: expectedSquashedSha };
}

/**
 * Asserts the repository has an empty `git status --porcelain`, `HEAD === expectedHeadSha`,
 * and (when `opts.preIgnoredSet` is provided) no newly created ignored files.
 */
export async function assertUnchangedRepo(repoPath, expectedHeadSha, opts = {}) {
  const headSha = await getHeadSha(repoPath, opts);
  if (headSha !== expectedHeadSha) {
    throw createGitError(
      `Read-only repository check failed: expected HEAD ${expectedHeadSha}, got ${headSha}.`,
      "REPO_MUTATION_VIOLATION",
      { expectedHeadSha, actualHeadSha: headSha }
    );
  }

  const statusResult = await runGit(
    repoPath,
    ["status", "--porcelain"],
    opts,
    { extraGlobalArgs: ["-c", "core.quotepath=false"] }
  );
  const entries = parsePorcelainStatus(statusResult.stdoutText);
  if (entries.length > 0) {
    const files = entries.map((e) => e.path);
    throw createGitError(
      `Read-only repository check failed: working tree mutated (${files.join(", ")}).`,
      "REPO_MUTATION_VIOLATION",
      { expectedHeadSha, actualHeadSha: headSha, files }
    );
  }

  if (opts?.preIgnoredSet instanceof Set) {
    const postIgnoredSet = await snapshotIgnoredFiles(repoPath, opts);
    const newIgnored = [...postIgnoredSet]
      .filter((p) => !isPreIgnored(p, opts.preIgnoredSet))
      .sort();
    if (newIgnored.length > 0) {
      throw createGitError(
        `Read-only repository check failed: newly created ignored file(s) detected (${newIgnored.join(", ")}).`,
        "REPO_MUTATION_VIOLATION",
        { expectedHeadSha, actualHeadSha: headSha, files: newIgnored }
      );
    }
  }

  return { ok: true, headSha };
}

/**
 * Snapshots all currently ignored files reported by `git status --porcelain -uall --ignored`.
 */
export async function snapshotIgnoredFiles(repoPath, opts = {}) {
  const result = await runGit(
    repoPath,
    ["status", "--porcelain", "-uall", "--ignored"],
    opts,
    { extraGlobalArgs: ["-c", "core.quotepath=false"] }
  );
  const ignored = new Set();
  for (const entry of parsePorcelainStatus(result.stdoutText)) {
    if (entry.status === "!!") {
      ignored.add(entry.path);
    }
  }
  return ignored;
}

/**
 * Lists pre-existing test files (excluding newly added files) modified between `baseSha` and `lastCheckpointSha`.
 */
export async function listModifiedPreexistingTests(
  repoPath,
  baseSha,
  lastCheckpointSha,
  testFilePatterns = [],
  opts = {}
) {
  if (!Array.isArray(testFilePatterns) || testFilePatterns.length === 0) {
    return [];
  }
  if (!baseSha || (lastCheckpointSha && baseSha === lastCheckpointSha)) {
    return [];
  }

  const pathspecs = testFilePatterns.map((p) =>
    normalizeGlobPattern(p, { matchAnywhereIfNoSlash: true })
  );
  const args = ["diff", "--name-only", "--diff-filter=a", baseSha];
  if (lastCheckpointSha) {
    args.push(lastCheckpointSha);
  }
  args.push("--", ...pathspecs);

  const result = await runGit(repoPath, args, opts, {
    extraGlobalArgs: ["-c", "core.quotepath=false"],
  });
  return parseNameOnlyLines(result.stdoutText);
}

/**
 * Audits write-scoped edits for unauthorized commits, protected path edits,
 * newly created secret files, zero-diff attempts, and modified pre-existing test files.
 */
export async function auditWriteChanges(
  repoPath,
  baseSha,
  expectedHeadSha,
  protectedPaths = [],
  testFilePatterns = [],
  preIgnoredSet = new Set(),
  opts = {}
) {
  const actualHeadSha = await getHeadSha(repoPath, opts);
  if (actualHeadSha !== expectedHeadSha) {
    throw createGitError(
      `Unauthorized commit detected: expected HEAD ${expectedHeadSha}, found ${actualHeadSha}.`,
      "UNAUTHORIZED_COMMIT",
      {
        violation: {
          type: "unauthorized_commit",
          expectedHeadSha,
          actualHeadSha,
        },
      }
    );
  }

  const statusResult = await runGit(
    repoPath,
    ["status", "--porcelain", "-uall", "--ignored"],
    opts,
    { extraGlobalArgs: ["-c", "core.quotepath=false"] }
  );
  const statusEntries = parsePorcelainStatus(statusResult.stdoutText);

  const protectedViolations = new Set();
  if (Array.isArray(protectedPaths) && protectedPaths.length > 0) {
    const protectedSpecs = protectedPaths.map((p) => normalizeGlobPattern(p));

    if (baseSha && baseSha !== actualHeadSha) {
      const committedProtected = await runGit(
        repoPath,
        ["diff", "--name-only", baseSha, actualHeadSha, "--", ...protectedSpecs],
        opts,
        { extraGlobalArgs: ["-c", "core.quotepath=false"] }
      );
      for (const file of parseNameOnlyLines(committedProtected.stdoutText)) {
        protectedViolations.add(file);
      }
    }

    const wtProtected = await runGit(
      repoPath,
      ["status", "--porcelain", "-uall", "--ignored", "--", ...protectedSpecs],
      opts,
      { extraGlobalArgs: ["-c", "core.quotepath=false"] }
    );
    for (const entry of parsePorcelainStatus(wtProtected.stdoutText)) {
      if (entry.status === "!!" && isPreIgnored(entry.path, preIgnoredSet)) {
        continue;
      }
      protectedViolations.add(entry.path);
    }
  }

  if (protectedViolations.size > 0) {
    const files = [...protectedViolations].sort();
    throw createGitError(
      `Protected path modification violation: ${files.join(", ")}`,
      "PROTECTED_PATH_VIOLATION",
      {
        files,
        violation: {
          type: "protected_path",
          files,
        },
      }
    );
  }

  const secretViolations = [];
  for (const entry of statusEntries) {
    const isNewUntracked = entry.status === "??";
    const isNewIgnored = entry.status === "!!" && !isPreIgnored(entry.path, preIgnoredSet);
    const isAddedTracked = entry.status[0] === "A" || entry.status[1] === "A";
    if ((isNewUntracked || isNewIgnored || isAddedTracked) && isForbiddenSecretFile(entry.path)) {
      secretViolations.push(entry.path);
    }
  }

  if (secretViolations.length > 0) {
    const files = [...new Set(secretViolations)].sort();
    throw createGitError(
      `Forbidden secret file creation detected: ${files.join(", ")}`,
      "SECRET_FILE_VIOLATION",
      {
        files,
        violation: {
          type: "secret_file",
          files,
        },
      }
    );
  }

  const filesChanged = [...new Set(
    statusEntries
      .filter((entry) => entry.status !== "!!")
      .map((entry) => entry.path)
  )].sort();

  if (filesChanged.length === 0) {
    throw createGitError(
      "Artificer attempt produced zero working-tree changes.",
      "ZERO_DIFF",
      {
        files: [],
        violation: {
          type: "zero_diff",
          files: [],
        },
      }
    );
  }

  const modifiedPreexistingTests = await listModifiedPreexistingTests(
    repoPath,
    baseSha,
    null,
    testFilePatterns,
    opts
  );

  return {
    ok: true,
    filesChanged,
    modifiedPreexistingTests,
  };
}

/**
 * Stages all working-tree changes, creates an ephemeral checkpoint commit with `--no-verify`,
 * and writes `prevSha..newSha` diff to `patchOutPath`.
 */
export async function createCheckpointCommit(repoPath, attemptNumber, patchOutPath, opts = {}) {
  const normalized = normalizeOpts(opts);
  const secretValues = Array.isArray(normalized.secretValues) ? normalized.secretValues : [];
  const prevSha = await getHeadSha(repoPath, normalized);

  await runGit(repoPath, ["add", "-A"], normalized);
  await runGit(
    repoPath,
    ["commit", "--no-verify", "-m", `wip(guild): attempt ${attemptNumber}`],
    normalized
  );
  const sha = await getHeadSha(repoPath, normalized);

  const rawPatch = await getDiff(repoPath, prevSha, sha, normalized);
  const patchText = redact(rawPatch.replace(/\r\n/g, "\n"), secretValues);
  fs.mkdirSync(path.dirname(patchOutPath), { recursive: true });
  fs.writeFileSync(patchOutPath, patchText, "utf8");

  return { sha, patchPath: patchOutPath };
}

/**
 * Archives tracked diffs (`tracked.patch`) and newly created untracked/ignored files
 * to `archiveDir`, then rolls back the working tree to `lastCheckpointSha` without
 * deleting pre-existing ignored files.
 */
export async function archiveAndRollback(
  repoPath,
  lastCheckpointSha,
  archiveDir,
  preIgnoredSet = new Set(),
  opts = {}
) {
  const normalized = normalizeOpts(opts);
  const secretValues = Array.isArray(normalized.secretValues) ? normalized.secretValues : [];
  const targetSha = lastCheckpointSha || (await getHeadSha(repoPath, normalized));

  fs.mkdirSync(archiveDir, { recursive: true });

  const statusResult = await runGit(
    repoPath,
    ["status", "--porcelain", "-uall", "--ignored"],
    normalized,
    { extraGlobalArgs: ["-c", "core.quotepath=false"] }
  );
  const entries = parsePorcelainStatus(statusResult.stdoutText);

  const trackedDiffRaw = await getDiff(repoPath, targetSha, null, normalized);
  const trackedDiff = redact(trackedDiffRaw.replace(/\r\n/g, "\n"), secretValues);
  const trackedPatchPath = path.join(archiveDir, "tracked.patch");
  fs.writeFileSync(trackedPatchPath, trackedDiff, "utf8");

  const copiedFiles = [];
  const newIgnoredPaths = [];
  const filesRoot = path.join(archiveDir, "files");

  for (const entry of entries) {
    const isUntracked = entry.status === "??";
    const isNewIgnored = entry.status === "!!" && !isPreIgnored(entry.path, preIgnoredSet);
    if (!isUntracked && !isNewIgnored) {
      continue;
    }

    const srcPath = path.join(repoPath, entry.path);
    const destPath = path.join(filesRoot, entry.path);
    if (fs.existsSync(srcPath)) {
      const stat = fs.lstatSync(srcPath);
      if (stat.isSymbolicLink()) {
        // Never dereference symlinks into external archives.
      } else if (stat.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        fs.cpSync(srcPath, destPath, { recursive: true, verbatimSymlinks: true });
        copiedFiles.push(entry.path);
      } else {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(srcPath, destPath);
        copiedFiles.push(entry.path);
      }
    }

    if (isNewIgnored) {
      newIgnoredPaths.push(entry.path);
    }
  }

  await runGit(repoPath, ["reset", "--hard", targetSha], normalized);
  await runGit(repoPath, ["clean", "-fd"], normalized);

  for (const ignoredRelPath of newIgnoredPaths) {
    fs.rmSync(path.join(repoPath, ignoredRelPath), { recursive: true, force: true });
  }

  return {
    archiveDir,
    trackedPatchPath,
    copiedFiles,
  };
}

/**
 * Builds a single squashed commit directly from `lastCheckpointSha^{tree}` on parent `baseSha`
 * using Git plumbing (`commit-tree` + `update-ref` + `reset --hard`).
 */
export async function createSquashedCommit(
  repoPath,
  baseSha,
  lastCheckpointSha,
  message,
  opts = {}
) {
  const treeResult = await runGit(
    repoPath,
    ["rev-parse", "--verify", `${lastCheckpointSha}^{tree}`],
    opts
  );
  const treeSha = treeResult.stdoutText.trim();

  const commitResult = await runGit(
    repoPath,
    ["commit-tree", treeSha, "-p", baseSha],
    opts,
    { stdinText: message }
  );
  const squashedSha = commitResult.stdoutText.trim();

  const sym = await runGit(repoPath, ["symbolic-ref", "--quiet", "HEAD"], opts, {
    allowExitCodes: [0, 1],
  });
  const targetRef = sym.exitCode === 0 && sym.stdoutText.trim() ? sym.stdoutText.trim() : "HEAD";

  await runGit(repoPath, ["update-ref", targetRef, squashedSha], opts);
  await runGit(repoPath, ["reset", "--hard", squashedSha], opts);

  return { squashedSha };
}

/**
 * Detects an unpersisted squashed commit on crash recovery:
 * returns `HEAD` SHA when `HEAD !== lastCheckpointSha`, `HEAD` has single parent `baseSha`,
 * and `HEAD^{tree} === lastCheckpointSha^{tree}`; otherwise returns `null`.
 */
export async function detectUnpersistedSquash(repoPath, baseSha, lastCheckpointSha, opts = {}) {
  if (!baseSha || !lastCheckpointSha) {
    return null;
  }

  const headSha = await getHeadSha(repoPath, opts);
  if (headSha === lastCheckpointSha) {
    return null;
  }

  const parentsResult = await runGit(
    repoPath,
    ["show", "-s", "--format=%P", headSha],
    opts
  );
  const parents = parentsResult.stdoutText.trim().split(/\s+/).filter(Boolean);
  if (parents.length !== 1 || parents[0] !== baseSha) {
    return null;
  }

  const [headTreeRes, checkpointTreeRes] = await Promise.all([
    runGit(repoPath, ["rev-parse", "--verify", `${headSha}^{tree}`], opts),
    runGit(repoPath, ["rev-parse", "--verify", `${lastCheckpointSha}^{tree}`], opts),
  ]);

  if (headTreeRes.stdoutText.trim() !== checkpointTreeRes.stdoutText.trim()) {
    return null;
  }

  return headSha;
}

/**
 * Diffs two arbitrary files with LF-normalized inputs via `git diff --no-index`.
 * Treats exit codes 0 and 1 as valid output and > 1 as an error.
 */
export async function diffFilesNoIndex(baselinePath, editedPath, opts = {}) {
  const baselineRaw = fs.readFileSync(baselinePath, "utf8").replace(/\r\n/g, "\n");
  const editedRaw = fs.readFileSync(editedPath, "utf8").replace(/\r\n/g, "\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "guild-diff-"));
  const token = crypto.randomBytes(4).toString("hex");
  const baseName = `baseline-${token}.txt`;
  const editName = `edited-${token}.txt`;
  const tmpBaseline = path.join(tempDir, baseName);
  const tmpEdited = path.join(tempDir, editName);

  try {
    fs.writeFileSync(tmpBaseline, baselineRaw, "utf8");
    fs.writeFileSync(tmpEdited, editedRaw, "utf8");

    const result = await runGit(
      tempDir,
      ["diff", "--no-index", "--no-ext-diff", "--", baseName, editName],
      opts,
      { allowExitCodes: [0, 1] }
    );

    const baseLabel = path.basename(baselinePath);
    const editLabel = path.basename(editedPath);

    return result.stdoutText
      .replace(/\r\n/g, "\n")
      .split(baseName)
      .join(baseLabel)
      .split(editName)
      .join(editLabel);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
