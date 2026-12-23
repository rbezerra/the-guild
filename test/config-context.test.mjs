import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseGuildCliArgs } from "../bin/guild.mjs";
import {
  assertSandboxImageConfigured,
  canonicalizePath,
  resolveBranchName,
  resolveConfig,
  resolveRoleModelEffort,
  slugifyTitle,
} from "../src/config/manifest.mjs";
import { parseSandboxCliFlags } from "../src/core/sandbox.mjs";
import {
  DEFAULT_EXCLUDED_TREE_DIRS,
  MAX_CONTEXT_PACK_BYTES,
  MAX_INLINE_CONTEXT_FILE_BYTES,
  MAX_TREE_ENTRIES,
  ensureFreshContextPack,
  extractMarkdownToc,
} from "../src/core/context-pack.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    name: "sample-repo",
    baseBranch: "main",
    branchTemplate: "feature/issue-{issue_number}-{slug}",
    commitStyle: "conventional",
    gauntlet: {
      commands: [{ name: "test", cmd: ["node", "--version"] }],
    },
    ...overrides,
  };
}

function initGitRepo(repoPath, commitMessages = ["feat: initial commit"]) {
  execFileSync("git", ["init"], { cwd: repoPath, stdio: "ignore" });
  for (let i = 0; i < commitMessages.length; i += 1) {
    const markerFile = path.join(repoPath, `commit-${i}.txt`);
    fs.writeFileSync(markerFile, `commit ${i}\n`, "utf8");
    execFileSync("git", ["add", `commit-${i}.txt`], { cwd: repoPath, stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Guild Test",
        "-c",
        "user.email=guild-test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--no-verify",
        "-m",
        commitMessages[i],
      ],
      { cwd: repoPath, stdio: "ignore" }
    );
  }
}

describe("config/manifest", () => {
  it("canonicalizePath normalizes slashes and lowercases only on win32", () => {
    const raw = path.join("D:", "WorkSpace", "MyRepo", "..", "TargetRepo");
    const canonical = canonicalizePath(raw);
    assert.ok(!canonical.includes("\\"), "canonicalizePath should use forward slashes");

    if (process.platform === "win32") {
      assert.equal(canonical, path.resolve(raw).replace(/\\/g, "/").toLowerCase());
    } else {
      assert.equal(canonical, path.resolve(raw).replace(/\\/g, "/"));
    }
  });

  it("slugifyTitle normalizes NFD marks, truncates at maxLen, and falls back to 'task'", () => {
    assert.equal(slugifyTitle("Café & Crème Brûlée!"), "cafe-creme-brulee");
    assert.equal(slugifyTitle("   ---   "), "task");
    assert.equal(slugifyTitle(""), "task");

    const longSlug = slugifyTitle(
      "This is a very long issue title with trailing hyphen boundary test",
      40
    );
    assert.ok(longSlug.length <= 40);
    assert.ok(!longSlug.endsWith("-"));
    assert.ok(!longSlug.startsWith("-"));
  });

  it("resolveBranchName substitutes {issue_number} and {slug} and honors branchOverride", () => {
    const issue = { number: 42, title: "Fix Auth & Token Refresh!" };
    assert.equal(
      resolveBranchName("feature/issue-{issue_number}-{slug}", issue),
      "feature/issue-42-fix-auth-token-refresh"
    );
    assert.equal(
      resolveBranchName("feature/issue-{issue_number}-{slug}", issue, "custom/hotfix-42"),
      "custom/hotfix-42"
    );
  });

  it("resolveConfig performs --repo reverse lookup (case-insensitive on win32) and enforces override precedence", () => {
    const tmpRoot = makeTempDir("guild-cfg-");
    try {
      const guildRoot = path.join(tmpRoot, "the-guild");
      const reposDir = path.join(guildRoot, "repos");
      const targetRepo = path.join(tmpRoot, "Target-Checkout");
      fs.mkdirSync(reposDir, { recursive: true });
      fs.mkdirSync(targetRepo, { recursive: true });

      const manifest = makeValidManifest({
        name: "my-app",
        defaultLenses: ["combined"],
        paladinEnabled: false,
        contextFiles: ["README.md"],
      });
      fs.writeFileSync(path.join(reposDir, "my-app.json"), JSON.stringify(manifest), "utf8");

      const configuredRepoPath =
        process.platform === "win32" ? targetRepo.toUpperCase() : targetRepo;

      const localConfig = {
        schemaVersion: 1,
        defaultAdapter: "claude",
        model: "sonnet-local",
        effort: null, // null must NOT override defaults/manifest
        secretEnvVars: ["MY_CUSTOM_SECRET"],
        adapters: { claude: { binaryPath: null } },
        repos: {
          "my-app": {
            repoPath: configuredRepoPath,
            gitGlobalArgs: ["-c", "http.sslVerify=true"],
          },
        },
      };
      fs.writeFileSync(
        path.join(guildRoot, "guild.local.json"),
        JSON.stringify(localConfig),
        "utf8"
      );

      // Reverse lookup via path (with differing case on win32)
      const repoArg =
        process.platform === "win32" ? targetRepo.toLowerCase() : targetRepo;

      const resolved = resolveConfig({
        guildRoot,
        repoArg,
        cliOverrides: {
          adapter: undefined, // undefined must NOT override guild.local.json ("claude")
          model: "opus-cli", // non-undefined CLI overrides guild.local.json ("sonnet-local")
          paladinEnabled: true, // CLI overrides manifest (false)
          lenses: undefined, // undefined falls back to manifest (["combined"])
        },
      });

      assert.equal(resolved.repoSlug, "my-app");
      assert.equal(
        canonicalizePath(resolved.repoPath),
        canonicalizePath(targetRepo)
      );
      assert.equal(resolved.effective.adapter, "claude");
      assert.equal(resolved.effective.model, "opus-cli");
      assert.equal(resolved.effective.paladinEnabled, true);
      assert.deepEqual(resolved.effective.lenses, ["combined"]);
      assert.equal(resolved.effective.effort, null);

      // Lookup via slug name and --config override
      const altConfigPath = path.join(tmpRoot, "custom-manifest.json");
      fs.writeFileSync(
        altConfigPath,
        JSON.stringify(makeValidManifest({ name: "my-app", baseBranch: "develop" })),
        "utf8"
      );
      const resolvedByConfig = resolveConfig({
        guildRoot,
        configArg: altConfigPath,
      });
      assert.equal(resolvedByConfig.repoSlug, "my-app");
      assert.equal(resolvedByConfig.manifest.baseBranch, "develop");
      assert.equal(resolvedByConfig.effective.issueComments, true);

      // CLI issueComments: false overrides manifest issueComments: true
      const resolvedNoComments = resolveConfig({
        guildRoot,
        configArg: altConfigPath,
        cliOverrides: {
          issueComments: false,
        },
      });
      assert.equal(resolvedNoComments.effective.issueComments, false);
      assert.equal(resolvedNoComments.effective.illusionistEnabled, false);

      // CLI withIllusionist: true overrides default/manifest false
      const resolvedCliIllusionist = resolveConfig({
        guildRoot,
        configArg: altConfigPath,
        cliOverrides: {
          withIllusionist: true,
        },
      });
      assert.equal(resolvedCliIllusionist.effective.illusionistEnabled, true);

      // Manifest illusionistEnabled: true overrides default false; explicit CLI false overrides manifest true
      const illusionistManifestPath = path.join(tmpRoot, "illusionist-manifest.json");
      fs.writeFileSync(
        illusionistManifestPath,
        JSON.stringify(makeValidManifest({ name: "my-app", illusionistEnabled: true })),
        "utf8"
      );
      const resolvedFromManifest = resolveConfig({
        guildRoot,
        configArg: illusionistManifestPath,
      });
      assert.equal(resolvedFromManifest.effective.illusionistEnabled, true);

      const resolvedCliFalseOverride = resolveConfig({
        guildRoot,
        configArg: illusionistManifestPath,
        cliOverrides: {
          withIllusionist: false,
        },
      });
      assert.equal(resolvedCliFalseOverride.effective.illusionistEnabled, false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("core/context-pack", () => {
  it("extractMarkdownToc ignores headings inside ``` and ~~~ fenced code blocks", () => {
    const md = [
      "# Top Level",
      "Some intro text.",
      "```bash",
      "# bash comment should be ignored",
      "## not a heading",
      "```",
      "## Real Section",
      "~~~python",
      "# python comment ignored",
      "### also ignored",
      "~~~",
      "````markdown",
      "```",
      "# nested backtick fence ignored",
      "```",
      "````",
      "### Deep Heading ###",
      "#### Level 4 Ignored",
    ].join("\n");

    const toc = extractMarkdownToc(md);
    assert.deepEqual(toc, [
      { level: 1, title: "Top Level", line: 1 },
      { level: 2, title: "Real Section", line: 7 },
      { level: 3, title: "Deep Heading", line: 17 },
    ]);
  });

  it("ensureFreshContextPack embeds small files, generates TOC for >16KB markdown, previews >16KB non-markdown, skips missing files with warning, and redacts secrets", async () => {
    const tmpRoot = makeTempDir("guild-ctx-");
    try {
      const repoPath = path.join(tmpRoot, "repo");
      const questDir = path.join(tmpRoot, "quest");
      fs.mkdirSync(repoPath, { recursive: true });
      fs.mkdirSync(questDir, { recursive: true });

      initGitRepo(repoPath, ["feat: first", "fix: second commit"]);

      // Small context file (<= 16 KB) with a secret that must be redacted
      fs.writeFileSync(
        path.join(repoPath, "AGENTS.md"),
        "# Agent Rules\nToken: ghp_1234567890abcdefghij1234\nCustom: super_secret_value_123\n",
        "utf8"
      );

      // Large Markdown file (> 16384 bytes)
      const largeMdLines = ["# Large Design", "```sh", "# ignored comment", "```", "## Architecture"];
      while (Buffer.byteLength(largeMdLines.join("\n"), "utf8") <= MAX_INLINE_CONTEXT_FILE_BYTES + 512) {
        largeMdLines.push("Filler paragraph line for exceeding sixteen kilobytes in markdown.");
      }
      largeMdLines.push("### Final Section");
      fs.writeFileSync(path.join(repoPath, "LARGE.md"), largeMdLines.join("\n"), "utf8");

      // Large non-Markdown file (> 16384 bytes, > 64 lines)
      const largeTxtLines = [];
      for (let i = 1; i <= 100; i += 1) {
        largeTxtLines.push(`line-${String(i).padStart(3, "0")}: ${"x".repeat(200)}`);
      }
      fs.writeFileSync(path.join(repoPath, "BIG.txt"), largeTxtLines.join("\n"), "utf8");

      // Excluded directories must not appear in tree
      fs.mkdirSync(path.join(repoPath, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(repoPath, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
      fs.mkdirSync(path.join(repoPath, ".runtime"), { recursive: true });
      fs.writeFileSync(path.join(repoPath, ".runtime", "secret.tmp"), "ignore\n");

      const manifest = makeValidManifest({
        contextFiles: ["AGENTS.md", "MISSING.md", "LARGE.md", "BIG.txt"],
      });
      const issueSnapshot = {
        number: 12,
        title: "Build context pack",
        state: "OPEN",
        labels: ["enhancement"],
        url: "https://github.com/org/repo/issues/12",
        body: "Please inspect Bearer my_secret_bearer_token_99 and fix.",
      };

      const res1 = await ensureFreshContextPack(
        questDir,
        repoPath,
        manifest,
        issueSnapshot,
        ["super_secret_value_123"]
      );

      assert.equal(res1.path, "artifacts/context-pack.md");
      assert.equal(res1.updated, true);
      assert.ok(fs.existsSync(res1.absPath));
      assert.ok(res1.warnings.some((w) => w.includes("MISSING.md")));

      const content = fs.readFileSync(res1.absPath, "utf8");
      assert.ok(Buffer.byteLength(content, "utf8") <= MAX_CONTEXT_PACK_BYTES);
      assert.ok(content.includes("fix: second commit"));
      assert.ok(content.includes("AGENTS.md"));
      assert.ok(!content.includes("node_modules/pkg/index.js"));
      assert.ok(!content.includes(".runtime/secret.tmp"));

      // Redaction checks
      assert.ok(!content.includes("ghp_1234567890abcdefghij1234"));
      assert.ok(!content.includes("super_secret_value_123"));
      assert.ok(!content.includes("my_secret_bearer_token_99"));

      // Large markdown -> TOC with line numbers, ignoring fenced code comment
      assert.ok(content.includes("L1: # Large Design"));
      assert.ok(content.includes("L5: ## Architecture"));
      assert.ok(content.includes("### Final Section"));
      assert.ok(!content.includes("ignored comment"));

      // Large non-markdown -> first 64 lines + byte note
      assert.ok(content.includes("line-001:"));
      assert.ok(content.includes("line-064:"));
      assert.ok(!content.includes("line-065:"));
      assert.ok(content.includes("bytes"));

      // Idempotent second run -> updated: false
      const res2 = await ensureFreshContextPack(
        questDir,
        repoPath,
        manifest,
        issueSnapshot,
        ["super_secret_value_123"]
      );
      assert.equal(res2.updated, false);
      assert.equal(res2.sha256, res1.sha256);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces strict 65536-byte cap, truncates oversized issue snapshots to preserve >=16KB metadata, and bounds file tree at 200 entries", async () => {
    const tmpRoot = makeTempDir("guild-cap-");
    try {
      const repoPath = path.join(tmpRoot, "repo");
      const questDir = path.join(tmpRoot, "quest");
      fs.mkdirSync(repoPath, { recursive: true });
      fs.mkdirSync(questDir, { recursive: true });

      // Create 230 files to trigger MAX_TREE_ENTRIES (200)
      fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
      for (let i = 1; i <= 230; i += 1) {
        fs.writeFileSync(
          path.join(repoPath, "src", `file-${String(i).padStart(3, "0")}.js`),
          `export const n = ${i};\n`,
          "utf8"
        );
      }

      initGitRepo(repoPath, ["chore: repo with many files"]);

      const hugeBody = "A".repeat(70000);
      const manifest = makeValidManifest({ contextFiles: [] });
      const issueSnapshot = {
        number: 99,
        title: "Oversized issue",
        state: "OPEN",
        labels: [],
        body: hugeBody,
      };

      const res = await ensureFreshContextPack(questDir, repoPath, manifest, issueSnapshot);
      const content = fs.readFileSync(res.absPath, "utf8");
      const totalBytes = Buffer.byteLength(content, "utf8");

      assert.ok(totalBytes <= MAX_CONTEXT_PACK_BYTES, `Expected <= 65536 bytes, got ${totalBytes}`);
      assert.ok(content.includes("issue snapshot truncated"), "Oversized issue should be truncated");
      assert.ok(content.includes("chore: repo with many files"), "Git log metadata must still be preserved");
      assert.ok(content.includes(`truncated at ${MAX_TREE_ENTRIES} entries`));
      assert.ok(content.includes("src/file-001.js"));
      assert.ok(!content.includes("src/file-230.js"));

      // Priority 4 contextFiles truncation + digest update check
      const smallFilesManifest = makeValidManifest({
        contextFiles: ["doc-a.md", "doc-b.md", "doc-c.md", "doc-d.md"],
      });
      for (const name of smallFilesManifest.contextFiles) {
        fs.writeFileSync(
          path.join(repoPath, name),
          `# ${name}\n${"B".repeat(15000)}\n`,
          "utf8"
        );
      }
      const normalIssue = {
        number: 100,
        title: "Context file budget test",
        state: "OPEN",
        labels: [],
        body: "Normal issue body.",
      };
      const resA = await ensureFreshContextPack(questDir, repoPath, smallFilesManifest, normalIssue);
      assert.equal(resA.updated, true);
      const packA = fs.readFileSync(resA.absPath, "utf8");
      assert.ok(Buffer.byteLength(packA, "utf8") <= MAX_CONTEXT_PACK_BYTES);
      assert.ok(packA.includes("doc-a.md"));

      // Mutate doc-a.md -> updated: true with new sha256
      fs.writeFileSync(path.join(repoPath, "doc-a.md"), "# doc-a.md\nUpdated content.\n", "utf8");
      const resB = await ensureFreshContextPack(questDir, repoPath, smallFilesManifest, normalIssue);
      assert.equal(resB.updated, true);
      assert.notEqual(resB.sha256, resA.sha256);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("DEFAULT_EXCLUDED_TREE_DIRS excludes cross-stack build/cache dirs while preserving bin, src, non-dir files, and explicit contextFiles", async () => {
    assert.equal(Object.isFrozen(DEFAULT_EXCLUDED_TREE_DIRS), true);
    for (const dir of [
      ".git",
      "node_modules",
      "_build",
      "deps",
      "quests",
      ".runtime",
      "dist",
      "build",
      "target",
      ".venv",
      "venv",
      "__pycache__",
      "vendor",
    ]) {
      assert.ok(
        DEFAULT_EXCLUDED_TREE_DIRS.includes(dir),
        `Expected DEFAULT_EXCLUDED_TREE_DIRS to include '${dir}'`
      );
    }
    assert.equal(DEFAULT_EXCLUDED_TREE_DIRS.includes("bin"), false);
    assert.equal(DEFAULT_EXCLUDED_TREE_DIRS.includes("src"), false);

    const tmpRoot = makeTempDir("guild-excl-default-");
    try {
      const repoPath = path.join(tmpRoot, "repo");
      const questDir = path.join(tmpRoot, "quest");
      fs.mkdirSync(repoPath, { recursive: true });
      fs.mkdirSync(questDir, { recursive: true });

      const sampleFiles = [
        ["dist", "bundle.js"],
        ["dist", "report.md"],
        ["build", "output.o"],
        ["target", "release", "app"],
        [".venv", "bin", "activate"],
        ["__pycache__", "mod.pyc"],
        ["vendor", "pkg", "lib.go"],
        ["bin", "cli.mjs"],
        ["src", "index.mjs"],
        ["src", "vendor"],
      ];
      for (const parts of sampleFiles) {
        const fullPath = path.join(repoPath, ...parts);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(
          fullPath,
          parts[parts.length - 1] === "report.md" ? "# Build Report\n" : "sample\n",
          "utf8"
        );
      }

      initGitRepo(repoPath, ["feat: cross-stack layout"]);

      const manifest = makeValidManifest({ contextFiles: ["dist/report.md"] });
      const issueSnapshot = {
        number: 11,
        title: "Cross-stack exclusions",
        state: "OPEN",
        labels: ["enhancement"],
        body: "Verify default tree exclusions across stacks.",
      };

      const res = await ensureFreshContextPack(questDir, repoPath, manifest, issueSnapshot);
      const content = fs.readFileSync(res.absPath, "utf8");
      const treeStart = content.indexOf("## 3. Repository File Tree");
      const filesStart = content.indexOf("## 4. Context Files");
      assert.ok(treeStart >= 0, "Expected Repository File Tree section");
      assert.ok(filesStart > treeStart, "Expected Context Files section after tree");

      const treeSection = content.slice(treeStart, filesStart);
      for (const excluded of [
        "dist/bundle.js",
        "dist/report.md",
        "build/output.o",
        "target/release/app",
        ".venv/bin/activate",
        "__pycache__/mod.pyc",
        "vendor/pkg/lib.go",
      ]) {
        assert.ok(!treeSection.includes(excluded), `Expected '${excluded}' to be excluded from tree`);
      }

      assert.ok(treeSection.includes("bin/cli.mjs"));
      assert.ok(treeSection.includes("src/index.mjs"));
      assert.ok(treeSection.includes("src/vendor"));

      // Explicit manifest.contextFiles still resolves even under an excluded tree dir
      const filesSection = content.slice(filesStart);
      assert.ok(filesSection.includes("### dist/report.md"));
      assert.ok(filesSection.includes("# Build Report"));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("ensureFreshContextPack applies additive manifest.contextExcludeDirs, normalizes relative paths, invalidates cache, and ignores invalid raw entries", async () => {
    const tmpRoot = makeTempDir("guild-excl-custom-");
    try {
      const repoPath = path.join(tmpRoot, "repo");
      const questDir = path.join(tmpRoot, "quest");
      fs.mkdirSync(repoPath, { recursive: true });
      fs.mkdirSync(questDir, { recursive: true });

      const sampleFiles = [
        ["src", "app.mjs"],
        ["generated", "schema.js"],
        ["cache..v2", "entry.json"],
        ["web", "app.js"],
        ["web", "static-out", "bundle.js"],
        ["other", "static-out", "keep.js"],
        ["etc", "keep.txt"],
        ["tmp", "keep.txt"],
        ["dist", "ignored.js"],
      ];
      for (const parts of sampleFiles) {
        const fullPath = path.join(repoPath, ...parts);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, "content\n", "utf8");
      }

      initGitRepo(repoPath, ["feat: custom exclusions"]);

      const issueSnapshot = {
        number: 11,
        title: "Manifest contextExcludeDirs",
        state: "OPEN",
        labels: [],
        body: "Test additive manifest exclusions.",
      };

      // Baseline without contextExcludeDirs
      const baseline = await ensureFreshContextPack(
        questDir,
        repoPath,
        makeValidManifest({ contextFiles: [] }),
        issueSnapshot
      );
      assert.equal(baseline.updated, true);
      const baselineContent = fs.readFileSync(baseline.absPath, "utf8");
      assert.ok(baselineContent.includes("generated/schema.js"));
      assert.ok(baselineContent.includes("cache..v2/entry.json"));
      assert.ok(baselineContent.includes("web/static-out/bundle.js"));
      assert.ok(baselineContent.includes("other/static-out/keep.js"));
      assert.ok(baselineContent.includes("etc/keep.txt"));
      assert.ok(!baselineContent.includes("dist/ignored.js"));

      // Additive exclusions with basename, double-dot dir name, and nested relative path
      const withCustom = await ensureFreshContextPack(
        questDir,
        repoPath,
        makeValidManifest({
          contextFiles: [],
          contextExcludeDirs: ["generated", "cache..v2", "././web/static-out/"],
        }),
        issueSnapshot
      );
      assert.equal(withCustom.updated, true);
      assert.notEqual(withCustom.sha256, baseline.sha256);
      const customContent = fs.readFileSync(withCustom.absPath, "utf8");
      assert.ok(!customContent.includes("generated/schema.js"));
      assert.ok(!customContent.includes("cache..v2/entry.json"));
      assert.ok(!customContent.includes("web/static-out/bundle.js"));
      assert.ok(!customContent.includes("dist/ignored.js"));
      assert.ok(customContent.includes("src/app.mjs"));
      assert.ok(customContent.includes("web/app.js"));
      assert.ok(customContent.includes("other/static-out/keep.js"));
      assert.ok(customContent.includes("etc/keep.txt"));

      // Equivalent relative path formatting variants normalize identically
      for (const variant of ["web//static-out", "web\\static-out/"]) {
        const resVariant = await ensureFreshContextPack(
          questDir,
          repoPath,
          makeValidManifest({
            contextFiles: [],
            contextExcludeDirs: ["generated", "cache..v2", variant],
          }),
          issueSnapshot
        );
        assert.equal(resVariant.updated, false);
        assert.equal(resVariant.sha256, withCustom.sha256);
      }

      // Direct invocation without validateManifest safely ignores invalid raw entries
      const withInvalid = await ensureFreshContextPack(
        questDir,
        repoPath,
        makeValidManifest({
          contextFiles: [],
          contextExcludeDirs: ["/etc", "\\etc", "C:/tmp", "../outside", ".", "./", "///", "", 123],
        }),
        issueSnapshot
      );
      assert.equal(withInvalid.updated, true);
      const invalidContent = fs.readFileSync(withInvalid.absPath, "utf8");
      assert.ok(invalidContent.includes("etc/keep.txt"), "'/etc' must not exclude repo 'etc/'");
      assert.ok(invalidContent.includes("tmp/keep.txt"), "'C:/tmp' must not exclude repo 'tmp/'");
      assert.ok(invalidContent.includes("src/app.mjs"));
      assert.ok(!invalidContent.includes("dist/ignored.js"));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("prompts language-neutrality", () => {
  const PROMPT_CONTRACTS = [
    {
      relPath: "prompts/roles/artificer.md",
      placeholders: [
        "{{REPO_SLUG}}",
        "{{BRANCH_NAME}}",
        "{{ATTEMPT}}",
        "{{SPEC_MD}}",
        "{{DESIGN_MD}}",
        "{{FEEDBACK}}",
        "{{CONTEXT_PACK}}",
      ],
      markers: ["## Post-PR DM Checklist"],
    },
    {
      relPath: "prompts/roles/illusionist.md",
      placeholders: [
        "{{REPO_SLUG}}",
        "{{ISSUE_NUMBER}}",
        "{{ISSUE_TITLE}}",
        "{{SPEC_MD}}",
        "{{CONTEXT_PACK}}",
        "{{DESIGN_FEEDBACK}}",
      ],
      markers: ["\u{1F6D1}", "```text"],
    },
    {
      relPath: "prompts/egm/sage-draft.md",
      placeholders: [
        "{{REPO_SLUG}}",
        "{{ISSUE_NUMBER}}",
        "{{ISSUE_TITLE}}",
        "{{CONTEXT_PACK}}",
      ],
      markers: ["## Post-PR DM Checklist", "\u{1F6D1}"],
    },
    {
      relPath: "prompts/egm/sage-synthesize.md",
      placeholders: ["{{CONTEXT_PACK}}", "{{SPEC_DRAFT}}", "{{GOLDFISH_SUMMARY}}"],
      markers: ["[BLOCKER]", "[MAJOR]", "[NIT]", "## Post-PR DM Checklist", "\u{1F6D1}"],
    },
    {
      relPath: "prompts/egm/goldfish-readiness.md",
      placeholders: ["{{LENS}}", "{{CONTEXT_PACK}}", "{{SPEC_DRAFT}}"],
      markers: ["# Goldfish Review ({{LENS}})", "- [BLOCKER]", "- [MAJOR]", "- [NIT]"],
    },
    {
      relPath: "prompts/egm/goldfish-combined.md",
      placeholders: ["{{LENS}}", "{{CONTEXT_PACK}}", "{{SPEC_DRAFT}}"],
      markers: [
        "# Goldfish Review ({{LENS}})",
        "- [BLOCKER]",
        "- [MAJOR]",
        "- [NIT]",
        "## Post-PR DM Checklist",
      ],
    },
    {
      relPath: "prompts/egm/goldfish-zoom-out.md",
      placeholders: ["{{LENS}}", "{{CONTEXT_PACK}}", "{{SPEC_DRAFT}}"],
      markers: [
        "# Goldfish Review ({{LENS}})",
        "- [BLOCKER]",
        "- [MAJOR]",
        "- [NIT]",
        "## Post-PR DM Checklist",
      ],
    },
  ];

  const FORBIDDEN_PATTERNS = [
    /mix test/i,
    /mix compile/i,
    /\becto\b/i,
    /make iex/i,
    /sql\.sandbox/i,
    /docs\/notes\/\*/i,
    /\{:ok,/i,
    /\{:error,/i,
    /\barit(?:y|ies)\b/i,
    /\batoms\b/i,
  ];

  it("prompt templates avoid Elixir/ticket-rush terminology and preserve placeholders and mechanical markers", () => {
    for (const contract of PROMPT_CONTRACTS) {
      const content = fs.readFileSync(path.join(ROOT, contract.relPath), "utf8");

      for (const pattern of FORBIDDEN_PATTERNS) {
        assert.equal(
          pattern.test(content),
          false,
          `Unexpected match ${pattern} in ${contract.relPath}`
        );
      }

      for (const placeholder of contract.placeholders) {
        assert.ok(
          content.includes(placeholder),
          `Expected placeholder ${placeholder} in ${contract.relPath}`
        );
      }

      for (const marker of contract.markers) {
        assert.ok(
          content.includes(marker),
          `Expected mechanical marker ${JSON.stringify(marker)} in ${contract.relPath}`
        );
      }
    }
  });
});

describe("config/manifest worktree precedence and rootDir containment", () => {
  it("merges worktree settings with precedence CLI > local repo > local global > manifest > defaults", () => {
    const tmpRoot = makeTempDir("guild-wt-cfg-");
    try {
      const guildRoot = path.join(tmpRoot, "the-guild");
      const reposDir = path.join(guildRoot, "repos");
      const targetRepo = path.join(tmpRoot, "target-repo");
      const globalWtDir = path.join(tmpRoot, "global-wt");
      const repoWtDir = path.join(tmpRoot, "repo-wt");
      fs.mkdirSync(reposDir, { recursive: true });
      fs.mkdirSync(targetRepo, { recursive: true });

      fs.writeFileSync(
        path.join(reposDir, "demo.json"),
        JSON.stringify(
          makeValidManifest({
            name: "demo",
            worktree: {
              enabled: true,
              cleanupOn: "terminal",
              maxSlots: 8,
            },
          }),
          null,
          2
        ),
        "utf8"
      );

      // 1) Local global overrides manifest; local repo overrides local global
      fs.writeFileSync(
        path.join(guildRoot, "guild.local.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            worktree: {
              enabled: false,
              rootDir: globalWtDir,
              cleanupOn: "manual",
              maxSlots: 10,
            },
            repos: {
              demo: {
                repoPath: targetRepo,
                worktree: {
                  enabled: true,
                  rootDir: repoWtDir,
                  maxSlots: 4,
                },
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );

      const res1 = resolveConfig({ guildRoot, repoArg: "demo" });
      assert.equal(res1.effective.worktree.enabled, true);
      assert.equal(res1.effective.worktree.rootDir, path.resolve(repoWtDir));
      assert.equal(res1.effective.worktree.cleanupOn, "manual");
      assert.equal(res1.effective.worktree.maxSlots, 4);

      // 2) CLI override beats local repo
      const resCliOff = resolveConfig({
        guildRoot,
        repoArg: "demo",
        cliOverrides: { worktree: false },
      });
      assert.equal(resCliOff.effective.worktree.enabled, false);

      // 3) Rejects worktree.rootDir inside repoPath with INVALID_WORKTREE_ROOT
      fs.writeFileSync(
        path.join(guildRoot, "guild.local.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            repos: {
              demo: {
                repoPath: targetRepo,
                worktree: {
                  enabled: true,
                  rootDir: path.join(targetRepo, "nested-wt"),
                },
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );
      assert.throws(
        () => resolveConfig({ guildRoot, repoArg: "demo" }),
        (err) => err.code === "INVALID_WORKTREE_ROOT"
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("merges goldfishConcurrency with precedence CLI > guild.local.json (non-null) > manifest > default (1) and rejects invalid CLI values", () => {
    const tmpRoot = makeTempDir("guild-gf-cfg-");
    try {
      const guildRoot = path.join(tmpRoot, "the-guild");
      const reposDir = path.join(guildRoot, "repos");
      const targetRepo = path.join(tmpRoot, "target-repo");
      fs.mkdirSync(reposDir, { recursive: true });
      fs.mkdirSync(targetRepo, { recursive: true });

      const writeManifest = (extra = {}) => {
        fs.writeFileSync(
          path.join(reposDir, "demo.json"),
          JSON.stringify(makeValidManifest({ name: "demo", ...extra }), null, 2),
          "utf8"
        );
      };
      const writeLocal = (extra = {}) => {
        fs.writeFileSync(
          path.join(guildRoot, "guild.local.json"),
          JSON.stringify(
            {
              schemaVersion: 1,
              repos: { demo: { repoPath: targetRepo } },
              ...extra,
            },
            null,
            2
          ),
          "utf8"
        );
      };

      // 1) Default = 1 when omitted everywhere
      writeManifest();
      writeLocal();
      assert.equal(resolveConfig({ guildRoot, repoArg: "demo" }).effective.goldfishConcurrency, 1);

      // 2) Manifest value applies; null in guild.local.json does NOT shadow manifest
      writeManifest({ goldfishConcurrency: 3 });
      writeLocal({ goldfishConcurrency: null });
      assert.equal(
        resolveConfig({
          guildRoot,
          repoArg: "demo",
          cliOverrides: { goldfishConcurrency: undefined },
        }).effective.goldfishConcurrency,
        3
      );

      // 3) Non-null guild.local.json overrides manifest; undefined CLI does NOT shadow local
      writeLocal({ goldfishConcurrency: 2 });
      assert.equal(
        resolveConfig({
          guildRoot,
          repoArg: "demo",
          cliOverrides: { goldfishConcurrency: undefined },
        }).effective.goldfishConcurrency,
        2
      );

      // 4) CLI override beats guild.local.json and manifest
      assert.equal(
        resolveConfig({
          guildRoot,
          repoArg: "demo",
          cliOverrides: { goldfishConcurrency: 4 },
        }).effective.goldfishConcurrency,
        4
      );
      assert.equal(
        resolveConfig({
          guildRoot,
          repoArg: "demo",
          cliOverrides: { goldfishConcurrency: "1" },
        }).effective.goldfishConcurrency,
        1
      );

      // 5) Invalid CLI overrides throw clear errors
      for (const badVal of [0, 5, 9, 1.5, "abc", "", true]) {
        assert.throws(
          () =>
            resolveConfig({
              guildRoot,
              repoArg: "demo",
              cliOverrides: { goldfishConcurrency: badVal },
            }),
          /Invalid --goldfish-concurrency override/
        );
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("isolates cross-adapter models in resolveConfig and resolveRoleModelEffort while preserving effort and explicit CLI --model", () => {
    const tmpRoot = makeTempDir("guild-xadapter-cfg-");
    try {
      const guildRoot = path.join(tmpRoot, "the-guild");
      const reposDir = path.join(guildRoot, "repos");
      const targetRepo = path.join(tmpRoot, "target-repo");
      fs.mkdirSync(reposDir, { recursive: true });
      fs.mkdirSync(targetRepo, { recursive: true });

      fs.writeFileSync(
        path.join(reposDir, "demo.json"),
        JSON.stringify(makeValidManifest({ name: "demo" }), null, 2),
        "utf8"
      );
      fs.writeFileSync(
        path.join(guildRoot, "guild.local.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            defaultAdapter: "agy",
            model: "agy-default-model",
            effort: "medium",
            roleOverrides: {
              sage: { model: "agy-sage-model", effort: "high" },
              artificerWorker: { model: "agy-worker-model", effort: "low" },
              bard: { model: "agy-bard-model", effort: "medium" },
            },
            repos: { demo: { repoPath: targetRepo } },
          },
          null,
          2
        ),
        "utf8"
      );

      // 1. Default adapter inherits localConfig.model and localConfig.effort
      const sameAdapter = resolveConfig({ guildRoot, repoArg: "demo" });
      assert.equal(sameAdapter.effective.adapter, "agy");
      assert.equal(sameAdapter.effective.model, "agy-default-model");
      assert.equal(sameAdapter.effective.effort, "medium");

      // 2. Foreign CLI --adapter bypasses localConfig.model unless CLI --model is given, but keeps effort
      const foreignAdapter = resolveConfig({
        guildRoot,
        repoArg: "demo",
        cliOverrides: { adapter: "claude" },
      });
      assert.equal(foreignAdapter.effective.adapter, "claude");
      assert.equal(foreignAdapter.effective.model, null);
      assert.equal(foreignAdapter.effective.effort, "medium");

      const foreignWithExplicitModel = resolveConfig({
        guildRoot,
        repoArg: "demo",
        cliOverrides: { adapter: "claude", model: "claude-sonnet-4-5" },
      });
      assert.equal(foreignWithExplicitModel.effective.model, "claude-sonnet-4-5");

      // 3. resolveRoleModelEffort bypasses localConfig.model & roleOverrides.<role>.model for foreign activeAdapter
      const localCfg = sameAdapter.localConfig;
      assert.deepEqual(
        resolveRoleModelEffort({
          role: "sage",
          state: { adapter: "claude", model: null, cliModel: null, effort: "medium", cliEffort: null },
          localConfig: localCfg,
          activeAdapter: "claude",
        }),
        { model: undefined, effort: "high" }
      );

      // 4. resolveRoleModelEffort bypasses foreign state.cliModel/state.model/workerModel (e.g., bard --adapter gemini)
      const foreignState = {
        adapter: "claude",
        model: "claude-opus-4-1",
        cliModel: "claude-opus-4-1",
        effort: "medium",
        cliEffort: null,
        artificerParallel: { workerModel: "claude-haiku-4-5", workerEffort: "low" },
      };
      assert.deepEqual(
        resolveRoleModelEffort({
          role: "bard",
          state: foreignState,
          localConfig: localCfg,
          activeAdapter: "gemini",
        }),
        { model: undefined, effort: "medium" }
      );
      assert.deepEqual(
        resolveRoleModelEffort({
          role: "artificer",
          profile: "leaf",
          state: foreignState,
          localConfig: localCfg,
          activeAdapter: "codex",
        }),
        { model: undefined, effort: "low" }
      );

      // 5. Explicit cliModel / workerModel is honored even for foreign activeAdapter
      assert.deepEqual(
        resolveRoleModelEffort({
          role: "bard",
          state: foreignState,
          localConfig: localCfg,
          cliModel: "gemini-2.5-pro",
          activeAdapter: "gemini",
        }),
        { model: "gemini-2.5-pro", effort: "medium" }
      );
      assert.deepEqual(
        resolveRoleModelEffort({
          role: "artificer",
          profile: "leaf",
          state: foreignState,
          localConfig: localCfg,
          workerModel: "gpt-5.3-codex-mini",
          activeAdapter: "codex",
        }),
        { model: "gpt-5.3-codex-mini", effort: "low" }
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("merges artificerSandbox precedence (CLI > localRepo > localGlobal > manifest > defaults), defers SANDBOX_IMAGE_REQUIRED by default, and parses CLI flags", () => {
    const tmpRoot = makeTempDir("guild-sbx-cfg-");
    try {
      const guildRoot = path.join(tmpRoot, "the-guild");
      const reposDir = path.join(guildRoot, "repos");
      const targetRepo = path.join(tmpRoot, "target-repo");
      fs.mkdirSync(reposDir, { recursive: true });
      fs.mkdirSync(targetRepo, { recursive: true });

      fs.writeFileSync(
        path.join(reposDir, "demo.json"),
        JSON.stringify(
          makeValidManifest({
            name: "demo",
            artificerSandbox: {
              enabled: true,
              image: "manifest/img:1",
              env: { FROM_MANIFEST: "1", SHARED: "manifest" },
            },
          }),
          null,
          2
        ),
        "utf8"
      );

      fs.writeFileSync(
        path.join(guildRoot, "guild.local.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            artificerSandbox: {
              enabled: false,
              image: null,
              env: { FROM_GLOBAL: "2", SHARED: "global" },
              passthroughEnv: ["GLOBAL_KEY"],
              mounts: [{ source: "global-auth", target: "/global-auth" }],
            },
            repos: {
              demo: {
                repoPath: targetRepo,
                artificerSandbox: {
                  enabled: true,
                  image: "repo/img:2",
                  env: { SHARED: "repo" },
                  passthroughEnv: ["REPO_KEY", "GLOBAL_KEY"],
                  mounts: [{ source: "repo-auth", target: "/repo-auth", readonly: false }],
                },
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );

      const res1 = resolveConfig({ guildRoot, repoArg: "demo" });
      assert.equal(res1.effective.artificerSandbox.enabled, true);
      assert.equal(res1.effective.artificerSandbox.image, "repo/img:2");
      assert.deepEqual(res1.effective.artificerSandbox.env, {
        FROM_MANIFEST: "1",
        FROM_GLOBAL: "2",
        SHARED: "repo",
      });
      assert.deepEqual(res1.effective.artificerSandbox.passthroughEnv, ["GLOBAL_KEY", "REPO_KEY"]);
      assert.deepEqual(res1.effective.artificerSandbox.mounts, [
        {
          source: path.resolve(guildRoot, "repo-auth"),
          target: "/repo-auth",
          readonly: false,
        },
      ]);

      // CLI overrides beat localRepo
      const resCli = resolveConfig({
        guildRoot,
        repoArg: "demo",
        cliOverrides: { sandbox: false, sandboxImage: "cli/img:3" },
      });
      assert.equal(resCli.effective.artificerSandbox.enabled, false);
      assert.equal(resCli.effective.artificerSandbox.image, "cli/img:3");

      // Enabled without image does NOT throw in resolveConfig by default, but fails assertSandboxImageConfigured & requireSandboxImage: true
      fs.writeFileSync(
        path.join(reposDir, "demo.json"),
        JSON.stringify(
          makeValidManifest({
            name: "demo",
            artificerSandbox: { enabled: true, image: null },
          }),
          null,
          2
        ),
        "utf8"
      );
      fs.writeFileSync(
        path.join(guildRoot, "guild.local.json"),
        JSON.stringify(
          { schemaVersion: 1, repos: { demo: { repoPath: targetRepo } } },
          null,
          2
        ),
        "utf8"
      );

      const noImgDefault = resolveConfig({ guildRoot, repoArg: "demo" });
      assert.equal(noImgDefault.effective.artificerSandbox.enabled, true);
      assert.equal(noImgDefault.effective.artificerSandbox.image, null);
      assert.throws(
        () => assertSandboxImageConfigured(noImgDefault.effective.artificerSandbox),
        (err) => err?.code === "SANDBOX_IMAGE_REQUIRED"
      );
      assert.throws(
        () => resolveConfig({ guildRoot, repoArg: "demo", requireSandboxImage: true }),
        (err) => err?.code === "SANDBOX_IMAGE_REQUIRED"
      );

      // Post-merge mount/path collision throws SCHEMA_VIOLATION
      fs.writeFileSync(
        path.join(guildRoot, "guild.local.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            artificerSandbox: {
              mounts: [{ source: "auth", target: "/workspace/nested" }],
            },
            repos: { demo: { repoPath: targetRepo } },
          },
          null,
          2
        ),
        "utf8"
      );
      assert.throws(
        () => resolveConfig({ guildRoot, repoArg: "demo" }),
        (err) => err?.code === "SCHEMA_VIOLATION"
      );

      // CLI arg parsing for --sandbox, --no-sandbox, --sandbox-image
      const parsedOn = parseGuildCliArgs(["quest", "approve", "q1", "--sandbox", "--sandbox-image", "my/img:1"]);
      assert.equal(parsedOn.values.sandbox, true);
      assert.equal(parsedOn.values["sandbox-image"], "my/img:1");
      const parsedOff = parseGuildCliArgs(["doctor", "--no-sandbox"]);
      assert.equal(parsedOff.values["no-sandbox"], true);

      let errMsg = "";
      const badCombo = parseSandboxCliFlags(
        { sandbox: true, "no-sandbox": true },
        { write: (s) => { errMsg += s; } }
      );
      assert.equal(badCombo.ok, false);
      assert.match(errMsg, /Cannot pass both/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
