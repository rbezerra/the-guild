import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  canonicalizePath,
  resolveBranchName,
  resolveConfig,
  slugifyTitle,
} from "../src/config/manifest.mjs";
import {
  MAX_CONTEXT_PACK_BYTES,
  MAX_INLINE_CONTEXT_FILE_BYTES,
  MAX_TREE_ENTRIES,
  ensureFreshContextPack,
  extractMarkdownToc,
} from "../src/core/context-pack.mjs";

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
});
