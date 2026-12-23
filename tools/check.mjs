#!/usr/bin/env node
// @ts-check
/**
 * Self-contained cross-platform static verification and unit-test runner.
 * Strictly zero imports from `src/` so broken application code never breaks
 * the static check runner itself.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_UNIT_EXCLUDE_PATTERNS = Object.freeze([
  "test/fsm*.test.mjs",
  "test/artificer-parallel.test.mjs",
  "test/worktree-parallel.test.mjs",
]);

const SKIP_TEST_DIRS = new Set(["fixtures", "node_modules"]);
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const GITDIR_LINE_RE = /^gitdir:\s*(.+?)\s*$/im;

/**
 * Escapes regex metacharacters and compiles a simple POSIX-path glob pattern.
 * @param {string} pattern
 * @returns {RegExp}
 */
function compileGlob(pattern) {
  const normalized = String(pattern).replace(/\\/g, "/");
  let regexStr = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        regexStr += ".*";
        i += 1;
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr, process.platform === "win32" ? "i" : "");
}

/**
 * Inspects `<cwd>/.git` and returns the main repository checkout root when `cwd`
 * is a linked `git worktree`, or `null` for a standard repository checkout or
 * missing/malformed `.git` entry.
 * @param {string} cwd
 * @returns {string | null}
 */
export function resolveWorktreeMainRepo(cwd) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) {
    return null;
  }
  const dotGitPath = path.join(cwd, ".git");
  let stat;
  try {
    stat = fs.lstatSync(dotGitPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }

  let raw;
  try {
    raw = fs.readFileSync(dotGitPath, "utf8");
  } catch {
    return null;
  }

  const match = raw.match(GITDIR_LINE_RE);
  if (!match || !match[1]) {
    return null;
  }

  const gitDirRaw = match[1].trim();
  if (!gitDirRaw) {
    return null;
  }

  const isWinStyle = WINDOWS_DRIVE_ABS_RE.test(gitDirRaw) || gitDirRaw.startsWith("\\\\");
  const pathImpl = isWinStyle && process.platform !== "win32" ? path.win32 : path;

  const gitDir =
    isWinStyle || pathImpl.isAbsolute(gitDirRaw)
      ? pathImpl.normalize(gitDirRaw)
      : pathImpl.resolve(cwd, gitDirRaw);

  let commonGitDir = null;
  const commonDirFile = pathImpl.join(gitDir, "commondir");
  if (!isWinStyle || process.platform === "win32") {
    try {
      const commonRel = fs.readFileSync(commonDirFile, "utf8").trim();
      if (commonRel) {
        commonGitDir = pathImpl.isAbsolute(commonRel)
          ? pathImpl.normalize(commonRel)
          : pathImpl.resolve(gitDir, commonRel);
      }
    } catch {
      // Fall back to standard `<commonGitDir>/worktrees/<name>` layout below
    }
  }

  if (!commonGitDir) {
    commonGitDir = pathImpl.resolve(gitDir, "..", "..");
  }

  const mainRepoRoot = pathImpl.dirname(commonGitDir);
  if (!mainRepoRoot || mainRepoRoot === commonGitDir) {
    return null;
  }
  return mainRepoRoot;
}

/**
 * Resolves a devDependency entry script (e.g. `oxlint/bin/oxlint` or
 * `typescript/bin/tsc`) from `<cwd>/node_modules` first, falling back to the
 * main repository checkout's `node_modules` when running inside a linked
 * `git worktree`. Never runs `npm install` or performs network access.
 * @param {string} cwd
 * @param {string} pkgRelPath
 * @returns {{ entryPath: string, nodeModulesDir: string, fromMainRepo: boolean } | null}
 */
export function resolveDevPackageEntry(cwd, pkgRelPath) {
  if (typeof cwd !== "string" || typeof pkgRelPath !== "string" || !pkgRelPath.trim()) {
    return null;
  }

  const localNodeModules = path.join(cwd, "node_modules");
  const localEntry = path.join(localNodeModules, pkgRelPath);
  if (fs.existsSync(localEntry)) {
    return {
      entryPath: localEntry,
      nodeModulesDir: localNodeModules,
      fromMainRepo: false,
    };
  }

  const mainRepo = resolveWorktreeMainRepo(cwd);
  if (mainRepo) {
    const mainNodeModules = path.join(mainRepo, "node_modules");
    const mainEntry = path.join(mainNodeModules, pkgRelPath);
    if (fs.existsSync(mainEntry)) {
      return {
        entryPath: mainEntry,
        nodeModulesDir: mainNodeModules,
        fromMainRepo: true,
      };
    }
  }

  return null;
}

/**
 * Deterministically discovers unit test files under `<cwd>/test`, excluding
 * slow FSM/worktree integration test patterns.
 * @param {string} cwd
 * @param {{ excludePatterns?: readonly string[] }} [options]
 * @returns {string[]}
 */
export function discoverUnitTestFiles(
  cwd,
  { excludePatterns = DEFAULT_UNIT_EXCLUDE_PATTERNS } = {}
) {
  const testDir = path.join(cwd, "test");
  if (!fs.existsSync(testDir)) {
    throw new Error(`Test directory not found: ${testDir}`);
  }

  const excludeMatchers = (Array.isArray(excludePatterns) ? excludePatterns : []).map(compileGlob);
  /** @type {string[]} */
  const collected = [];

  /**
   * @param {string} currentDir
   * @param {string} relPrefix
   */
  function walk(currentDir, relPrefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_TEST_DIRS.has(entry.name)) {
          continue;
        }
        walk(fullPath, nextRel);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".test.mjs")) {
        continue;
      }
      const repoRel = `test/${nextRel}`;
      if (excludeMatchers.some((re) => re.test(repoRel))) {
        continue;
      }
      collected.push(repoRel);
    }
  }

  walk(testDir, "");
  collected.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (collected.length === 0) {
    throw new Error("No unit test files discovered under test/ after applying exclusions.");
  }

  return collected;
}

const SYSTEM_CA_FLAG = "--use-system-ca";
const SYSTEM_CA_FLAG_RE = /(?:^|\s)--use-system-ca(?:\s|$)/;

/**
 * Ensures `NODE_OPTIONS` includes `--use-system-ca` when supported by Node.js,
 * keeping `tools/check.mjs` self-contained with zero imports from `src/`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function withSystemCaNodeOptions(env = process.env) {
  if (!env || typeof env !== "object") {
    return env;
  }
  if (process.allowedNodeEnvironmentFlags?.has(SYSTEM_CA_FLAG) !== true) {
    return env;
  }
  const existing = typeof env.NODE_OPTIONS === "string" ? env.NODE_OPTIONS.trim() : "";
  if (SYSTEM_CA_FLAG_RE.test(existing)) {
    return env;
  }
  return {
    ...env,
    NODE_OPTIONS: existing ? `${existing} ${SYSTEM_CA_FLAG}` : SYSTEM_CA_FLAG,
  };
}

/**
 * Executes a single verification stage (`lint`, `typecheck`, `test:unit`, or `all`).
 * @param {string | undefined} stageName
 * @param {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   spawnSyncFn?: typeof spawnSync,
 *   stderr?: { write: (chunk: string) => any },
 * }} [options]
 * @returns {number}
 */
export function runStage(
  stageName,
  {
    cwd = process.cwd(),
    env = process.env,
    spawnSyncFn = spawnSync,
    stderr = process.stderr,
  } = {}
) {
  /**
   * @param {string} command
   * @param {string[]} args
   * @returns {number}
   */
  function execNode(command, args) {
    const res = spawnSyncFn(command, args, {
      cwd,
      env: withSystemCaNodeOptions(env),
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    });
    if (res.error) {
      stderr.write(`Error: Failed to spawn ${command}: ${res.error.message}\n`);
      return 1;
    }
    if (typeof res.status === "number") {
      return res.status;
    }
    stderr.write(`Error: Process terminated abnormally (signal=${res.signal ?? "unknown"}).\n`);
    return 1;
  }

  if (stageName === "lint") {
    const resolved = resolveDevPackageEntry(cwd, "oxlint/bin/oxlint");
    if (!resolved) {
      stderr.write(
        'Error: Missing devDependency "oxlint". Run "npm install" in the repository root.\n'
      );
      return 1;
    }
    return execNode(process.execPath, [
      resolved.entryPath,
      "--format",
      "unix",
      "bin",
      "src",
      "test",
      "tools",
    ]);
  }

  if (stageName === "typecheck") {
    const resolved = resolveDevPackageEntry(cwd, "typescript/bin/tsc");
    if (!resolved) {
      stderr.write(
        'Error: Missing devDependency "typescript". Run "npm install" in the repository root.\n'
      );
      return 1;
    }
    const args = [resolved.entryPath, "-p", "tsconfig.json", "--noEmit", "--pretty", "false"];
    if (resolved.fromMainRepo) {
      const localTypesDir = path.join(cwd, "node_modules", "@types");
      const fallbackTypesDir = path.join(resolved.nodeModulesDir, "@types");
      if (!fs.existsSync(localTypesDir) && fs.existsSync(fallbackTypesDir)) {
        args.push("--typeRoots", fallbackTypesDir);
      }
    }
    return execNode(process.execPath, args);
  }

  if (stageName === "test:unit") {
    let unitFiles;
    try {
      unitFiles = discoverUnitTestFiles(cwd);
    } catch (err) {
      stderr.write(`Error: ${err?.message || String(err)}\n`);
      return 1;
    }
    return execNode(process.execPath, ["--test", ...unitFiles]);
  }

  if (stageName === "all") {
    for (const subStage of ["lint", "typecheck", "test:unit"]) {
      const code = runStage(subStage, { cwd, env, spawnSyncFn, stderr });
      if (code !== 0) {
        return code;
      }
    }
    return execNode(process.execPath, ["--test"]);
  }

  stderr.write("Usage: node tools/check.mjs <lint|typecheck|test:unit|all>\n");
  return 1;
}

function isExecutedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  process.exitCode = runStage(process.argv[2]);
}
