import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_LENSES,
  DEFAULT_LENSES,
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RETRY_LIMITS,
  DEFAULT_TEST_FILE_PATTERNS,
  DEFAULT_TIMEOUTS_SEC,
  findUnresolvedCheckpoints,
  validateLocalConfig,
  validateManifest,
  validateMarkdownArtifact,
  validateReviewReport,
} from "../src/core/validators.mjs";
import {
  canonicalizePath,
  resolveBranchName,
  resolveConfig,
  slugifyTitle,
} from "../src/config/manifest.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const reviewReportSchema = JSON.parse(
  fs.readFileSync(path.join(ROOT, "schemas", "review-report.schema.json"), "utf8")
);
const reviewReportFixtures = JSON.parse(
  fs.readFileSync(path.join(ROOT, "test", "fixtures", "review-report.fixtures.json"), "utf8")
);

function minimalManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    name: "sample-repo",
    baseBranch: "main",
    branchTemplate: "feature/issue-{issue_number}-{slug}",
    commitStyle: "conventional",
    gauntlet: {
      commands: [{ name: "test", cmd: ["node", "--test"] }],
    },
    ...overrides,
  };
}

test("exported default constants match specification", () => {
  assert.deepEqual(DEFAULT_PROTECTED_PATHS, [
    ".github/workflows/**",
    "docker-compose*.yml",
    "**/Dockerfile*",
    "Makefile",
    "scripts/**",
  ]);
  assert.deepEqual(DEFAULT_TEST_FILE_PATTERNS, ["test/**", "*_test.*", "*.test.*"]);
  assert.deepEqual(DEFAULT_LENSES, ["zoom-out", "design", "readiness"]);
  assert.deepEqual(ALLOWED_LENSES, ["zoom-out", "design", "readiness", "combined"]);
  assert.deepEqual(DEFAULT_RETRY_LIMITS, {
    spec: 5,
    gauntlet: 3,
    paladin: 2,
    maxArtificerAttempts: 5,
  });
  assert.deepEqual(DEFAULT_TIMEOUTS_SEC, {
    sage: 300,
    goldfish: 240,
    artificer: 600,
    paladin: 240,
    gauntlet: 300,
    bard: 240,
  });
});

test("validateManifest injects built-in defaults and normalizes commands", () => {
  const res = validateManifest(minimalManifest());
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.contextFiles, []);
  assert.deepEqual(res.value.protectedPaths, DEFAULT_PROTECTED_PATHS);
  assert.deepEqual(res.value.defaultLenses, DEFAULT_LENSES);
  assert.equal(res.value.paladinEnabled, false);
  assert.deepEqual(res.value.testFilePatterns, DEFAULT_TEST_FILE_PATTERNS);
  assert.deepEqual(res.value.retryLimits, DEFAULT_RETRY_LIMITS);
  assert.deepEqual(res.value.timeoutsSec, DEFAULT_TIMEOUTS_SEC);
  assert.deepEqual(res.value.gauntlet, {
    commands: [
      {
        name: "test",
        cmd: ["node", "--test"],
        required: true,
        continueOnFail: false,
      },
    ],
  });
});

test("validateManifest accepts optional fields, partial maps, and preflightCmd", () => {
  const res = validateManifest(
    minimalManifest({
      defaultLenses: ["combined"],
      paladinEnabled: true,
      contextFiles: ["AGENTS.md"],
      retryLimits: { gauntlet: 4 },
      timeoutsSec: { artificer: 900 },
      gauntlet: {
        preflightCmd: ["docker", "info"],
        commands: [
          {
            name: "lint",
            cmd: ["npm", "run", "lint"],
            required: false,
            continueOnFail: true,
          },
        ],
      },
    })
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.defaultLenses, ["combined"]);
  assert.equal(res.value.paladinEnabled, true);
  assert.deepEqual(res.value.retryLimits, {
    spec: 5,
    gauntlet: 4,
    paladin: 2,
    maxArtificerAttempts: 5,
  });
  assert.deepEqual(res.value.timeoutsSec, {
    sage: 300,
    goldfish: 240,
    artificer: 900,
    paladin: 240,
    gauntlet: 300,
    bard: 240,
  });
  assert.deepEqual(res.value.gauntlet.preflightCmd, ["docker", "info"]);
  assert.equal(res.value.gauntlet.commands[0].required, false);
  assert.equal(res.value.gauntlet.commands[0].continueOnFail, true);
});

test("validateManifest rejects invalid fields with SCHEMA_VIOLATION", () => {
  const nonObj = validateManifest(null);
  assert.equal(nonObj.ok, false);
  assert.equal(nonObj.code, "SCHEMA_VIOLATION");

  const bad = validateManifest({
    schemaVersion: 2,
    name: " ",
    baseBranch: "",
    branchTemplate: "",
    commitStyle: "squash",
    defaultLenses: ["unknown"],
    paladinEnabled: "yes",
    retryLimits: { gauntlet: -1 },
    timeoutsSec: { sage: 0 },
    gauntlet: {
      preflightCmd: [],
      commands: [{ name: "", cmd: [] }],
    },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "SCHEMA_VIOLATION");
  const paths = new Set(bad.errors.map((e) => e.path));
  assert.ok(paths.has("$.schemaVersion"));
  assert.ok(paths.has("$.name"));
  assert.ok(paths.has("$.baseBranch"));
  assert.ok(paths.has("$.branchTemplate"));
  assert.ok(paths.has("$.commitStyle"));
  assert.ok(paths.has("$.defaultLenses[0]"));
  assert.ok(paths.has("$.paladinEnabled"));
  assert.ok(paths.has("$.retryLimits.gauntlet"));
  assert.ok(paths.has("$.timeoutsSec.sage"));
  assert.ok(paths.has("$.gauntlet.preflightCmd"));
  assert.ok(paths.has("$.gauntlet.commands[0].name"));
  assert.ok(paths.has("$.gauntlet.commands[0].cmd"));
});

test("validateLocalConfig handles absent-file defaults vs fromFile schemaVersion check", () => {
  const absent = validateLocalConfig({}, { fromFile: false });
  assert.equal(absent.ok, true);
  assert.deepEqual(absent.value, {
    schemaVersion: 1,
    defaultAdapter: "agy",
    model: null,
    effort: null,
    secretEnvVars: [],
    adapters: {},
    repos: {},
  });

  const missingVersionFromFile = validateLocalConfig({}, { fromFile: true });
  assert.equal(missingVersionFromFile.ok, false);
  assert.equal(missingVersionFromFile.code, "SCHEMA_VIOLATION");
  assert.ok(missingVersionFromFile.errors.some((e) => e.path === "$.schemaVersion"));

  const valid = validateLocalConfig({
    schemaVersion: 1,
    defaultAdapter: "mock",
    model: "gemini-2.5-pro",
    effort: "high",
    secretEnvVars: ["CUSTOM_TOKEN"],
    adapters: { agy: { binaryPath: null } },
    repos: {
      "ticket-rush": {
        repoPath: "D:/Codes/ticket-rush",
        gitGlobalArgs: [],
      },
    },
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.value.repos["ticket-rush"], {
    repoPath: "D:/Codes/ticket-rush",
    gitGlobalArgs: [],
  });

  const badRepos = validateLocalConfig({
    schemaVersion: 1,
    secretEnvVars: [123],
    repos: {
      bad: { repoPath: "", gitGlobalArgs: ["ok", 42] },
    },
  });
  assert.equal(badRepos.ok, false);
  assert.equal(badRepos.code, "SCHEMA_VIOLATION");
  assert.ok(badRepos.errors.some((e) => e.path === "$.secretEnvVars[0]"));
  assert.ok(badRepos.errors.some((e) => e.path === "$.repos.bad.repoPath"));
  assert.ok(badRepos.errors.some((e) => e.path === "$.repos.bad.gitGlobalArgs[1]"));
});

test("validateReviewReport maintains exact parity with schemas/review-report.schema.json and fixtures", () => {
  for (const fx of reviewReportFixtures.valid) {
    const res = validateReviewReport(fx.payload);
    assert.equal(res.ok, true, `Expected valid fixture '${fx.name}' to pass`);
  }

  for (const fx of reviewReportFixtures.invalid) {
    const res = validateReviewReport(fx.payload);
    assert.equal(res.ok, false, `Expected invalid fixture '${fx.name}' to fail`);
    assert.equal(res.code, "SCHEMA_VIOLATION");
    assert.ok(res.errors.length > 0);
  }

  // Verify schema enum parity dynamically against schemas/review-report.schema.json
  for (const verdict of reviewReportSchema.properties.verdict.enum) {
    const res = validateReviewReport({ verdict, summary: "Valid summary", findings: [] });
    assert.equal(res.ok, true, `Expected verdict '${verdict}' from schema to pass`);
  }
  for (const severity of reviewReportSchema.properties.findings.items.properties.severity.enum) {
    const res = validateReviewReport({
      verdict: "REQUEST_CHANGES",
      summary: "Needs fix",
      findings: [{ severity, file: "src/a.mjs", line: 1, issue: "bug", fix: "patch" }],
    });
    assert.equal(res.ok, true, `Expected severity '${severity}' from schema to pass`);
  }

  // Additional finding property and non-integer line rejection
  const extraFindingProp = validateReviewReport({
    verdict: "REQUEST_CHANGES",
    summary: "Needs fix",
    findings: [
      { severity: "major", file: "src/a.mjs", line: 1.5, issue: "bug", fix: "patch", extra: true },
    ],
  });
  assert.equal(extraFindingProp.ok, false);
  assert.equal(extraFindingProp.code, "SCHEMA_VIOLATION");
  assert.ok(extraFindingProp.errors.some((e) => e.path === "$.findings[0].line"));
  assert.ok(extraFindingProp.errors.some((e) => e.path === "$.findings[0].extra"));
});

test("validateMarkdownArtifact normalizes LF, strips single outer markdown/md fence, and enforces length + H1", () => {
  const fenced = [
    "```markdown",
    "# Implementation Spec",
    "",
    "```js",
    "const answer = 42;",
    "```",
    "",
    "Detailed explanation with plenty of non-whitespace characters.",
    "```",
  ].join("\r\n");

  const res = validateMarkdownArtifact(fenced);
  assert.equal(res.ok, true);
  assert.equal(res.markdown.includes("\r"), false);
  assert.ok(res.markdown.startsWith("# Implementation Spec"));
  assert.ok(res.markdown.includes("const answer = 42;"));

  const mdFence = "```md\n# Title Here\nThis body has sufficient characters to pass validation easily.\n```";
  const resMd = validateMarkdownArtifact(mdFence);
  assert.equal(resMd.ok, true);
  assert.equal(resMd.markdown, "# Title Here\nThis body has sufficient characters to pass validation easily.");

  // Does not strip if outer fence closes early
  const twoBlocks = [
    "```markdown",
    "# First Section With Plenty Of Text To Pass Forty Chars",
    "```",
    "Outside prose between blocks.",
    "```markdown",
    "# Second",
    "```",
  ].join("\n");
  const resTwo = validateMarkdownArtifact(twoBlocks);
  assert.equal(resTwo.ok, true);
  assert.ok(resTwo.markdown.startsWith("```markdown"));

  const tooShort = validateMarkdownArtifact("# Hi\nshort");
  assert.equal(tooShort.ok, false);
  assert.equal(tooShort.errors.length, 1);

  const noHeading = validateMarkdownArtifact("This text has more than forty non-whitespace characters without a heading.");
  assert.equal(noHeading.ok, false);
  assert.equal(noHeading.errors.length, 1);
});

test("findUnresolvedCheckpoints ignores fenced code blocks and Post-PR / DM Checklist sections", () => {
  const spec = [
    "# Spec Title",
    "",
    "## Architecture",
    "  - 🛑 Confirm write-through TTL behavior  ",
    "",
    "```markdown",
    "- 🛑 Example checkpoint inside backtick fence",
    "```",
    "",
    "~~~",
    "- 🛑 Example checkpoint inside tilde fence",
    "## Not a real heading inside fence",
    "~~~",
    "",
    "## Post-PR DM Checklist",
    "- 🛑 Run interactive smoke check in iex",
    "### Follow-up notes",
    "- 🛑 Still excluded under H3 inside Post-PR section",
    "",
    "## Implementation Plan",
    "- 🛑 Confirm migration index name",
    "",
    "## DM Checklist",
    "- 🛑 Merge after manual QA",
    "",
    "# Final Section",
    "- 🛑 Check final rollout flag",
  ].join("\r\n");

  assert.deepEqual(findUnresolvedCheckpoints(spec), [
    "- 🛑 Confirm write-through TTL behavior",
    "- 🛑 Confirm migration index name",
    "- 🛑 Check final rollout flag",
  ]);
});

test("canonicalizePath, slugifyTitle, and resolveBranchName normalize accurately", () => {
  const mixed = path.join(os.tmpdir(), "Guild-Test", "SubDir") + path.sep;
  const canonical = canonicalizePath(mixed);
  assert.equal(canonical.includes("\\"), false);
  assert.equal(canonical.endsWith("/"), false);
  if (process.platform === "win32") {
    assert.equal(canonical, canonical.toLowerCase());
  }

  assert.equal(slugifyTitle("Fix café & naïve auth!"), "fix-cafe-naive-auth");
  assert.equal(slugifyTitle("!!!"), "task");
  assert.equal(slugifyTitle("word ".repeat(20), 40).length <= 40, true);
  assert.equal(slugifyTitle("hello-world", 6), "hello");

  assert.equal(
    resolveBranchName("feature/issue-{issue_number}-{slug}", { number: 42, title: "Add Hold/4 TTL!" }),
    "feature/issue-42-add-hold-4-ttl"
  );
  assert.equal(
    resolveBranchName(
      "feature/issue-{issue_number}-{slug}",
      { number: 42, title: "Add Hold/4 TTL!" },
      "feature/custom-branch"
    ),
    "feature/custom-branch"
  );
});

test("resolveConfig resolves repo via reverse path lookup and enforces strict override precedence", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "guild-config-test-"));
  try {
    const reposDir = path.join(tmpDir, "repos");
    const checkoutDir = path.join(tmpDir, "Checkouts", "Ticket-Rush");
    fs.mkdirSync(reposDir, { recursive: true });
    fs.mkdirSync(checkoutDir, { recursive: true });

    fs.writeFileSync(
      path.join(reposDir, "ticket-rush.json"),
      JSON.stringify(
        minimalManifest({
          name: "ticket-rush",
          defaultLenses: ["zoom-out", "design"],
          paladinEnabled: false,
        })
      ),
      "utf8"
    );

    const localRepoPath =
      process.platform === "win32" ? checkoutDir.toLowerCase() : checkoutDir;
    fs.writeFileSync(
      path.join(tmpDir, "guild.local.json"),
      JSON.stringify({
        schemaVersion: 1,
        defaultAdapter: "mock",
        model: "local-model",
        effort: null,
        secretEnvVars: ["MY_SECRET"],
        repos: {
          "ticket-rush": {
            repoPath: localRepoPath,
            gitGlobalArgs: ["-c", "http.sslBackend=schannel"],
          },
        },
      }),
      "utf8"
    );

    // Reverse lookup by path (differing case on win32)
    const resolvedByPath = resolveConfig({
      guildRoot: tmpDir,
      repoArg: checkoutDir,
      cliOverrides: {
        adapter: undefined,
        model: "cli-model",
        withPaladin: true,
        lenses: "combined",
      },
    });

    assert.equal(resolvedByPath.repoSlug, "ticket-rush");
    assert.equal(resolvedByPath.effective.adapter, "mock");
    assert.equal(resolvedByPath.effective.model, "cli-model");
    assert.equal(resolvedByPath.effective.effort, null);
    assert.equal(resolvedByPath.effective.paladinEnabled, true);
    assert.deepEqual(resolvedByPath.effective.lenses, ["combined"]);
    assert.deepEqual(resolvedByPath.effective.gitGlobalArgs, ["-c", "http.sslBackend=schannel"]);
    assert.deepEqual(resolvedByPath.effective.secretEnvVars, ["MY_SECRET"]);

    // Missing guild.local.json falls back cleanly to defaults and manifest values
    fs.rmSync(path.join(tmpDir, "guild.local.json"));
    const resolvedNoLocal = resolveConfig({
      guildRoot: tmpDir,
      configArg: path.join(reposDir, "ticket-rush.json"),
    });
    assert.equal(resolvedNoLocal.repoSlug, "ticket-rush");
    assert.equal(resolvedNoLocal.repoPath, null);
    assert.equal(resolvedNoLocal.effective.adapter, "agy");
    assert.equal(resolvedNoLocal.effective.model, null);
    assert.equal(resolvedNoLocal.effective.paladinEnabled, false);
    assert.deepEqual(resolvedNoLocal.effective.lenses, ["zoom-out", "design"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
