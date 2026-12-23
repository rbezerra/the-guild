import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_UNIT_EXCLUDE_PATTERNS,
  discoverUnitTestFiles,
  resolveDevPackageEntry,
  resolveWorktreeMainRepo,
  runStage,
} from "../tools/check.mjs";
import { MAX_COMMENT_CHARS, formatGauntletComment } from "../src/core/comments.mjs";
import { buildFailureSummary } from "../src/core/gauntlet-parser.mjs";
import { validateManifest } from "../src/core/validators.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function makeTempDir(prefix = "guild-static-checks-") {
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

function walkSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function extractImportSpecifiers(source) {
  const specifiers = [];
  const staticFromRe = /^[ \t]*(?:import|export)\s+[\s\w$,{}*]+\s+from\s+["']([^"']+)["']/gm;
  const sideEffectRe = /^[ \t]*import\s+["']([^"']+)["']/gm;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticFromRe, sideEffectRe, dynamicRe]) {
    let match;
    while ((match = re.exec(source)) !== null) {
      specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function isLocalObserverAssetImport(spec, relPosixPath) {
  if (!relPosixPath.startsWith("src/observer/public/") || !spec.startsWith("/assets/")) {
    return false;
  }
  const assetRel = spec.slice("/assets/".length);
  if (
    assetRel.length === 0 ||
    assetRel.startsWith("/") ||
    assetRel.includes("..") ||
    assetRel.includes("\\")
  ) {
    return false;
  }
  const assetPath = path.join(REPO_ROOT, "src", "observer", "public", assetRel);
  return fs.statSync(assetPath, { throwIfNoEntry: false })?.isFile() === true;
}

describe("Static checks configuration & zero runtime dependencies guard", () => {
  it("keeps zero runtime dependencies in package.json, declares devDependencies/scripts, and imports zero third-party packages in bin/, src/, tools/", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));

    assert.equal(
      pkg.dependencies === undefined || Object.keys(pkg.dependencies).length === 0,
      true,
      "package.json must have zero runtime dependencies"
    );

    assert.ok(pkg.devDependencies && typeof pkg.devDependencies === "object");
    for (const devDep of ["oxlint", "typescript", "@types/node"]) {
      assert.equal(
        typeof pkg.devDependencies[devDep],
        "string",
        `Expected devDependency "${devDep}" in package.json`
      );
    }

    for (const scriptName of ["lint", "typecheck", "test:unit", "test", "check", "ui"]) {
      assert.equal(
        typeof pkg.scripts?.[scriptName],
        "string",
        `Expected npm script "${scriptName}" in package.json`
      );
    }

    const runtimeDirs = ["bin", "src", "tools"].map((d) => path.join(REPO_ROOT, d));
    const files = runtimeDirs.flatMap((d) => walkSourceFiles(d));
    assert.ok(files.length > 0);

    for (const filePath of files) {
      const content = fs.readFileSync(filePath, "utf8");
      const relPosixPath = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
      const specifiers = extractImportSpecifiers(content);
      for (const spec of specifiers) {
        const isAllowed =
          spec.startsWith("node:") ||
          spec.startsWith("./") ||
          spec.startsWith("../") ||
          isLocalObserverAssetImport(spec, relPosixPath);
        assert.equal(
          isAllowed,
          true,
          `Unexpected third-party import "${spec}" in ${relPosixPath}`
        );
      }
    }

    // Validate .oxlintrc.json and tsconfig.json parse cleanly with expected settings
    const oxlintCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, ".oxlintrc.json"), "utf8")
    );
    assert.equal(oxlintCfg.categories?.correctness, "error");
    assert.equal(oxlintCfg.rules?.["no-undef"], "error");
    assert.equal(
      Array.isArray(oxlintCfg.overrides) &&
        oxlintCfg.overrides.some(
          (ov) =>
            Array.isArray(ov.files) &&
            ov.files.includes("src/observer/public/*.js") &&
            ov.env?.browser === true
        ),
      true
    );

    const tsCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tsconfig.json"), "utf8"));
    assert.equal(tsCfg.compilerOptions?.allowJs, true);
    assert.equal(tsCfg.compilerOptions?.checkJs, false);
    assert.equal(tsCfg.compilerOptions?.noEmit, true);
    assert.equal(tsCfg.compilerOptions?.strict, false);
    assert.equal(tsCfg.compilerOptions?.alwaysStrict, true);
    assert.equal(tsCfg.compilerOptions?.noImplicitThis, true);
    assert.equal(tsCfg.compilerOptions?.noFallthroughCasesInSwitch, true);
    assert.deepEqual(tsCfg.include, ["bin/**/*.mjs", "src/**/*.mjs", "tools/**/*.mjs"]);
    assert.ok(tsCfg.exclude.includes("src/observer/public/**"));
  });

  it("validates repos/the-guild.json with fail-fast stage order lint -> typecheck -> test:unit -> test", () => {
    const manifestPath = path.join(REPO_ROOT, "repos", "the-guild.json");
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const res = validateManifest(raw);
    assert.equal(res.ok, true, JSON.stringify(res.errors));

    const commands = res.value.gauntlet.commands;
    assert.deepEqual(
      commands.map((c) => c.name),
      ["lint", "typecheck", "test:unit", "test"]
    );

    for (const cmd of commands) {
      assert.equal(cmd.required, true, `Stage "${cmd.name}" must be required: true`);
      assert.equal(cmd.continueOnFail, false, `Stage "${cmd.name}" must be continueOnFail: false`);
      assert.equal(cmd.cmd[0], "node", `Stage "${cmd.name}" must start with "node" for shell: false safety`);
    }
  });
});

describe("tools/check.mjs unit tests", () => {
  it("remains self-contained with zero imports from src/", () => {
    const content = fs.readFileSync(path.join(REPO_ROOT, "tools", "check.mjs"), "utf8");
    const specifiers = extractImportSpecifiers(content);
    assert.ok(specifiers.length > 0);
    for (const spec of specifiers) {
      assert.equal(
        spec.startsWith("node:"),
        true,
        `tools/check.mjs must only import Node built-ins, found "${spec}"`
      );
    }
  });

  it("discoverUnitTestFiles excludes slow integration suites, skips fixtures/dotdirs, normalizes POSIX paths, and throws on empty results", () => {
    assert.deepEqual(DEFAULT_UNIT_EXCLUDE_PATTERNS, [
      "test/fsm*.test.mjs",
      "test/artificer-parallel.test.mjs",
      "test/worktree-parallel.test.mjs",
    ]);

    const realUnits = discoverUnitTestFiles(REPO_ROOT);
    assert.ok(realUnits.includes("test/static-checks.test.mjs"));
    assert.ok(realUnits.includes("test/validators.test.mjs"));
    for (const excluded of [
      "test/fsm.test.mjs",
      "test/fsm-handoff-hooks.test.mjs",
      "test/fsm-pr-rework.test.mjs",
      "test/artificer-parallel.test.mjs",
      "test/worktree-parallel.test.mjs",
    ]) {
      assert.equal(realUnits.includes(excluded), false, `Expected ${excluded} to be excluded`);
    }
    for (const f of realUnits) {
      assert.equal(f.includes("\\"), false, `Expected POSIX path, got ${f}`);
    }
    const sortedCopy = [...realUnits].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(realUnits, sortedCopy);

    // Synthetic temp directory test
    const tmp = makeTempDir();
    const mk = (rel) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "// test\n", "utf8");
    };
    mk("test/b.test.mjs");
    mk("test/a.test.mjs");
    mk("test/sub/c.test.mjs");
    mk("test/fsm.test.mjs");
    mk("test/fsm-extra.test.mjs");
    mk("test/artificer-parallel.test.mjs");
    mk("test/worktree-parallel.test.mjs");
    mk("test/fixtures/skip-me.test.mjs");
    mk("test/.hidden/skip-hidden.test.mjs");
    mk("test/not-a-test.mjs");

    assert.deepEqual(discoverUnitTestFiles(tmp), [
      "test/a.test.mjs",
      "test/b.test.mjs",
      "test/sub/c.test.mjs",
    ]);

    // Empty result throws
    const emptyTmp = makeTempDir();
    fs.mkdirSync(path.join(emptyTmp, "test"), { recursive: true });
    fs.writeFileSync(path.join(emptyTmp, "test", "fsm.test.mjs"), "// slow\n", "utf8");
    assert.throws(() => discoverUnitTestFiles(emptyTmp), /No unit test files discovered/);
  });

  it("resolveWorktreeMainRepo handles normal repos, linked worktree .git pointers (LF/CRLF/Windows/relative/commondir), and malformed .git", () => {
    const tmp = makeTempDir();

    // 1. Standard repo with .git directory -> null
    const normalRepo = path.join(tmp, "normal-repo");
    fs.mkdirSync(path.join(normalRepo, ".git"), { recursive: true });
    assert.equal(resolveWorktreeMainRepo(normalRepo), null);

    // 2. Linked worktree with absolute path + CRLF + default ../.. fallback
    const mainRepo = path.join(tmp, "main-repo");
    const wtGitDir = path.join(mainRepo, ".git", "worktrees", "wt-1");
    const wtDir = path.join(tmp, "linked-wt-1");
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\r\n`, "utf8");
    assert.equal(
      resolveWorktreeMainRepo(wtDir)?.toLowerCase(),
      mainRepo.toLowerCase()
    );

    // 3. Linked worktree with relative gitdir + explicit commondir file
    const relWtDir = path.join(tmp, "linked-wt-rel");
    const nestedGitDir = path.join(mainRepo, ".git", "worktrees", "nested", "wt-2");
    fs.mkdirSync(nestedGitDir, { recursive: true });
    fs.mkdirSync(relWtDir, { recursive: true });
    fs.writeFileSync(path.join(nestedGitDir, "commondir"), "../../..\n", "utf8");
    const relPtr = path.relative(relWtDir, nestedGitDir).replace(/\\/g, "/");
    fs.writeFileSync(path.join(relWtDir, ".git"), `gitdir: ${relPtr}\n`, "utf8");
    assert.equal(
      resolveWorktreeMainRepo(relWtDir)?.toLowerCase(),
      mainRepo.toLowerCase()
    );

    // 4. Synthetic Windows drive-letter pointer
    const winWtDir = path.join(tmp, "linked-wt-win");
    fs.mkdirSync(winWtDir, { recursive: true });
    fs.writeFileSync(
      path.join(winWtDir, ".git"),
      "gitdir: D:/Repos/demo/.git/worktrees/demo-i32-abcd1234\r\n",
      "utf8"
    );
    assert.equal(
      resolveWorktreeMainRepo(winWtDir)?.replace(/\\/g, "/").toLowerCase(),
      "d:/repos/demo"
    );

    // 5. Missing or malformed .git -> null
    const badWt = path.join(tmp, "bad-wt");
    fs.mkdirSync(badWt, { recursive: true });
    assert.equal(resolveWorktreeMainRepo(badWt), null);
    fs.writeFileSync(path.join(badWt, ".git"), "not a gitdir pointer\n", "utf8");
    assert.equal(resolveWorktreeMainRepo(badWt), null);
  });

  it("resolveDevPackageEntry prefers local node_modules, falls back to linked main repo, and returns null when missing", () => {
    const tmp = makeTempDir();
    const mainRepo = path.join(tmp, "main");
    const wtDir = path.join(tmp, "wt");
    const wtGitDir = path.join(mainRepo, ".git", "worktrees", "wt");
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

    // Missing in both -> null
    assert.equal(resolveDevPackageEntry(wtDir, "oxlint/bin/oxlint"), null);

    // Present only in mainRepo -> falls back with fromMainRepo: true
    const mainOxlint = path.join(mainRepo, "node_modules", "oxlint", "bin", "oxlint");
    fs.mkdirSync(path.dirname(mainOxlint), { recursive: true });
    fs.writeFileSync(mainOxlint, "// main oxlint\n", "utf8");

    const fromMain = resolveDevPackageEntry(wtDir, "oxlint/bin/oxlint");
    assert.ok(fromMain);
    assert.equal(fromMain.fromMainRepo, true);
    assert.equal(fromMain.entryPath.toLowerCase(), mainOxlint.toLowerCase());

    // Present locally -> prefers local with fromMainRepo: false
    const localOxlint = path.join(wtDir, "node_modules", "oxlint", "bin", "oxlint");
    fs.mkdirSync(path.dirname(localOxlint), { recursive: true });
    fs.writeFileSync(localOxlint, "// local oxlint\n", "utf8");

    const fromLocal = resolveDevPackageEntry(wtDir, "oxlint/bin/oxlint");
    assert.ok(fromLocal);
    assert.equal(fromLocal.fromMainRepo, false);
    assert.equal(fromLocal.entryPath.toLowerCase(), localOxlint.toLowerCase());
  });

  it("runStage enforces fail-fast sequencing in all, forwards --typeRoots in linked worktrees, and exits 1 with actionable stderr when devDeps are missing", () => {
    const tmp = makeTempDir();
    const mainRepo = path.join(tmp, "main");
    const wtDir = path.join(tmp, "wt");
    const wtGitDir = path.join(mainRepo, ".git", "worktrees", "wt");
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(path.join(wtDir, "test"), { recursive: true });
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
    fs.writeFileSync(path.join(wtDir, "test", "sample.test.mjs"), "// unit\n", "utf8");

    // 1. Missing devDependencies return exit 1 with actionable stderr
    let errText = "";
    const missingLint = runStage("lint", {
      cwd: wtDir,
      stderr: { write: (s) => { errText += s; } },
    });
    assert.equal(missingLint, 1);
    assert.ok(errText.includes('Missing devDependency "oxlint"'));
    assert.ok(errText.includes("npm install"));

    errText = "";
    const missingTsc = runStage("typecheck", {
      cwd: wtDir,
      stderr: { write: (s) => { errText += s; } },
    });
    assert.equal(missingTsc, 1);
    assert.ok(errText.includes('Missing devDependency "typescript"'));

    // Unknown stage prints usage
    errText = "";
    const badStage = runStage("unknown-stage", {
      cwd: wtDir,
      stderr: { write: (s) => { errText += s; } },
    });
    assert.equal(badStage, 1);
    assert.ok(errText.includes("Usage: node tools/check.mjs"));

    // 2. Plant oxlint, typescript, and @types/node ONLY in mainRepo/node_modules
    const mainOxlint = path.join(mainRepo, "node_modules", "oxlint", "bin", "oxlint");
    const mainTsc = path.join(mainRepo, "node_modules", "typescript", "bin", "tsc");
    const mainTypesDir = path.join(mainRepo, "node_modules", "@types");
    fs.mkdirSync(path.dirname(mainOxlint), { recursive: true });
    fs.mkdirSync(path.dirname(mainTsc), { recursive: true });
    fs.mkdirSync(path.join(mainTypesDir, "node"), { recursive: true });
    fs.writeFileSync(mainOxlint, "", "utf8");
    fs.writeFileSync(mainTsc, "", "utf8");

    // Happy path `all`: lint -> typecheck (with --typeRoots!) -> test:unit -> test
    const calls = [];
    const okCode = runStage("all", {
      cwd: wtDir,
      spawnSyncFn: (command, args, opts) => {
        calls.push({ command, args, opts });
        return { status: 0, error: undefined, signal: null };
      },
      stderr: { write: () => {} },
    });
    assert.equal(okCode, 0);
    assert.equal(calls.length, 4);
    for (const c of calls) {
      assert.equal(c.command, process.execPath);
      assert.equal(c.opts.shell, false);
      assert.equal(c.opts.stdio, "inherit");
    }
    assert.ok(calls[0].args.includes("--format") && calls[0].args.includes("unix"));
    assert.ok(calls[1].args.includes("--noEmit") && calls[1].args.includes("--pretty"));
    const typeRootsIdx = calls[1].args.indexOf("--typeRoots");
    assert.ok(typeRootsIdx > 0, "Expected --typeRoots to be forwarded in linked worktree");
    assert.equal(
      calls[1].args[typeRootsIdx + 1].toLowerCase(),
      mainTypesDir.toLowerCase()
    );
    assert.deepEqual(calls[2].args, ["--test", "test/sample.test.mjs"]);
    assert.deepEqual(calls[3].args, ["--test"]);

    // Fail-fast in `all`: when stage 1 (lint) exits 1, stages 2, 3 & 4 must NOT run
    const lintFailCalls = [];
    const lintFailCode = runStage("all", {
      cwd: wtDir,
      spawnSyncFn: (command, args) => {
        lintFailCalls.push({ command, args });
        return { status: 1, error: undefined, signal: null };
      },
      stderr: { write: () => {} },
    });
    assert.equal(lintFailCode, 1);
    assert.equal(
      lintFailCalls.length,
      1,
      "Fail-fast must stop immediately after stage 1 (lint) fails"
    );

    // Fail-fast in `all`: when stage 2 (typecheck) exits 2, stages 3 & 4 must NOT run
    const failFastCalls = [];
    const failCode = runStage("all", {
      cwd: wtDir,
      spawnSyncFn: (command, args) => {
        failFastCalls.push({ command, args });
        if (failFastCalls.length === 2) {
          return { status: 2, error: undefined, signal: null };
        }
        return { status: 0, error: undefined, signal: null };
      },
      stderr: { write: () => {} },
    });
    assert.equal(failCode, 2);
    assert.equal(failFastCalls.length, 2, "Fail-fast must stop immediately after failing stage");
  });
});

describe("Gauntlet diagnostic parsing & comment rendering for oxlint and tsc", () => {
  it("parses oxlint --format unix and tsc --pretty false failure outputs cleanly and redacts secrets", () => {
    const secret = "ghp_staticchecksecret1234567890abcd";

    const oxlintOutput = [
      `src/core/example.mjs:14:7: 'unusedToken' is defined but never used. Allowed unused vars must match /^_/u. [Error/no-unused-vars] (${secret})`,
      "src/core/example.mjs:22:12: 'missingRef' is not defined. [Error/no-undef]",
      "",
      "2 problems",
    ].join("\n");

    const tscOutput = [
      `src/core/store.mjs(924,15): error TS2339: Property 'code' does not exist on type 'Error'. (${secret})`,
      "bin/guild.mjs(93,20): error TS2345: Argument of type 'string' is not assignable to parameter of type '\"boolean\" | \"string\"'.",
    ].join("\n");

    const summary = buildFailureSummary(
      [
        { name: "lint", exitCode: 1, output: oxlintOutput },
        { name: "typecheck", exitCode: 2, output: tscOutput },
      ],
      { secretValues: [secret] }
    );

    assert.ok(summary.fallbackExcerpt.length > 0);
    assert.ok(summary.fallbackExcerpt.includes("src/core/example.mjs:14:7"));
    assert.ok(summary.fallbackExcerpt.includes("no-unused-vars"));
    assert.ok(summary.fallbackExcerpt.includes("TS2339"));
    assert.equal(summary.fallbackExcerpt.includes(secret), false);
    assert.ok(summary.fallbackExcerpt.includes("[REDACTED]"));

    const comment = formatGauntletComment({
      questId: "the-guild-issue-32-test",
      commentKey: "gauntlet-attempt-1",
      attempt: 1,
      outcome: "retry",
      report: {
        verdict: "FAIL",
        preflightOk: true,
        commands: [
          { name: "lint", required: true, passed: false, exitCode: 1, durationMs: 85 },
          { name: "typecheck", required: true, passed: false, exitCode: 2, durationMs: 920 },
        ],
        excerpt: `[command: lint exit=1]\n${oxlintOutput}`,
        failureSummary: summary,
      },
      durationMs: 1005,
    });

    assert.ok(comment.includes("### ⚔️ Gauntlet — Trial Failed (Attempt #1)"));
    assert.ok(comment.includes("- `lint`: **FAIL** (exit 1, 85ms)"));
    assert.ok(comment.includes("- `typecheck`: **FAIL** (exit 2, 920ms)"));
    assert.ok(comment.includes("**Failure Excerpt:**"));
    assert.ok(comment.includes("no-unused-vars"));
    assert.ok(comment.includes("TS2339"));
    assert.equal(comment.includes(secret), false);
    assert.ok(comment.length <= MAX_COMMENT_CHARS);
    assert.ok(comment.endsWith("<!-- guild-comment: the-guild-issue-32-test:gauntlet-attempt-1 -->"));
  });
});
