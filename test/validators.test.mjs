import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_COMPOSE_ENV_PLACEHOLDERS,
  ALLOWED_COMPOSE_PROJECT_PLACEHOLDERS,
  ALLOWED_GIT_WORKTREE_MOUNT_MODES,
  ALLOWED_HANDOFF_HOOK_MODES,
  ALLOWED_HANDOFF_TEMPLATE_VARS,
  ALLOWED_LENSES,
  ALLOWED_ROLE_OVERRIDE_KEYS,
  ALLOWED_WORKTREE_CLEANUP_MODES,
  DEFAULT_ARTIFICER_PARALLEL,
  DEFAULT_ARTIFICER_SANDBOX,
  DEFAULT_GOLDFISH_CONCURRENCY,
  DEFAULT_LENSES,
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RETRY_LIMITS,
  DEFAULT_TEST_FILE_PATTERNS,
  DEFAULT_TIMEOUTS_SEC,
  DEFAULT_WORKTREE_CONFIG,
  HANDOFF_PLACEHOLDER_RE,
  MAX_GOLDFISH_CONCURRENCY,
  RESERVED_COMPOSE_ENV_KEYS,
  RESERVED_SANDBOX_ENV_KEYS,
  SUPPORTED_ADAPTERS,
  compileGlobMatcher,
  estimateSpecTargetFiles,
  extractFirstH1Heading,
  extractSpecSections,
  findUnresolvedCheckpoints,
  getEffectiveProtectedPaths,
  hasPosixPathOverlap,
  isForbiddenSecretFile,
  isOwnedPatternTargetingProtected,
  isValidContainerPosixPath,
  isValidGoldfishConcurrency,
  matchesAnyOwnedPattern,
  normalizeHandoffTargetPath,
  normalizeOwnedPattern,
  patternsMayOverlap,
  sanitizeMarkdownArtifact,
  validateLocalConfig,
  validateManifest,
  validateMarkdownArtifact,
  validateReviewReport,
  validateWavePlan,
} from "../src/core/validators.mjs";
import {
  canonicalizePath,
  resolveBranchName,
  resolveConfig,
  resolveRoleModelEffort,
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
    illusionist: 3,
    gauntlet: 3,
    paladin: 2,
    prRework: 2,
    maxArtificerAttempts: 5,
  });
  assert.deepEqual(DEFAULT_TIMEOUTS_SEC, {
    sage: 300,
    goldfish: 240,
    illusionist: 300,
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
  assert.equal(res.value.illusionistEnabled, false);
  assert.equal(res.value.issueComments, true);
  assert.deepEqual(res.value.testFilePatterns, DEFAULT_TEST_FILE_PATTERNS);
  assert.deepEqual(res.value.handoffHooks, []);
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
      illusionistEnabled: true,
      issueComments: false,
      contextFiles: ["AGENTS.md"],
      retryLimits: { gauntlet: 4, illusionist: 2 },
      timeoutsSec: { artificer: 900, illusionist: 180 },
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
  assert.equal(res.value.illusionistEnabled, true);
  assert.equal(res.value.issueComments, false);
  assert.deepEqual(res.value.retryLimits, {
    spec: 5,
    illusionist: 2,
    gauntlet: 4,
    paladin: 2,
    prRework: 2,
    maxArtificerAttempts: 5,
  });
  assert.deepEqual(res.value.timeoutsSec, {
    sage: 300,
    goldfish: 240,
    illusionist: 180,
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
    illusionistEnabled: "yes",
    issueComments: "no",
    retryLimits: { gauntlet: -1, illusionist: -2 },
    timeoutsSec: { sage: 0, illusionist: 0 },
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
  assert.ok(paths.has("$.illusionistEnabled"));
  assert.ok(paths.has("$.issueComments"));
  assert.ok(paths.has("$.retryLimits.gauntlet"));
  assert.ok(paths.has("$.retryLimits.illusionist"));
  assert.ok(paths.has("$.timeoutsSec.sage"));
  assert.ok(paths.has("$.timeoutsSec.illusionist"));
  assert.ok(paths.has("$.gauntlet.preflightCmd"));
  assert.ok(paths.has("$.gauntlet.commands[0].name"));
  assert.ok(paths.has("$.gauntlet.commands[0].cmd"));
});

test("validateManifest validates optional contextExcludeDirs with distinct error messages", () => {
  const defaultRes = validateManifest(minimalManifest());
  assert.equal(defaultRes.ok, true);
  assert.deepEqual(defaultRes.value.contextExcludeDirs, []);

  const validDirs = ["generated", "web/dist", "cache..v2", "./web/static-out/"];
  const validRes = validateManifest(minimalManifest({ contextExcludeDirs: validDirs }));
  assert.equal(validRes.ok, true);
  assert.deepEqual(validRes.value.contextExcludeDirs, validDirs);

  const nonArray = validateManifest(minimalManifest({ contextExcludeDirs: "dist" }));
  assert.equal(nonArray.ok, false);
  assert.equal(nonArray.code, "SCHEMA_VIOLATION");
  assert.deepEqual(nonArray.errors, [
    { path: "$.contextExcludeDirs", message: "must be an array of strings" },
  ]);

  const badEntries = validateManifest(
    minimalManifest({
      contextExcludeDirs: [
        "",
        "   ",
        123,
        "/etc",
        "\\etc",
        "///",
        "C:/foo",
        "D:bar",
        "..",
        "../outside",
        "a/../b",
        ".",
        "./",
        "./.",
      ],
    })
  );
  assert.equal(badEntries.ok, false);
  assert.equal(badEntries.code, "SCHEMA_VIOLATION");
  assert.equal(badEntries.errors.length, 14);

  const byPath = new Map(badEntries.errors.map((e) => [e.path, e.message]));

  for (const idx of [0, 1, 2]) {
    assert.equal(byPath.get(`$.contextExcludeDirs[${idx}]`), "must be a non-empty string");
  }

  for (const idx of [3, 4, 5]) {
    const msg = byPath.get(`$.contextExcludeDirs[${idx}]`);
    assert.ok(msg && msg.includes("leading slash"), `Unexpected message at [${idx}]: ${msg}`);
    assert.notEqual(msg, "must be a non-empty string");
  }

  for (const idx of [6, 7]) {
    const msg = byPath.get(`$.contextExcludeDirs[${idx}]`);
    assert.ok(msg && msg.includes("Windows drive prefix"), `Unexpected message at [${idx}]: ${msg}`);
    assert.notEqual(msg, "must be a non-empty string");
  }

  for (const idx of [8, 9, 10]) {
    const msg = byPath.get(`$.contextExcludeDirs[${idx}]`);
    assert.ok(msg && msg.includes("path traversal"), `Unexpected message at [${idx}]: ${msg}`);
    assert.notEqual(msg, "must be a non-empty string");
  }

  for (const idx of [11, 12, 13]) {
    const msg = byPath.get(`$.contextExcludeDirs[${idx}]`);
    assert.ok(
      msg && msg.includes("non-empty relative directory"),
      `Unexpected message at [${idx}]: ${msg}`
    );
    assert.notEqual(msg, "must be a non-empty string");
  }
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

test("validateMarkdownArtifact strips unfenced agy-style conversational preambles (English and pt-BR)", () => {
  const enPreamble = [
    "I will start by reading the quest artifacts and event log.",
    "Now that I have all context, here is the requested technical article:",
    "",
    "# Technical Chronicle for Issue #10",
    "",
    "This article explains how deterministic validation keeps Markdown artifacts clean.",
  ].join("\n");
  const resEn = validateMarkdownArtifact(enPreamble);
  assert.equal(resEn.ok, true);
  assert.equal(
    resEn.markdown,
    "# Technical Chronicle for Issue #10\n\nThis article explains how deterministic validation keeps Markdown artifacts clean."
  );

  const ptPreamble = [
    "Vou começar lendo os arquivos do repositório e o histórico da quest.",
    "Segue o rascunho em Markdown:",
    "",
    "# Crônica Técnica da Issue #10",
    "",
    "Este artigo detalha a sanitização determinística de artefatos Markdown gerados por agentes.",
  ].join("\n");
  const resPt = validateMarkdownArtifact(ptPreamble);
  assert.equal(resPt.ok, true);
  assert.equal(
    resPt.markdown,
    "# Crônica Técnica da Issue #10\n\nEste artigo detalha a sanitização determinística de artefatos Markdown gerados por agentes."
  );
});

test("validateMarkdownArtifact strips preambles with outer markdown/md fences (3-backtick, 4-backtick, indented, CRLF)", () => {
  const fenced3 = [
    "I will start by reading the repository files.",
    "Here is the Markdown artifact:",
    "",
    "```markdown",
    "# Specification Title",
    "",
    "Inline ```code``` span on its own line:",
    "```code```",
    "",
    "```js",
    "export const ok = true;",
    "```",
    "",
    "Body text with more than enough characters to satisfy minimum validation length.",
    "```",
  ].join("\r\n");
  const res3 = validateMarkdownArtifact(fenced3);
  assert.equal(res3.ok, true);
  assert.equal(res3.markdown.includes("\r"), false);
  assert.ok(res3.markdown.startsWith("# Specification Title\n"));
  assert.ok(res3.markdown.includes("```code```"));
  assert.ok(res3.markdown.includes("```js\nexport const ok = true;\n```"));
  assert.equal(res3.markdown.includes("I will start by reading"), false);

  const fencedMd = [
    "Let me inspect the context pack first.",
    "```md",
    "# MD Fenced Title",
    "",
    "Detailed body content with plenty of non-whitespace characters for validation.",
    "```",
  ].join("\n");
  const resMd = validateMarkdownArtifact(fencedMd);
  assert.equal(resMd.ok, true);
  assert.equal(
    resMd.markdown,
    "# MD Fenced Title\n\nDetailed body content with plenty of non-whitespace characters for validation."
  );

  const fenced4 = [
    "Reading files before generating output...",
    "````markdown",
    "# Four Backtick Outer Fence",
    "",
    "```",
    "bare inner 3-backtick fence",
    "```",
    "",
    "Inline ```code``` sample and plenty of text to pass the minimum length check.",
    "````",
  ].join("\n");
  const res4 = validateMarkdownArtifact(fenced4);
  assert.equal(res4.ok, true);
  assert.ok(res4.markdown.startsWith("# Four Backtick Outer Fence\n"));
  assert.ok(res4.markdown.includes("```\nbare inner 3-backtick fence\n```"));
  assert.ok(res4.markdown.includes("Inline ```code``` sample"));
  assert.equal(res4.markdown.includes("Reading files before"), false);

  const indentedFence = [
    "I reviewed the files and prepared the draft below.",
    "   ```markdown",
    "# Indented Fence Title",
    "",
    "Substantive Markdown document content exceeding forty non-whitespace characters.",
    "   ```",
  ].join("\n");
  const resIndented = validateMarkdownArtifact(indentedFence);
  assert.equal(resIndented.ok, true);
  assert.equal(
    resIndented.markdown,
    "# Indented Fence Title\n\nSubstantive Markdown document content exceeding forty non-whitespace characters."
  );
});

test("validateMarkdownArtifact strips preambles inside outer fences, both outside and inside, and blank lines after fence opener", () => {
  const insideOnly = [
    "```markdown",
    "Sure! Here is the document you asked for:",
    "",
    "# Inside Preamble Title",
    "",
    "Complete body text containing well over forty non-whitespace characters.",
    "```",
  ].join("\n");
  const resInside = validateMarkdownArtifact(insideOnly);
  assert.equal(resInside.ok, true);
  assert.equal(
    resInside.markdown,
    "# Inside Preamble Title\n\nComplete body text containing well over forty non-whitespace characters."
  );

  const bothSides = [
    "I will start by reading the spec.",
    "```md",
    "Here is the synthesized specification:",
    "",
    "# Both Sides Stripped",
    "",
    "Full specification details with ample non-whitespace characters for validation.",
    "```",
  ].join("\n");
  const resBoth = validateMarkdownArtifact(bothSides);
  assert.equal(resBoth.ok, true);
  assert.equal(
    resBoth.markdown,
    "# Both Sides Stripped\n\nFull specification details with ample non-whitespace characters for validation."
  );

  const blankAfterFence = [
    "```markdown",
    "",
    "   ",
    "# Blank Line After Fence",
    "",
    "All body paragraphs remain completely intact without any truncation whatsoever.",
    "```",
  ].join("\n");
  const resBlank = validateMarkdownArtifact(blankAfterFence);
  assert.equal(resBlank.ok, true);
  assert.equal(
    resBlank.markdown,
    "# Blank Line After Fence\n\nAll body paragraphs remain completely intact without any truncation whatsoever."
  );
});

test("validateMarkdownArtifact preserves legitimate YAML and TOML frontmatter (standalone, fenced, and after preamble)", () => {
  const richYaml = [
    "---",
    "# YAML comment line should be preserved",
    '"title": "Issue 10 Chronicle"',
    "'subtitle': 'Deterministic Markdown Sanitization'",
    "tags:",
    "- markdown",
    "- validators",
    "flow_list: [",
    '  "alpha",',
    '  "beta"',
    "]",
    "flow_map: {",
    "  enabled: true",
    "}",
    "---",
    "",
    "# YAML Frontmatter Document",
    "",
    "Detailed document body with plenty of non-whitespace characters to pass validation.",
  ].join("\n");

  const resYaml = validateMarkdownArtifact(richYaml);
  assert.equal(resYaml.ok, true);
  assert.equal(resYaml.markdown, richYaml);

  const yamlDots = [
    "---",
    "title: Dot Terminated Frontmatter",
    "...",
    "",
    "# Document With Ellipsis Terminator",
    "",
    "Sufficient body content to pass the forty non-whitespace character threshold.",
  ].join("\n");
  const resYamlDots = validateMarkdownArtifact(yamlDots);
  assert.equal(resYamlDots.ok, true);
  assert.equal(resYamlDots.markdown, yamlDots);

  const fencedYaml = `\`\`\`markdown\n${richYaml}\n\`\`\``;
  const resFencedYaml = validateMarkdownArtifact(fencedYaml);
  assert.equal(resFencedYaml.ok, true);
  assert.equal(resFencedYaml.markdown, richYaml);

  const preambleYaml = `I will read the files first.\nHere is the article:\n\n${richYaml}`;
  const resPreambleYaml = validateMarkdownArtifact(preambleYaml);
  assert.equal(resPreambleYaml.ok, true);
  assert.equal(resPreambleYaml.markdown, richYaml);

  const richToml = [
    "+++",
    "# TOML comment line",
    '"title" = "TOML Chronicle"',
    'meta.author = "Guild"',
    "tags = [",
    '  "toml",',
    '  "markdown"',
    "]",
    "inline = {",
    '  mode = "strict"',
    "}",
    "[[items]]",
    'name = "first"',
    'notes = """',
    "  multi-line note",
    '"""',
    "+++",
    "",
    "# TOML Frontmatter Document",
    "",
    "Substantive Markdown content exceeding forty non-whitespace characters cleanly.",
  ].join("\n");

  const resToml = validateMarkdownArtifact(richToml);
  assert.equal(resToml.ok, true);
  assert.equal(resToml.markdown, richToml);

  const preambleToml = `I will start by reading the quest logs.\n\n${richToml}`;
  const resPreambleToml = validateMarkdownArtifact(preambleToml);
  assert.equal(resPreambleToml.ok, true);
  assert.equal(resPreambleToml.markdown, richToml);
});

test("validateMarkdownArtifact preserves leading HTML comments and strips preambles before commented H1s", () => {
  const singleComment = [
    "<!-- generated-by: guild -->",
    "# Single Comment Document",
    "",
    "Substantive document content with plenty of non-whitespace characters.",
  ].join("\n");
  const resSingle = validateMarkdownArtifact(singleComment);
  assert.equal(resSingle.ok, true);
  assert.equal(resSingle.markdown, singleComment);

  const multiComment = [
    "<!--",
    "# Note inside comment",
    "-->",
    "# Real Title After Multi-Line Comment",
    "",
    "Substantive document content with plenty of non-whitespace characters.",
  ].join("\n");
  const resMulti = validateMarkdownArtifact(multiComment);
  assert.equal(resMulti.ok, true);
  assert.equal(resMulti.markdown, multiComment);

  const blankBeforeComment = `\n\n${multiComment}`;
  const resBlankComment = validateMarkdownArtifact(blankBeforeComment);
  assert.equal(resBlankComment.ok, true);
  assert.equal(resBlankComment.markdown, multiComment);

  const preambleMultiComment = [
    "I will inspect the files before writing.",
    "<!--",
    "# Note inside comment should not be treated as H1",
    "-->",
    "# Real Title After Preamble And Comment",
    "",
    "Substantive document content with plenty of non-whitespace characters.",
  ].join("\n");
  const resPreambleComment = validateMarkdownArtifact(preambleMultiComment);
  assert.equal(resPreambleComment.ok, true);
  assert.equal(
    resPreambleComment.markdown,
    "# Real Title After Preamble And Comment\n\nSubstantive document content with plenty of non-whitespace characters."
  );
});

test("validateMarkdownArtifact handles fenced # comments, trailing markdown examples, thematic breaks, BOM, and leading blanks", () => {
  const bashPreamble = [
    "I checked the following command first:",
    "```bash",
    "# comment inside bash fence",
    "echo hello",
    "```",
    "",
    "# Real Title After Bash Block",
    "",
    "Substantive document content with plenty of non-whitespace characters.",
  ].join("\n");
  const resBash = validateMarkdownArtifact(bashPreamble);
  assert.equal(resBash.ok, true);
  assert.equal(
    resBash.markdown,
    "# Real Title After Bash Block\n\nSubstantive document content with plenty of non-whitespace characters."
  );

  const pyPreamble = [
    "Inspecting helper snippet:",
    "~~~python",
    "# comment inside python tilde fence",
    "print('hi')",
    "~~~",
    "# Real Title After Python Block",
    "",
    "Substantive document content with plenty of non-whitespace characters.",
  ].join("\n");
  const resPy = validateMarkdownArtifact(pyPreamble);
  assert.equal(resPy.ok, true);
  assert.equal(
    resPy.markdown,
    "# Real Title After Python Block\n\nSubstantive document content with plenty of non-whitespace characters."
  );

  const trailingExample = [
    "I will read the docs first.",
    "",
    "# Main Document Title",
    "",
    "Here is an example Markdown snippet at the end of the document:",
    "",
    "```markdown",
    "# Example Snippet",
    "```",
  ].join("\n");
  const resTrailing = validateMarkdownArtifact(trailingExample);
  assert.equal(resTrailing.ok, true);
  assert.equal(
    resTrailing.markdown,
    [
      "# Main Document Title",
      "",
      "Here is an example Markdown snippet at the end of the document:",
      "",
      "```markdown",
      "# Example Snippet",
      "```",
    ].join("\n")
  );

  const thematicBreak = [
    "Let me inspect the repository first.",
    "---",
    "# Title After Thematic Break",
    "",
    "Substantive document content with plenty of non-whitespace characters.",
  ].join("\n");
  const resBreak = validateMarkdownArtifact(thematicBreak);
  assert.equal(resBreak.ok, true);
  assert.equal(
    resBreak.markdown,
    "# Title After Thematic Break\n\nSubstantive document content with plenty of non-whitespace characters."
  );

  const bomTitle =
    "\uFEFF# BOM Title\n\nBody text with plenty of non-whitespace characters to pass validation.";
  const resBomTitle = validateMarkdownArtifact(bomTitle);
  assert.equal(resBomTitle.ok, true);
  assert.equal(
    resBomTitle.markdown,
    "# BOM Title\n\nBody text with plenty of non-whitespace characters to pass validation."
  );

  const bomYaml =
    "\uFEFF---\ntitle: BOM YAML\n---\n# BOM YAML Title\n\nBody text with plenty of non-whitespace characters.";
  const resBomYaml = validateMarkdownArtifact(bomYaml);
  assert.equal(resBomYaml.ok, true);
  assert.equal(
    resBomYaml.markdown,
    "---\ntitle: BOM YAML\n---\n# BOM YAML Title\n\nBody text with plenty of non-whitespace characters."
  );

  const leadingBlanks =
    "\n\n   \n# Leading Blanks Title\n\nBody text with plenty of non-whitespace characters to pass validation.";
  const resBlanks = validateMarkdownArtifact(leadingBlanks);
  assert.equal(resBlanks.ok, true);
  assert.equal(
    resBlanks.markdown,
    "# Leading Blanks Title\n\nBody text with plenty of non-whitespace characters to pass validation."
  );

  const blanksBeforeFm =
    "\n\n---\ntitle: Blanks Before FM\n---\n# Blanks FM Title\n\nBody text with plenty of non-whitespace characters.";
  const resBlanksFm = validateMarkdownArtifact(blanksBeforeFm);
  assert.equal(resBlanksFm.ok, true);
  assert.equal(
    resBlanksFm.markdown,
    "---\ntitle: Blanks Before FM\n---\n# Blanks FM Title\n\nBody text with plenty of non-whitespace characters."
  );
});

test("validateMarkdownArtifact and sanitizeMarkdownArtifact reject headingless, bare-#, comment-only-H1, short post-strip stubs, and non-string inputs", () => {
  const preambleNoHeading = [
    "I will start by reading all files in the repository.",
    "",
    "This document body contains more than forty non-whitespace characters without any H1 heading.",
  ].join("\n");
  const resNoHeading = validateMarkdownArtifact(preambleNoHeading);
  assert.equal(resNoHeading.ok, false);
  assert.ok(resNoHeading.errors.some((e) => e.includes("top-level '# ' heading")));

  const bareHashNewline = [
    "I will inspect the files first.",
    "#",
    "This body text follows a bare hash on the previous line and has plenty of characters.",
  ].join("\n");
  const resBareHash = validateMarkdownArtifact(bareHashNewline);
  assert.equal(resBareHash.ok, false);
  assert.ok(resBareHash.errors.some((e) => e.includes("top-level '# ' heading")));

  const yamlCommentHeadingless = [
    "---",
    "# comment inside YAML frontmatter",
    "title: No H1 Here",
    "---",
    "",
    "This body has more than forty non-whitespace characters without an H1 heading.",
  ].join("\n");
  assert.equal(validateMarkdownArtifact(yamlCommentHeadingless).ok, false);
  assert.equal(
    validateMarkdownArtifact(`I read the files first.\n\n${yamlCommentHeadingless}`).ok,
    false
  );

  const tomlCommentHeadingless = [
    "+++",
    "# comment inside TOML frontmatter",
    'title = "No H1 Here"',
    "+++",
    "",
    "This body has more than forty non-whitespace characters without an H1 heading.",
  ].join("\n");
  assert.equal(validateMarkdownArtifact(tomlCommentHeadingless).ok, false);
  assert.equal(
    validateMarkdownArtifact(`I read the files first.\n\n${tomlCommentHeadingless}`).ok,
    false
  );

  const htmlCommentHeadingless = [
    "<!--",
    "# Note inside HTML comment",
    "-->",
    "This body has more than forty non-whitespace characters without an H1 heading.",
  ].join("\n");
  assert.equal(validateMarkdownArtifact(htmlCommentHeadingless).ok, false);

  const longPreambleShortStub = [
    "I will start by reading all repository files, logs, and architecture documentation carefully before writing anything.",
    "",
    "# Hi",
    "short",
  ].join("\n");
  const resStub = validateMarkdownArtifact(longPreambleShortStub);
  assert.equal(resStub.ok, false);
  assert.ok(resStub.errors.some((e) => e.includes("at least 40 non-whitespace characters")));

  for (const invalid of [null, undefined, 123, {}]) {
    assert.equal(sanitizeMarkdownArtifact(invalid), "");
    const resInvalid = validateMarkdownArtifact(invalid);
    assert.equal(resInvalid.ok, false);
    assert.deepEqual(resInvalid.errors, ["Markdown artifact must be a string."]);
  }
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

test("extractFirstH1Heading ignores YAML/TOML frontmatter, HTML comments, and fenced code blocks, and strips ATX closers", () => {
  const md = [
    "\uFEFF---",
    "# comment inside YAML frontmatter",
    "title: YAML doc",
    "---",
    "<!--",
    "# heading inside HTML comment",
    "-->",
    "```bash",
    "# comment inside backtick fence",
    "```",
    "~~~python",
    "# comment inside tilde fence",
    "~~~",
    "",
    "# Battle Plan — Issue #12 ###  ",
    "",
    "# Second H1 Ignored",
  ].join("\r\n");

  assert.equal(extractFirstH1Heading(md), "Battle Plan — Issue #12");

  const tomlMd = [
    "+++",
    "# comment inside TOML frontmatter",
    'title = "TOML doc"',
    "+++",
    "# Real TOML Heading",
  ].join("\n");
  assert.equal(extractFirstH1Heading(tomlMd), "Real TOML Heading");

  const noH1 = [
    "---",
    "# YAML comment",
    "title: None",
    "---",
    "## Only H2 Heading",
    "```sh",
    "# fenced hash",
    "```",
  ].join("\n");
  assert.equal(extractFirstH1Heading(noH1), "");
  assert.equal(extractFirstH1Heading(null), "");
  assert.equal(extractFirstH1Heading(undefined), "");
  assert.equal(extractFirstH1Heading(123), "");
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

test("validateManifest and validateLocalConfig validate artificerParallel and roleOverrides", () => {
  assert.deepEqual(DEFAULT_ARTIFICER_PARALLEL, {
    enabled: false,
    maxWorkers: 2,
    maxPlanRetries: 2,
    plannerTimeoutSec: 180,
    workerTimeoutSec: null,
    fallbackToSingle: true,
    minFilesForWaves: null,
  });
  assert.deepEqual(ALLOWED_ROLE_OVERRIDE_KEYS, [
    "sage",
    "goldfish",
    "illusionist",
    "artificer",
    "artificerPlanner",
    "artificerWorker",
    "artificerFix",
    "paladin",
    "bard",
  ]);

  const manifestDefault = validateManifest(minimalManifest());
  assert.equal(manifestDefault.ok, true);
  assert.deepEqual(manifestDefault.value.artificerParallel, DEFAULT_ARTIFICER_PARALLEL);

  const manifestCustom = validateManifest(
    minimalManifest({
      artificerParallel: {
        enabled: true,
        maxWorkers: 4,
        maxPlanRetries: 3,
        plannerTimeoutSec: 120,
        workerTimeoutSec: 300,
        fallbackToSingle: false,
      },
    })
  );
  assert.equal(manifestCustom.ok, true);
  assert.equal(manifestCustom.value.artificerParallel.enabled, true);
  assert.equal(manifestCustom.value.artificerParallel.maxWorkers, 4);
  assert.equal(manifestCustom.value.artificerParallel.workerTimeoutSec, 300);

  const manifestBad = validateManifest(
    minimalManifest({
      artificerParallel: {
        enabled: "yes",
        maxWorkers: 9,
        maxPlanRetries: 6,
        plannerTimeoutSec: 5,
        workerTimeoutSec: 2,
        unknownKey: true,
      },
    })
  );
  assert.equal(manifestBad.ok, false);
  assert.equal(manifestBad.code, "SCHEMA_VIOLATION");
  const mPaths = new Set(manifestBad.errors.map((e) => e.path));
  assert.ok(mPaths.has("$.artificerParallel.enabled"));
  assert.ok(mPaths.has("$.artificerParallel.maxWorkers"));
  assert.ok(mPaths.has("$.artificerParallel.maxPlanRetries"));
  assert.ok(mPaths.has("$.artificerParallel.plannerTimeoutSec"));
  assert.ok(mPaths.has("$.artificerParallel.workerTimeoutSec"));
  assert.ok(mPaths.has("$.artificerParallel.unknownKey"));

  const localValid = validateLocalConfig({
    schemaVersion: 1,
    artificerParallel: { enabled: true, maxWorkers: 3 },
    roleOverrides: {
      sage: { model: "sage-model", effort: "high" },
      artificerPlanner: { model: "planner-model" },
      artificerWorker: { model: "worker-fast", effort: "low" },
    },
  });
  assert.equal(localValid.ok, true);
  assert.deepEqual(localValid.value.artificerParallel, { enabled: true, maxWorkers: 3 });
  assert.deepEqual(localValid.value.roleOverrides.artificerWorker, {
    model: "worker-fast",
    effort: "low",
  });

  const localInvalid = validateLocalConfig({
    schemaVersion: 1,
    artificerParallel: { enabled: true, maxWorkers: 0, extra: 1 },
    roleOverrides: {
      invalidRole: { model: "x" },
      artificerWorker: { model: "", unknownProp: "x" },
    },
  });
  assert.equal(localInvalid.ok, false);
  const lPaths = new Set(localInvalid.errors.map((e) => e.path));
  assert.ok(lPaths.has("$.artificerParallel.maxWorkers"));
  assert.ok(lPaths.has("$.artificerParallel.extra"));
  assert.ok(lPaths.has("$.roleOverrides.invalidRole"));
  assert.ok(lPaths.has("$.roleOverrides.artificerWorker.model"));
  assert.ok(lPaths.has("$.roleOverrides.artificerWorker.unknownProp"));
});

test("validateWavePlan enforces schema parity, path normalization, protected-path separation, and sibling disjointness", () => {
  const wavePlanSchema = JSON.parse(
    fs.readFileSync(path.join(ROOT, "schemas", "wave-plan.schema.json"), "utf8")
  );
  assert.deepEqual(wavePlanSchema.properties.mode.enum, ["single", "waves"]);

  // Valid single mode
  const singleRes = validateWavePlan(
    { mode: "single", rationale: "Small 2-file change.", waves: [] },
    { protectedPaths: DEFAULT_PROTECTED_PATHS }
  );
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.value.mode, "single");

  // Valid multi-wave plan with subtree globs allowed despite DEFAULT_PROTECTED_PATHS containing **/Dockerfile*
  const wavesRes = validateWavePlan(
    {
      mode: "waves",
      rationale: "Clean foundation -> parallel -> integration split.",
      waves: [
        {
          index: 1,
          name: "foundation",
          kind: "foundation",
          tasks: [
            {
              id: "core-contracts",
              title: "Define schemas and validators",
              instructions: "Implement core validators.",
              ownedPaths: ["./src/core/validators.mjs", "schemas\\wave-plan.schema.json"],
            },
          ],
        },
        {
          index: 2,
          name: "parallel-modules",
          kind: "parallel",
          tasks: [
            {
              id: "cli-work",
              title: "Update CLI",
              instructions: "Update CLI modules.",
              ownedPaths: ["src/cli/**", "src/core/*.mjs"],
            },
            {
              id: "observer-work",
              title: "Update Observer",
              instructions: "Update observer modules.",
              ownedPaths: ["src/observer/", "src/core/*.json", "test/**"],
              workerProfile: "leaf",
            },
          ],
        },
        {
          index: 3,
          name: "integration",
          kind: "integration",
          tasks: [
            {
              id: "wire-all",
              title: "Final wiring",
              instructions: "Wire everything.",
              ownedPaths: ["bin/guild.mjs"],
              workerProfile: "default",
            },
          ],
        },
      ],
    },
    { protectedPaths: DEFAULT_PROTECTED_PATHS }
  );
  assert.equal(wavesRes.ok, true, JSON.stringify(wavesRes.errors));
  assert.deepEqual(wavesRes.value.waves[0].tasks[0].ownedPaths, [
    "src/core/validators.mjs",
    "schemas/wave-plan.schema.json",
  ]);
  assert.equal(wavesRes.value.waves[0].tasks[0].workerProfile, "default");
  assert.equal(wavesRes.value.waves[1].tasks[0].workerProfile, "leaf");
  assert.deepEqual(wavesRes.value.waves[1].tasks[1].ownedPaths, [
    "src/observer/**",
    "src/core/*.json",
    "test/**",
  ]);

  // Path helper invariants
  assert.equal(normalizeOwnedPattern("./src\\sub/"), "src/sub/**");
  assert.throws(() => normalizeOwnedPattern("../outside.js"));
  assert.throws(() => normalizeOwnedPattern("/etc/passwd"));
  assert.throws(() => normalizeOwnedPattern("C:\\secret.txt"));
  assert.throws(() => normalizeOwnedPattern(".git/config"));
  assert.throws(() => normalizeOwnedPattern("a\0b"));
  assert.equal(matchesAnyOwnedPattern("src/Observer/App.js", ["src/observer/**"]), true);
  assert.equal(compileGlobMatcher("**/Dockerfile*").test("api/Dockerfile.dev"), true);

  // Protected-path separation checks
  assert.equal(isOwnedPatternTargetingProtected("src/observer/**", "**/Dockerfile*"), false);
  assert.equal(isOwnedPatternTargetingProtected("test/**", "**/Dockerfile*"), false);
  assert.equal(isOwnedPatternTargetingProtected("src/core/*.mjs", "**/Dockerfile*"), false);
  assert.equal(isOwnedPatternTargetingProtected("src/core/*.mjs", "docker-compose*.yml"), false);
  assert.equal(isOwnedPatternTargetingProtected("src/Dockerfile", "**/Dockerfile*"), true);
  assert.equal(isOwnedPatternTargetingProtected("src/**/Dockerfile*", "**/Dockerfile*"), true);
  assert.equal(isOwnedPatternTargetingProtected(".github/workflows/**", ".github/workflows/**"), true);
  assert.equal(isOwnedPatternTargetingProtected("scripts/**", "scripts/**"), true);
  assert.equal(isOwnedPatternTargetingProtected("Makefile", "Makefile"), true);
  assert.equal(isOwnedPatternTargetingProtected("docker-compose.yml", "docker-compose*.yml"), true);
  assert.equal(isOwnedPatternTargetingProtected("**", "Makefile"), true);

  // Disjoint vs overlapping siblings
  assert.equal(patternsMayOverlap("src/a.mjs", "src/b.mjs"), false);
  assert.equal(patternsMayOverlap("src/cli/**", "src/observer/**"), false);
  assert.equal(patternsMayOverlap("src/*.mjs", "src/*.json"), false);
  assert.equal(patternsMayOverlap("src/a.mjs", "SRC/A.MJS"), true);
  assert.equal(patternsMayOverlap("src/**", "src/a.mjs"), true);
  assert.equal(patternsMayOverlap("src/*.mjs", "src/foo.mjs"), true);

  // Reject invalid wave plan structures & sibling overlaps & protected paths
  const invalidPlan = validateWavePlan(
    {
      mode: "waves",
      rationale: "Broken plan",
      extraTop: true,
      waves: [
        {
          index: 2,
          name: "bad-foundation",
          kind: "foundation",
          tasks: [
            {
              id: "bad.dot",
              title: "T1",
              instructions: "Do",
              ownedPaths: [".github/workflows/ci.yml", "**"],
            },
            {
              id: "bad.dot",
              title: "T2",
              instructions: "Do",
              ownedPaths: ["../escape.js"],
            },
          ],
        },
        {
          index: 2,
          name: "overlap-wave",
          kind: "parallel",
          tasks: [
            { id: "sib-a", title: "A", instructions: "Do A", ownedPaths: ["src/*.mjs"] },
            { id: "sib-b", title: "B", instructions: "Do B", ownedPaths: ["SRC/foo.mjs"] },
          ],
        },
      ],
    },
    { protectedPaths: DEFAULT_PROTECTED_PATHS }
  );
  assert.equal(invalidPlan.ok, false);
  assert.equal(invalidPlan.code, "SCHEMA_VIOLATION");
  assert.ok(invalidPlan.errors.some((e) => e.path === "$.extraTop"));
  assert.ok(invalidPlan.errors.some((e) => e.message.includes("sequential")));
  assert.ok(invalidPlan.errors.some((e) => e.message.includes("exactly 1 task")));
  assert.ok(invalidPlan.errors.some((e) => e.path.endsWith(".id")));
  assert.ok(invalidPlan.errors.some((e) => e.message.includes("protected path")));
  assert.ok(invalidPlan.errors.some((e) => e.message.includes("overlapping ownedPaths")));
});

test("resolveConfig and resolveRoleModelEffort enforce CLI, roleOverrides, worker overrides, and legacy state provenance", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "guild-role-cfg-"));
  try {
    const reposDir = path.join(tmpDir, "repos");
    fs.mkdirSync(reposDir, { recursive: true });
    fs.writeFileSync(
      path.join(reposDir, "demo.json"),
      JSON.stringify(
        minimalManifest({
          name: "demo",
          artificerParallel: { enabled: true, maxWorkers: 3 },
        })
      ),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "guild.local.json"),
      JSON.stringify({
        schemaVersion: 1,
        defaultAdapter: "mock",
        model: "local-default",
        effort: "medium",
        artificerParallel: { maxWorkers: 4 },
        roleOverrides: {
          sage: { model: "sage-special", effort: "high" },
          artificer: { model: "artificer-base", effort: "high" },
          artificerPlanner: { model: "planner-special", effort: "low" },
          artificerWorker: { model: "worker-fast", effort: "low" },
        },
      }),
      "utf8"
    );

    // No CLI --model: localConfig.model must NOT shadow roleOverrides
    const resolvedNoCli = resolveConfig({ guildRoot: tmpDir, repoArg: "demo" });
    assert.equal(resolvedNoCli.effective.artificerParallel.enabled, true);
    assert.equal(resolvedNoCli.effective.artificerParallel.maxWorkers, 4);
    assert.equal(resolvedNoCli.effective.cliModel, null);

    const stateNoCli = {
      model: resolvedNoCli.effective.model,
      effort: resolvedNoCli.effective.effort,
      cliModel: resolvedNoCli.effective.cliModel,
      cliEffort: resolvedNoCli.effective.cliEffort,
      artificerParallel: resolvedNoCli.effective.artificerParallel,
    };
    assert.deepEqual(
      resolveRoleModelEffort({ role: "sage", state: stateNoCli, localConfig: resolvedNoCli.localConfig }),
      { model: "sage-special", effort: "high" }
    );
    assert.deepEqual(
      resolveRoleModelEffort({
        role: "artificer",
        profile: "planner",
        state: stateNoCli,
        localConfig: resolvedNoCli.localConfig,
      }),
      { model: "planner-special", effort: "low" }
    );
    assert.deepEqual(
      resolveRoleModelEffort({
        role: "artificer",
        profile: "leaf",
        state: stateNoCli,
        localConfig: resolvedNoCli.localConfig,
      }),
      { model: "worker-fast", effort: "low" }
    );

    // CLI --model and --worker-model overrides + --max-workers 1 disabling parallel
    const resolvedCli = resolveConfig({
      guildRoot: tmpDir,
      repoArg: "demo",
      cliOverrides: {
        model: "cli-override",
        effort: "max",
        workerModel: "cli-leaf",
        workerEffort: "minimal",
        maxWorkers: 1,
      },
    });
    assert.equal(resolvedCli.effective.artificerParallel.enabled, false);
    assert.equal(resolvedCli.effective.artificerParallel.maxWorkers, 1);
    assert.equal(resolvedCli.effective.cliModel, "cli-override");

    const stateCli = {
      model: resolvedCli.effective.model,
      effort: resolvedCli.effective.effort,
      cliModel: resolvedCli.effective.cliModel,
      cliEffort: resolvedCli.effective.cliEffort,
      artificerParallel: resolvedCli.effective.artificerParallel,
    };
    assert.deepEqual(
      resolveRoleModelEffort({ role: "sage", state: stateCli, localConfig: resolvedCli.localConfig }),
      { model: "cli-override", effort: "max" }
    );
    assert.deepEqual(
      resolveRoleModelEffort({
        role: "artificer",
        profile: "leaf",
        state: stateCli,
        localConfig: resolvedCli.localConfig,
      }),
      { model: "cli-leaf", effort: "minimal" }
    );

    // Legacy state.json lacking cliModel/cliEffort still honors roleOverrides when state.model === localConfig.model
    const legacyState = { model: "local-default", effort: "medium" };
    assert.deepEqual(
      resolveRoleModelEffort({ role: "sage", state: legacyState, localConfig: resolvedNoCli.localConfig }),
      { model: "sage-special", effort: "high" }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("isForbiddenSecretFile rejects secret files and permits example/sample and regular files", () => {
  for (const forbidden of [
    ".env",
    ".env.local",
    ".ENV.PRODUCTION",
    "config/.env",
    "config\\.env.secret",
    "foo.pem",
    "keys/app.PEM",
    "bar.key",
    "certs\\server.KEY",
  ]) {
    assert.equal(isForbiddenSecretFile(forbidden), true, `Expected ${forbidden} to be forbidden`);
  }

  for (const allowed of [
    ".env.example",
    ".env.sample",
    "config/.ENV.EXAMPLE",
    "config\\.env.sample",
    "docs/notes/progress.md",
    "src/dotenv.mjs",
    "",
  ]) {
    assert.equal(isForbiddenSecretFile(allowed), false, `Expected ${allowed} to be allowed`);
  }
});

test("handoffHooks constants, normalization, valid modes, all 13 placeholders, and resolveConfig surfacing", () => {
  assert.deepEqual(ALLOWED_HANDOFF_HOOK_MODES, ["prepend_after_marker", "append"]);
  assert.equal(HANDOFF_PLACEHOLDER_RE instanceof RegExp, true);
  assert.equal(HANDOFF_PLACEHOLDER_RE.source, "\\{\\{([^}]+)\\}\\}");
  assert.equal(HANDOFF_PLACEHOLDER_RE.flags, "g");
  assert.deepEqual(ALLOWED_HANDOFF_TEMPLATE_VARS, [
    "quest_id",
    "issue_number",
    "issue_title",
    "issue_url",
    "branch_name",
    "pr_title",
    "pr_summary",
    "gauntlet_verdict",
    "gauntlet_results",
    "changed_files",
    "modified_tests",
    "date",
    "timestamp",
  ]);
  assert.equal(ALLOWED_HANDOFF_TEMPLATE_VARS.length, 13);

  assert.equal(normalizeHandoffTargetPath("./docs/notes/progress.md"), "docs/notes/progress.md");
  assert.equal(normalizeHandoffTargetPath("././docs\\notes\\progress.md"), "docs/notes/progress.md");
  assert.equal(normalizeHandoffTargetPath("  CHANGELOG.md  "), "CHANGELOG.md");
  assert.equal(normalizeHandoffTargetPath(".env.example"), ".env.example");
  assert.equal(normalizeHandoffTargetPath(".env.sample"), ".env.sample");

  const allVarsTemplate = ALLOWED_HANDOFF_TEMPLATE_VARS.map((v) => `{{${v}}}`).join("\n");
  const exactMarker = "  <!-- GUILD:HANDOFF -->  ";
  const manifestRes = validateManifest(
    minimalManifest({
      handoffHooks: [
        {
          name: "  progress-log  ",
          path: "./docs\\notes\\progress.md",
          mode: "prepend_after_marker",
          marker: exactMarker,
          template: `\n${allVarsTemplate}\n`,
        },
        {
          path: "CHANGELOG.md",
          mode: "append",
          template: "## {{date}} #{{issue_number}}\n",
          createIfMissing: true,
        },
      ],
    })
  );

  assert.equal(manifestRes.ok, true, JSON.stringify(manifestRes.errors));
  assert.deepEqual(manifestRes.value.protectedPaths, DEFAULT_PROTECTED_PATHS);
  assert.deepEqual(manifestRes.value.handoffHooks, [
    {
      name: "progress-log",
      path: "docs/notes/progress.md",
      mode: "prepend_after_marker",
      marker: exactMarker,
      template: `\n${allVarsTemplate}\n`,
      createIfMissing: false,
    },
    {
      name: "CHANGELOG.md",
      path: "CHANGELOG.md",
      mode: "append",
      template: "## {{date}} #{{issue_number}}\n",
      createIfMissing: true,
    },
  ]);
  assert.equal(Object.hasOwn(manifestRes.value.handoffHooks[1], "marker"), false);

  // Verify default [] and configured handoffHooks both surface through resolveConfig
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "guild-handoff-cfg-"));
  try {
    const reposDir = path.join(tmpDir, "repos");
    fs.mkdirSync(reposDir, { recursive: true });
    fs.writeFileSync(
      path.join(reposDir, "no-hooks.json"),
      JSON.stringify(minimalManifest({ name: "no-hooks" })),
      "utf8"
    );
    fs.writeFileSync(
      path.join(reposDir, "with-hooks.json"),
      JSON.stringify(
        minimalManifest({
          name: "with-hooks",
          handoffHooks: [
            {
              path: "./docs\\notes\\progress.md",
              mode: "append",
              template: "- #{{issue_number}} {{issue_title}}\n",
              createIfMissing: true,
            },
          ],
        })
      ),
      "utf8"
    );

    const noHooksCfg = resolveConfig({ guildRoot: tmpDir, repoArg: "no-hooks" });
    assert.deepEqual(noHooksCfg.manifest.handoffHooks, []);
    assert.deepEqual(noHooksCfg.effective.handoffHooks, []);

    const withHooksCfg = resolveConfig({ guildRoot: tmpDir, repoArg: "with-hooks" });
    assert.deepEqual(withHooksCfg.manifest.handoffHooks, [
      {
        name: "docs/notes/progress.md",
        path: "docs/notes/progress.md",
        mode: "append",
        template: "- #{{issue_number}} {{issue_title}}\n",
        createIfMissing: true,
      },
    ]);
    assert.deepEqual(withHooksCfg.effective.handoffHooks, withHooksCfg.manifest.handoffHooks);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateManifest rejects invalid handoffHooks schemas and unsafe target paths with exact JSONPath errors", () => {
  const nonArray = validateManifest(minimalManifest({ handoffHooks: "docs/notes/progress.md" }));
  assert.equal(nonArray.ok, false);
  assert.equal(nonArray.code, "SCHEMA_VIOLATION");
  assert.deepEqual(nonArray.errors, [{ path: "$.handoffHooks", message: "must be an array" }]);

  const badEntries = validateManifest(
    minimalManifest({
      handoffHooks: [
        "not-an-object",
        {
          name: "   ",
          path: "docs/notes/progress.md",
          mode: "replace",
          template: "   ",
          createIfMissing: "yes",
          extraKey: true,
        },
        {
          path: "docs/notes/progress.md",
          mode: "prepend_after_marker",
          marker: "   ",
          template: "{{unknown_var}} and {{ issue_number }} and {{unknown_var}}",
          createIfMissing: true,
        },
        {
          path: "CHANGELOG.md",
          mode: "append",
          marker: "<!-- NOT ALLOWED -->",
          template: "ok {{date}}",
        },
      ],
    })
  );
  assert.equal(badEntries.ok, false);
  assert.equal(badEntries.code, "SCHEMA_VIOLATION");

  const byPath = new Map(badEntries.errors.map((e) => [e.path, e.message]));
  assert.equal(byPath.get("$.handoffHooks[0]"), "must be an object");
  assert.ok(byPath.has("$.handoffHooks[1].extraKey"));
  assert.ok(byPath.has("$.handoffHooks[1].name"));
  assert.ok(byPath.has("$.handoffHooks[1].mode"));
  assert.ok(byPath.has("$.handoffHooks[1].template"));
  assert.ok(byPath.has("$.handoffHooks[1].createIfMissing"));
  assert.ok(byPath.has("$.handoffHooks[2].marker"));
  assert.ok(byPath.has("$.handoffHooks[2].createIfMissing"));
  const tplMsg = byPath.get("$.handoffHooks[2].template");
  assert.ok(tplMsg && tplMsg.includes("{{unknown_var}}"), `Expected {{unknown_var}} in: ${tplMsg}`);
  assert.ok(
    tplMsg && tplMsg.includes("{{ issue_number }}"),
    `Expected {{ issue_number }} in: ${tplMsg}`
  );
  assert.ok(byPath.has("$.handoffHooks[3].marker"));

  const unsafePaths = [
    undefined,
    123,
    "",
    "   ",
    "docs/\0progress.md",
    "/etc/passwd",
    "\\docs\\progress.md",
    "C:/docs/progress.md",
    "D:progress.md",
    ".",
    "./",
    "././",
    "docs/./notes/progress.md",
    "../outside.md",
    "docs/../progress.md",
    "docs//progress.md",
    "docs/notes/",
    "docs/*.md",
    "docs/progress?.md",
    ".git",
    ".git/config",
    ".GIT/hooks/pre-commit",
    "./.git/HEAD",
    ".env",
    ".env.local",
    "config/.env.prod",
    "keys/app.pem",
    "certs/server.key",
  ];

  for (const badPath of unsafePaths) {
    assert.throws(
      () => normalizeHandoffTargetPath(badPath),
      Error,
      `Expected normalizeHandoffTargetPath(${JSON.stringify(badPath)}) to throw`
    );
  }

  const badPathsRes = validateManifest(
    minimalManifest({
      handoffHooks: unsafePaths.map((p) => ({
        path: p,
        mode: "append",
        template: "{{date}}",
      })),
    })
  );
  assert.equal(badPathsRes.ok, false);
  assert.equal(badPathsRes.code, "SCHEMA_VIOLATION");
  assert.equal(badPathsRes.errors.length, unsafePaths.length);
  for (let i = 0; i < unsafePaths.length; i += 1) {
    assert.equal(badPathsRes.errors[i].path, `$.handoffHooks[${i}].path`);
  }
});

test("getEffectiveProtectedPaths deduplicates, preserves immutability, and blocks wave plans targeting handoff targets", () => {
  assert.deepEqual(getEffectiveProtectedPaths(null), []);
  assert.deepEqual(getEffectiveProtectedPaths({}), []);

  const manifestCovered = {
    protectedPaths: ["scripts/**", "docs/notes/**"],
    handoffHooks: [
      { path: "docs/notes/progress.md", mode: "append", template: "{{date}}" },
      { path: "docs/Notes/Progress.md", mode: "append", template: "{{date}}" },
    ],
  };
  const coveredResult = getEffectiveProtectedPaths(manifestCovered);
  assert.deepEqual(coveredResult, ["scripts/**", "docs/notes/**"]);
  assert.notEqual(coveredResult, manifestCovered.protectedPaths);

  const originalProtected = [...DEFAULT_PROTECTED_PATHS];
  const manifestRes = validateManifest(
    minimalManifest({
      protectedPaths: originalProtected,
      handoffHooks: [
        {
          path: "./docs\\notes\\progress.md",
          mode: "prepend_after_marker",
          marker: "<!-- GUILD:HANDOFF -->",
          template: "## {{date}}\n",
        },
        {
          path: "docs/notes/PROGRESS.md",
          mode: "append",
          template: "## {{date}}\n",
        },
        {
          path: "CHANGELOG.md",
          mode: "append",
          template: "## {{date}}\n",
        },
      ],
    })
  );
  assert.equal(manifestRes.ok, true);

  const effectiveProtected = getEffectiveProtectedPaths(manifestRes.value);
  assert.deepEqual(effectiveProtected, [
    ...DEFAULT_PROTECTED_PATHS,
    "docs/notes/progress.md",
    "CHANGELOG.md",
  ]);
  assert.deepEqual(manifestRes.value.protectedPaths, DEFAULT_PROTECTED_PATHS);
  assert.notEqual(effectiveProtected, manifestRes.value.protectedPaths);

  // Wave planner must statically reject a worker claiming docs/notes/** or docs/notes/progress.md
  const blockedPlan = validateWavePlan(
    {
      mode: "waves",
      rationale: "Attempt to claim handoff-log subtree.",
      waves: [
        {
          index: 1,
          name: "docs-update",
          kind: "foundation",
          tasks: [
            {
              id: "edit-notes",
              title: "Edit notes",
              instructions: "Update notes.",
              ownedPaths: ["docs/notes/**", "CHANGELOG.md"],
            },
          ],
        },
      ],
    },
    { protectedPaths: effectiveProtected }
  );
  assert.equal(blockedPlan.ok, false);
  assert.equal(blockedPlan.code, "SCHEMA_VIOLATION");
  assert.ok(
    blockedPlan.errors.some(
      (e) =>
        e.path === "$.waves[0].tasks[0].ownedPaths[0]" &&
        e.message.includes("docs/notes/progress.md")
    )
  );
  assert.ok(
    blockedPlan.errors.some(
      (e) =>
        e.path === "$.waves[0].tasks[0].ownedPaths[1]" &&
        e.message.includes("CHANGELOG.md")
    )
  );

  // Unrelated paths in the same directory remain allowed when only the hook target is protected
  const allowedPlan = validateWavePlan(
    {
      mode: "waves",
      rationale: "Update unrelated doc and code.",
      waves: [
        {
          index: 1,
          name: "safe-edit",
          kind: "foundation",
          tasks: [
            {
              id: "edit-safe",
              title: "Safe edit",
              instructions: "Update unrelated files.",
              ownedPaths: ["docs/notes/other.md", "src/core/validators.mjs"],
            },
          ],
        },
      ],
    },
    { protectedPaths: effectiveProtected }
  );
  assert.equal(allowedPlan.ok, true, JSON.stringify(allowedPlan.errors));
});

test("validateManifest, validateLocalConfig, resolveConfig, resolveRoleModelEffort, and guild.local.example.json support artificerFix and minFilesForWaves", () => {
  // 1. Validate guild.local.example.json directly against validateLocalConfig
  const exampleRaw = JSON.parse(
    fs.readFileSync(path.join(ROOT, "guild.local.example.json"), "utf8")
  );
  const exampleRes = validateLocalConfig(exampleRaw, { fromFile: true });
  assert.equal(exampleRes.ok, true, JSON.stringify(exampleRes.errors));
  assert.equal(exampleRes.value.artificerParallel.minFilesForWaves, 4);
  assert.deepEqual(exampleRes.value.roleOverrides.artificerFix, { model: null, effort: "low" });

  // 2. minFilesForWaves accepts null, 0, and positive integers in both manifest and local config
  for (const validThreshold of [null, 0, 4]) {
    const mRes = validateManifest(
      minimalManifest({ artificerParallel: { minFilesForWaves: validThreshold } })
    );
    assert.equal(mRes.ok, true, `manifest minFilesForWaves=${String(validThreshold)}`);
    assert.equal(mRes.value.artificerParallel.minFilesForWaves, validThreshold);

    const lRes = validateLocalConfig({
      schemaVersion: 1,
      artificerParallel: { minFilesForWaves: validThreshold },
    });
    assert.equal(lRes.ok, true, `local minFilesForWaves=${String(validThreshold)}`);
    assert.equal(lRes.value.artificerParallel.minFilesForWaves, validThreshold);
  }

  // 3. minFilesForWaves rejects negative, float, string, boolean
  for (const invalidThreshold of [-1, 1.5, "4", true]) {
    const mBad = validateManifest(
      minimalManifest({ artificerParallel: { minFilesForWaves: invalidThreshold } })
    );
    assert.equal(mBad.ok, false);
    assert.equal(mBad.code, "SCHEMA_VIOLATION");
    assert.ok(mBad.errors.some((e) => e.path === "$.artificerParallel.minFilesForWaves"));

    const lBad = validateLocalConfig({
      schemaVersion: 1,
      artificerParallel: { minFilesForWaves: invalidThreshold },
    });
    assert.equal(lBad.ok, false);
    assert.equal(lBad.code, "SCHEMA_VIOLATION");
    assert.ok(lBad.errors.some((e) => e.path === "$.artificerParallel.minFilesForWaves"));
  }

  // 4. roleOverrides.artificerFix validation
  const fixValid = validateLocalConfig({
    schemaVersion: 1,
    roleOverrides: {
      artificerFix: { model: "fix-fast", effort: "low" },
      artificer: { model: null, effort: null },
    },
  });
  assert.equal(fixValid.ok, true, JSON.stringify(fixValid.errors));
  assert.deepEqual(fixValid.value.roleOverrides.artificerFix, {
    model: "fix-fast",
    effort: "low",
  });

  const fixInvalid = validateLocalConfig({
    schemaVersion: 1,
    roleOverrides: {
      artificerFix: { model: "", extraKey: "nope" },
    },
  });
  assert.equal(fixInvalid.ok, false);
  const fixErrPaths = new Set(fixInvalid.errors.map((e) => e.path));
  assert.ok(fixErrPaths.has("$.roleOverrides.artificerFix.model"));
  assert.ok(fixErrPaths.has("$.roleOverrides.artificerFix.extraKey"));

  // 5. resolveConfig merging minFilesForWaves (0 in local overrides positive manifest; null inherits)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "guild-fix-cfg-"));
  try {
    const reposDir = path.join(tmpDir, "repos");
    fs.mkdirSync(reposDir, { recursive: true });
    fs.writeFileSync(
      path.join(reposDir, "demo.json"),
      JSON.stringify(
        minimalManifest({
          name: "demo",
          artificerParallel: { enabled: true, maxWorkers: 2, minFilesForWaves: 5 },
        })
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(tmpDir, "guild.local.json"),
      JSON.stringify({
        schemaVersion: 1,
        model: "base-model",
        effort: "medium",
        artificerParallel: { minFilesForWaves: 0 },
        roleOverrides: {
          artificer: { model: "artificer-main", effort: "high" },
          artificerFix: { model: "fix-fast", effort: "low" },
        },
      }),
      "utf8"
    );

    const resolvedZero = resolveConfig({ guildRoot: tmpDir, repoArg: "demo" });
    assert.equal(resolvedZero.effective.artificerParallel.minFilesForWaves, 0);

    // Null in localConfig inherits manifest minFilesForWaves (5)
    fs.writeFileSync(
      path.join(tmpDir, "guild.local.json"),
      JSON.stringify({
        schemaVersion: 1,
        model: "base-model",
        effort: "medium",
        artificerParallel: { minFilesForWaves: null },
        roleOverrides: {
          artificer: { model: "artificer-main", effort: "high" },
          artificerFix: { model: "fix-fast", effort: "low" },
        },
      }),
      "utf8"
    );
    const resolvedInherit = resolveConfig({ guildRoot: tmpDir, repoArg: "demo" });
    assert.equal(resolvedInherit.effective.artificerParallel.minFilesForWaves, 5);

    // 6. resolveRoleModelEffort precedence for profile: "fix"
    const stateNoCli = {
      model: resolvedInherit.effective.model,
      effort: resolvedInherit.effective.effort,
      cliModel: null,
      cliEffort: null,
    };
    assert.deepEqual(
      resolveRoleModelEffort({
        role: "artificer",
        profile: "fix",
        state: stateNoCli,
        localConfig: resolvedInherit.localConfig,
      }),
      { model: "fix-fast", effort: "low" }
    );

    // CLI --model / --effort takes precedence over roleOverrides.artificerFix
    assert.deepEqual(
      resolveRoleModelEffort({
        role: "artificer",
        profile: "fix",
        state: { ...stateNoCli, cliModel: "cli-strong", cliEffort: "max" },
        localConfig: resolvedInherit.localConfig,
      }),
      { model: "cli-strong", effort: "max" }
    );

    // Fallback: artificerFix unset -> artificer -> base
    assert.deepEqual(
      resolveRoleModelEffort({
        role: "artificer",
        profile: "fix",
        state: stateNoCli,
        localConfig: {
          model: "base-model",
          effort: "medium",
          roleOverrides: {
            artificer: { model: "artificer-main", effort: "high" },
          },
        },
      }),
      { model: "artificer-main", effort: "high" }
    );

    assert.deepEqual(
      resolveRoleModelEffort({
        role: "artificer",
        profile: "fix",
        state: stateNoCli,
        localConfig: {
          model: "base-model",
          effort: "medium",
          roleOverrides: {},
        },
      }),
      { model: "base-model", effort: "medium" }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateWavePlan validates optional specSections in lockstep with schemas/wave-plan.schema.json", () => {
  const wavePlanSchema = JSON.parse(
    fs.readFileSync(path.join(ROOT, "schemas", "wave-plan.schema.json"), "utf8")
  );
  const taskProps = wavePlanSchema.properties.waves.items.properties.tasks.items.properties;
  assert.deepEqual(taskProps.specSections, {
    type: "array",
    items: {
      type: "string",
      minLength: 1,
    },
  });
  assert.deepEqual(
    wavePlanSchema.properties.waves.items.properties.tasks.items.required,
    ["id", "title", "instructions", "ownedPaths"]
  );

  // Valid plan with specSections trimmed & deduplicated case-insensitively, plus task omitting specSections
  const valid = validateWavePlan({
    mode: "waves",
    rationale: "Scoped tasks",
    waves: [
      {
        index: 1,
        name: "parallel-work",
        kind: "parallel",
        tasks: [
          {
            id: "task-a",
            title: "Task A",
            instructions: "Do A",
            ownedPaths: ["src/a.mjs"],
            specSections: ["  Component A  ", "component a", "Shared Helpers"],
          },
          {
            id: "task-b",
            title: "Task B",
            instructions: "Do B",
            ownedPaths: ["src/b.mjs"],
          },
        ],
      },
    ],
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.deepEqual(valid.value.waves[0].tasks[0].specSections, [
    "Component A",
    "Shared Helpers",
  ]);
  assert.equal(Object.hasOwn(valid.value.waves[0].tasks[1], "specSections"), false);

  // Reject non-array or empty/non-string items in specSections
  const badPlan = validateWavePlan({
    mode: "waves",
    rationale: "Invalid specSections",
    waves: [
      {
        index: 1,
        name: "parallel-work",
        kind: "parallel",
        tasks: [
          {
            id: "bad-a",
            title: "Bad A",
            instructions: "Do A",
            ownedPaths: ["src/a.mjs"],
            specSections: "not-an-array",
          },
          {
            id: "bad-b",
            title: "Bad B",
            instructions: "Do B",
            ownedPaths: ["src/b.mjs"],
            specSections: ["Valid", "   ", 42],
          },
        ],
      },
    ],
  });
  assert.equal(badPlan.ok, false);
  assert.equal(badPlan.code, "SCHEMA_VIOLATION");
  const errPaths = new Set(badPlan.errors.map((e) => e.path));
  assert.ok(errPaths.has("$.waves[0].tasks[0].specSections"));
  assert.ok(errPaths.has("$.waves[0].tasks[1].specSections[1]"));
  assert.ok(errPaths.has("$.waves[0].tasks[1].specSections[2]"));
});

test("extractSpecSections extracts scoped sections, merges parent/child spans, handles duplicates/mismatches, and ignores fences/comments/preamble frontmatter", () => {
  const sampleSpec = [
    "---",
    "title: Frontmatter Should Be Ignored",
    "# fake heading inside yaml frontmatter",
    "---",
    "",
    "# Issue #27: Scoped Extraction",
    "",
    "## 1. Component A",
    "Body of Component A.",
    "",
    "### Sub A1",
    "Details of Sub A1.",
    "",
    "```md",
    "## Component A",
    "# Fake Fenced Heading",
    "```",
    "",
    "~~~text",
    "## Fake Tilde Heading",
    "~~~",
    "",
    "<!--",
    "## Commented Heading",
    "-->",
    "",
    "---",
    "key: value after horizontal rule must NOT be swallowed as frontmatter",
    "---",
    "",
    "## 2. Component B",
    "Body of Component B.",
    "",
    "### Repeated Notes",
    "First repeated notes block.",
    "",
    "## 3. Component C",
    "Body of Component C.",
    "",
    "### Repeated Notes",
    "Second repeated notes block.",
  ].join("\n");

  // 1. Exact/numbered/case-insensitive/leading-# normalization + parent/child dedup
  const parentAndChild = extractSpecSections(sampleSpec, ["## component a", "Sub A1"]);
  assert.equal(parentAndChild.fallbackToFull, false);
  assert.deepEqual(parentAndChild.matched, ["## component a", "Sub A1"]);
  assert.deepEqual(parentAndChild.unmatched, []);
  assert.ok(parentAndChild.text.includes("# Issue #27: Scoped Extraction"));
  assert.ok(parentAndChild.text.includes("Body of Component A."));
  assert.ok(parentAndChild.text.includes("Details of Sub A1."));
  // Horizontal rule + key: value after Component A stays inside Component A and does NOT swallow Component B
  assert.ok(parentAndChild.text.includes("key: value after horizontal rule"));
  assert.equal(parentAndChild.text.includes("Body of Component B."), false);
  // Sub A1 emitted only once (no duplicate lines)
  assert.equal(parentAndChild.text.split("Details of Sub A1.").length - 1, 1);

  // Verify fenced, commented, and frontmatter headings were ignored in allHeadings
  const allTitles = parentAndChild.allHeadings.map((h) => h.title);
  assert.ok(allTitles.includes("1. Component A"));
  assert.ok(allTitles.includes("2. Component B"));
  assert.equal(allTitles.includes("Fake Fenced Heading"), false);
  assert.equal(allTitles.includes("Fake Tilde Heading"), false);
  assert.equal(allTitles.includes("Commented Heading"), false);

  // 2. Duplicate heading titles collect ALL matching spans
  const dupRes = extractSpecSections(sampleSpec, ["Repeated Notes"]);
  assert.equal(dupRes.fallbackToFull, false);
  assert.deepEqual(dupRes.matched, ["Repeated Notes"]);
  assert.ok(dupRes.text.includes("First repeated notes block."));
  assert.ok(dupRes.text.includes("Second repeated notes block."));
  assert.equal(dupRes.text.includes("Body of Component A."), false);

  // 3. Partial mismatch populates unmatched while returning matched spans
  const partial = extractSpecSections(sampleSpec, ["Component B", "Nonexistent Heading"]);
  assert.equal(partial.fallbackToFull, false);
  assert.deepEqual(partial.matched, ["Component B"]);
  assert.deepEqual(partial.unmatched, ["Nonexistent Heading"]);
  assert.ok(partial.text.includes("Body of Component B."));
  assert.equal(partial.text.includes("Body of Component C."), false);

  // 4. Safe fallback to full spec when omitted, empty, or completely unmatched
  const omitted = extractSpecSections(sampleSpec, undefined);
  assert.equal(omitted.fallbackToFull, true);
  assert.equal(omitted.text, sampleSpec);

  const empty = extractSpecSections(sampleSpec, []);
  assert.equal(empty.fallbackToFull, true);
  assert.equal(empty.text, sampleSpec);

  const unmatched = extractSpecSections(sampleSpec, ["Does Not Exist"]);
  assert.equal(unmatched.fallbackToFull, true);
  assert.deepEqual(unmatched.matched, []);
  assert.deepEqual(unmatched.unmatched, ["Does Not Exist"]);
  assert.equal(unmatched.text, sampleSpec);
});

test("estimateSpecTargetFiles scans non-excluded sections, filters noise/globs/URLs/quest artifacts, and returns [] on prose-only specs", () => {
  const richSpec = [
    "+++",
    'title = "TOML frontmatter"',
    'ignored = "src/from-frontmatter.mjs"',
    "+++",
    "",
    "# Feature Spec",
    "",
    "## Design",
    "Update `src/core/validators.mjs`, `./test/validators.test.mjs`, and `README.md`.",
    "Also touch `guild.local.example.json` and prompts/roles/artificer-fix.md.",
    "Ignore JS properties like `timeoutsSec.gauntlet` and `roleOverrides.artificerFix`.",
    "Ignore URLs https://github.com/org/repo/blob/main/src/url-only.mjs and `https://example.com/a.js`.",
    "Ignore globs/templates `repos/<slug>.json`, `prompts/roles/*`, `logs/prompt-artificer-*.md`.",
    "Ignore quest/local paths `quests/demo/issue-1/spec.md`, `logs/spec-ref.md`, `artifacts/report.json`, `.git/config`.",
    "Ignore bare quest files `spec.md`, `spec.draft.md`, `design.md`, `context-pack.md`, `state.json`, `events.jsonl`, `guild.local.json`.",
    "",
    "```js",
    "// Fenced code path must be ignored: src/fenced-only.mjs",
    "```",
    "",
    "<!-- HTML comment path must be ignored: src/comment-only.mjs -->",
    "",
    "## Changes",
    "Add src\\core\\helper.mjs.",
    "",
    "## Live Codebase Audit",
    "Inspected `src/audit-only.mjs`.",
    "",
    "### Audit Subsection",
    "Also checked `src/audit-sub.mjs`.",
    "",
    "## Out of Scope",
    "Do not edit `src/out-of-scope.mjs` or `package.json`.",
    "",
    "### Explicitly Out of Scope",
    "Do not edit `src/explicitly-out.mjs`.",
    "",
    "## Non-Goals",
    "Skip `src/non-goal.mjs`.",
    "",
    "## Open Human Decisions",
    "Maybe `src/open-decision.mjs`.",
    "",
    "## Alternatives Considered",
    "Considered `src/alternative.mjs`.",
    "",
    "## Post-PR DM Checklist",
    "- [ ] Inspect `src/checklist-only.mjs`.",
  ].join("\n");

  const files = estimateSpecTargetFiles(richSpec);
  assert.deepEqual(files, [
    "README.md",
    "guild.local.example.json",
    "prompts/roles/artificer-fix.md",
    "src/core/helper.mjs",
    "src/core/validators.mjs",
    "test/validators.test.mjs",
  ]);

  // Prose-only spec returns empty array
  const proseOnly = "# Simple Goal\n\nImprove clarity and reduce latency across the system.\n";
  assert.deepEqual(estimateSpecTargetFiles(proseOnly), []);
});

test("validateManifest validates and normalizes worktree and dockerCompose configuration", () => {
  assert.deepEqual(ALLOWED_WORKTREE_CLEANUP_MODES, ["pr_opened", "terminal", "manual"]);
  assert.deepEqual(ALLOWED_GIT_WORKTREE_MOUNT_MODES, ["auto", "mount", "off"]);
  assert.deepEqual(ALLOWED_COMPOSE_PROJECT_PLACEHOLDERS, [
    "repo_slug",
    "slot",
    "issue_number",
    "quest_hash",
  ]);
  assert.deepEqual(ALLOWED_COMPOSE_ENV_PLACEHOLDERS, [
    "slot",
    "compose_project",
    "quest_id",
    "repo_slug",
  ]);
  assert.deepEqual(RESERVED_COMPOSE_ENV_KEYS, [
    "COMPOSE_PROJECT_NAME",
    "GUILD_WORKTREE_SLOT",
    "GUILD_QUEST_ID",
    "GUILD_WORKTREE_PATH",
  ]);

  // Defaults injected when worktree is omitted
  const defaultRes = validateManifest(minimalManifest());
  assert.equal(defaultRes.ok, true);
  assert.deepEqual(defaultRes.value.worktree, DEFAULT_WORKTREE_CONFIG);

  // Full valid worktree + dockerCompose config
  const fullRes = validateManifest(
    minimalManifest({
      worktree: {
        enabled: true,
        cleanupOn: "terminal",
        maxSlots: 8,
        dockerCompose: {
          enabled: true,
          files: ["./compose/base.yml", "compose\\test.yml"],
          projectNameTemplate: "{repo_slug}-i{issue_number}-q{slot}-{quest_hash}",
          portOffsetStep: 50,
          portEnvVars: { POSTGRES_PORT: 5432, API_PORT: 4000 },
          servicePorts: {
            db: [{ baseHostPort: 5432, containerPort: 5432 }],
            api: [{ baseHostPort: 4000, containerPort: 4000, protocol: "udp", hostIp: "::1" }],
          },
          env: {
            MIX_ENV: "test",
            TAG: "{repo_slug}-{compose_project}-{slot}-{quest_id}",
          },
          overrideFile: "compose/custom-override.yml",
          gitWorktreeMount: {
            mode: "mount",
            services: ["api"],
            containerRepoPath: "/workspace/",
            containerGitDir: "/guild-git/",
          },
          startupCmd: ["docker", "compose", "up", "-d", "db"],
          teardownOnCleanup: false,
        },
      },
    })
  );
  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.value.worktree.enabled, true);
  assert.equal(fullRes.value.worktree.cleanupOn, "terminal");
  assert.equal(fullRes.value.worktree.maxSlots, 8);
  assert.deepEqual(fullRes.value.worktree.dockerCompose.files, [
    "compose/base.yml",
    "compose/test.yml",
  ]);
  assert.equal(fullRes.value.worktree.dockerCompose.servicePorts.db[0].hostIp, "127.0.0.1");
  assert.equal(fullRes.value.worktree.dockerCompose.servicePorts.db[0].protocol, "tcp");
  assert.equal(fullRes.value.worktree.dockerCompose.servicePorts.api[0].hostIp, "::1");
  assert.equal(fullRes.value.worktree.dockerCompose.gitWorktreeMount.containerRepoPath, "/workspace");
  assert.equal(fullRes.value.worktree.dockerCompose.gitWorktreeMount.containerGitDir, "/guild-git");

  // getEffectiveProtectedPaths includes overrideFile and dockerCompose.files
  const effProtected = getEffectiveProtectedPaths(fullRes.value);
  assert.ok(effProtected.includes("compose/custom-override.yml"));
  assert.ok(effProtected.includes("compose/base.yml"));
  assert.ok(effProtected.includes("compose/test.yml"));

  // Invalid configurations rejected with SCHEMA_VIOLATION
  const invalidRes = validateManifest(
    minimalManifest({
      worktree: {
        enabled: "yes",
        cleanupOn: "never",
        maxSlots: 99,
        extraWtKey: true,
        dockerCompose: {
          enabled: true,
          unknownDcKey: 1,
          files: ["../outside.yml", "C:/abs.yml", ".git/config"],
          projectNameTemplate: "{repo_slug}-{bad_token}-{unclosed",
          portOffsetStep: 0,
          portEnvVars: {
            COMPOSE_PROJECT_NAME: 5432,
            BAD_PORT_ZERO: 0,
            BAD_PORT_HIGH: 65536,
          },
          servicePorts: {
            db: [
              { baseHostPort: 5432, containerPort: 5432, hostIp: "[::1]", extraPortKey: 1 },
              { baseHostPort: 0, containerPort: 70000, hostIp: "127.0.0.1:5432", protocol: "icmp" },
            ],
          },
          env: {
            GUILD_QUEST_ID: "reserved",
            BAD_PORT_HIGH: "collides",
            CUSTOM: "{unknown_placeholder}",
          },
          overrideFile: "../escape.yml",
          gitWorktreeMount: {
            mode: "mount",
            services: [],
            containerRepoPath: "relative/app",
            containerGitDir: "/app",
          },
          startupCmd: [],
          teardownOnCleanup: "true",
        },
      },
    })
  );
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.code, "SCHEMA_VIOLATION");
  const errPaths = new Set(invalidRes.errors.map((e) => e.path));
  assert.ok(errPaths.has("$.worktree.enabled"));
  assert.ok(errPaths.has("$.worktree.cleanupOn"));
  assert.ok(errPaths.has("$.worktree.maxSlots"));
  assert.ok(errPaths.has("$.worktree.extraWtKey"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.unknownDcKey"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.files[0]"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.files[1]"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.files[2]"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.projectNameTemplate"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.portOffsetStep"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.portEnvVars.COMPOSE_PROJECT_NAME"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.portEnvVars.BAD_PORT_ZERO"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.portEnvVars.BAD_PORT_HIGH"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.servicePorts.db[0].hostIp"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.servicePorts.db[0].extraPortKey"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.servicePorts.db[1].baseHostPort"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.servicePorts.db[1].containerPort"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.servicePorts.db[1].hostIp"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.servicePorts.db[1].protocol"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.env.GUILD_QUEST_ID"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.env.BAD_PORT_HIGH"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.env.CUSTOM"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.overrideFile"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.gitWorktreeMount.services"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.gitWorktreeMount.containerRepoPath"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.startupCmd"));
  assert.ok(errPaths.has("$.worktree.dockerCompose.teardownOnCleanup"));
});

test("validateLocalConfig supports symmetric global and per-repo worktree settings and rejects unknown keys", () => {
  const valid = validateLocalConfig({
    schemaVersion: 1,
    worktree: {
      enabled: true,
      rootDir: "../shared-wt",
      cleanupOn: "terminal",
      maxSlots: 12,
    },
    repos: {
      "ticket-rush": {
        repoPath: "D:/Codes/ticket-rush",
        worktree: {
          enabled: false,
          rootDir: null,
          cleanupOn: "manual",
          maxSlots: 4,
        },
      },
    },
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.value.worktree, {
    enabled: true,
    rootDir: "../shared-wt",
    cleanupOn: "terminal",
    maxSlots: 12,
  });
  assert.deepEqual(valid.value.repos["ticket-rush"].worktree, {
    enabled: false,
    rootDir: null,
    cleanupOn: "manual",
    maxSlots: 4,
  });

  const invalid = validateLocalConfig({
    schemaVersion: 1,
    worktree: { enabled: "nope", maxSlots: 0, extra: true },
    repos: {
      demo: {
        worktree: { cleanupOn: "invalid", maxSlots: 65, badKey: 1 },
      },
    },
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "SCHEMA_VIOLATION");
  const paths = new Set(invalid.errors.map((e) => e.path));
  assert.ok(paths.has("$.worktree.enabled"));
  assert.ok(paths.has("$.worktree.maxSlots"));
  assert.ok(paths.has("$.worktree.extra"));
  assert.ok(paths.has("$.repos.demo.worktree.cleanupOn"));
  assert.ok(paths.has("$.repos.demo.worktree.maxSlots"));
  assert.ok(paths.has("$.repos.demo.worktree.badKey"));
});

test("goldfishConcurrency constants, helper bounds, manifest validation, and local config validation", () => {
  assert.equal(DEFAULT_GOLDFISH_CONCURRENCY, 1);
  assert.equal(MAX_GOLDFISH_CONCURRENCY, 4);

  for (const validVal of [1, 2, 3, 4]) {
    assert.equal(isValidGoldfishConcurrency(validVal), true);
  }
  for (const invalidVal of [0, -1, 5, 1.5, Number.NaN, null, undefined, "2", true]) {
    assert.equal(isValidGoldfishConcurrency(invalidVal), false);
  }

  // Manifest defaults to 1 and accepts 1..4
  const defaultManifest = validateManifest(minimalManifest());
  assert.equal(defaultManifest.ok, true);
  assert.equal(defaultManifest.value.goldfishConcurrency, 1);

  for (const n of [1, 2, 3, 4]) {
    const okManifest = validateManifest(minimalManifest({ goldfishConcurrency: n }));
    assert.equal(okManifest.ok, true);
    assert.equal(okManifest.value.goldfishConcurrency, n);
  }

  for (const badVal of [0, 5, 1.5, "2", null]) {
    const badManifest = validateManifest(minimalManifest({ goldfishConcurrency: badVal }));
    assert.equal(badManifest.ok, false);
    assert.equal(badManifest.code, "SCHEMA_VIOLATION");
    assert.deepEqual(badManifest.errors, [
      { path: "$.goldfishConcurrency", message: "must be an integer between 1 and 4" },
    ]);
  }

  // Local config omits key when absent, accepts null and 1..4, rejects invalid values
  const absentLocal = validateLocalConfig({}, { fromFile: false });
  assert.equal(absentLocal.ok, true);
  assert.equal(Object.hasOwn(absentLocal.value, "goldfishConcurrency"), false);

  const nullLocal = validateLocalConfig({ schemaVersion: 1, goldfishConcurrency: null });
  assert.equal(nullLocal.ok, true);
  assert.equal(nullLocal.value.goldfishConcurrency, null);

  for (const n of [1, 2, 3, 4]) {
    const okLocal = validateLocalConfig({ schemaVersion: 1, goldfishConcurrency: n });
    assert.equal(okLocal.ok, true);
    assert.equal(okLocal.value.goldfishConcurrency, n);
  }

  for (const badVal of [0, 5, "2", true, 2.5]) {
    const badLocal = validateLocalConfig({ schemaVersion: 1, goldfishConcurrency: badVal });
    assert.equal(badLocal.ok, false);
    assert.equal(badLocal.code, "SCHEMA_VIOLATION");
    assert.deepEqual(badLocal.errors, [
      { path: "$.goldfishConcurrency", message: "must be an integer between 1 and 4 or null" },
    ]);
  }
});

test("validateLocalConfig validates defaultAdapter against SUPPORTED_ADAPTERS", () => {
  assert.deepEqual(SUPPORTED_ADAPTERS, ["agy", "claude", "codex", "gemini", "mock"]);

  for (const adapter of SUPPORTED_ADAPTERS) {
    const res = validateLocalConfig({ schemaVersion: 1, defaultAdapter: adapter });
    assert.equal(res.ok, true, `Expected defaultAdapter="${adapter}" to be valid`);
    assert.equal(res.value.defaultAdapter, adapter);
  }

  const invalid = validateLocalConfig({ schemaVersion: 1, defaultAdapter: "unknown-cli" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "SCHEMA_VIOLATION");
  assert.ok(invalid.errors.some((e) => e.path === "$.defaultAdapter"));
});

test("artificerSandbox defaults, portable manifest validation, and workstation local validation", () => {
  assert.equal(DEFAULT_ARTIFICER_SANDBOX.enabled, false);
  assert.equal(DEFAULT_ARTIFICER_SANDBOX.user, "auto");
  assert.equal(DEFAULT_ARTIFICER_SANDBOX.containerRepoPath, "/workspace");
  assert.equal(DEFAULT_ARTIFICER_SANDBOX.containerPromptDir, "/guild-prompt");
  assert.equal(DEFAULT_ARTIFICER_SANDBOX.pidsLimit, 256);
  assert.equal(DEFAULT_ARTIFICER_SANDBOX.dropCapabilities, true);
  assert.ok(RESERVED_SANDBOX_ENV_KEYS.includes("GH_TOKEN"));
  assert.ok(RESERVED_SANDBOX_ENV_KEYS.includes("GIT_SSH_COMMAND"));
  assert.ok(RESERVED_SANDBOX_ENV_KEYS.includes("PATH"));
  assert.ok(RESERVED_SANDBOX_ENV_KEYS.includes("DOCKER_HOST"));
  assert.equal(isValidContainerPosixPath("/workspace"), true);
  assert.equal(hasPosixPathOverlap("/workspace", "/workspace/sub"), true);
  assert.equal(hasPosixPathOverlap("/workspace/sub", "/workspace"), true);
  assert.equal(hasPosixPathOverlap("/workspace", "/guild-prompt"), false);

  // Valid portable manifest config
  const validManifest = validateManifest(
    minimalManifest({
      artificerSandbox: {
        enabled: true,
        image: "ghcr.io/org/agy-sandbox:1.0",
        containerRepoPath: "/repo/",
        containerPromptDir: "/prompts/",
        network: "none",
        user: "1000:1000",
        cpus: 2.5,
        memory: "4g",
        pidsLimit: 512,
        readOnlyRootfs: true,
        dropCapabilities: true,
        disableAdapterInnerSandbox: true,
        env: { HOME: "/tmp/custom", NODE_ENV: "test" },
      },
    })
  );
  assert.equal(validManifest.ok, true, JSON.stringify(validManifest.errors));
  assert.equal(validManifest.value.artificerSandbox.containerRepoPath, "/repo");
  assert.equal(validManifest.value.artificerSandbox.containerPromptDir, "/prompts");
  assert.equal(validManifest.value.artificerSandbox.env.HOME, "/tmp/custom");

  // Portable manifest rejects mounts, passthroughEnv, unknown keys, reserved env (case-insensitively), and overlaps
  const invalidManifest = validateManifest(
    minimalManifest({
      artificerSandbox: {
        enabled: "yes",
        image: "-bad image",
        containerRepoPath: "/workspace",
        containerPromptDir: "/workspace/prompts",
        network: "-badnet",
        user: "-baduser",
        cpus: 0,
        memory: "0m",
        pidsLimit: 4,
        mounts: [{ source: "/etc", target: "/host-etc" }],
        passthroughEnv: ["AWS_SECRET_ACCESS_KEY"],
        unknownField: 123,
        env: {
          gh_token: "leak",
          git_ssh_command: "override",
          path: "/evil",
          docker_host: "tcp://evil",
        },
      },
    })
  );
  assert.equal(invalidManifest.ok, false);
  assert.equal(invalidManifest.code, "SCHEMA_VIOLATION");
  const errPaths = new Set(invalidManifest.errors.map((e) => e.path));
  assert.ok(errPaths.has("$.artificerSandbox.enabled"));
  assert.ok(errPaths.has("$.artificerSandbox.image"));
  assert.ok(errPaths.has("$.artificerSandbox.containerPromptDir"));
  assert.ok(errPaths.has("$.artificerSandbox.network"));
  assert.ok(errPaths.has("$.artificerSandbox.user"));
  assert.ok(errPaths.has("$.artificerSandbox.cpus"));
  assert.ok(errPaths.has("$.artificerSandbox.memory"));
  assert.ok(errPaths.has("$.artificerSandbox.pidsLimit"));
  assert.ok(errPaths.has("$.artificerSandbox.mounts"));
  assert.ok(errPaths.has("$.artificerSandbox.passthroughEnv"));
  assert.ok(errPaths.has("$.artificerSandbox.unknownField"));
  assert.ok(errPaths.has("$.artificerSandbox.env.gh_token"));
  assert.ok(errPaths.has("$.artificerSandbox.env.git_ssh_command"));
  assert.ok(errPaths.has("$.artificerSandbox.env.path"));
  assert.ok(errPaths.has("$.artificerSandbox.env.docker_host"));

  // Valid workstation-local config with mounts, passthroughEnv, per-repo overrides, and containerBinaryPath
  const validLocal = validateLocalConfig({
    schemaVersion: 1,
    adapters: {
      agy: {
        binaryPath: "C:\\Tools\\agy.exe",
        containerBinaryPath: "/usr/local/bin/agy",
      },
    },
    artificerSandbox: {
      enabled: true,
      image: "local/agy:latest",
      passthroughEnv: ["OPENAI_API_KEY"],
      mounts: [{ source: "./auth", target: "/tmp/auth" }],
    },
    repos: {
      demo: {
        repoPath: "/repos/demo",
        artificerSandbox: {
          enabled: false,
          mounts: [{ source: "/opt/demo-auth", target: "/opt/auth", readonly: false }],
        },
      },
    },
  });
  assert.equal(validLocal.ok, true, JSON.stringify(validLocal.errors));
  assert.equal(validLocal.value.adapters.agy.containerBinaryPath, "/usr/local/bin/agy");
  assert.equal(validLocal.value.artificerSandbox.mounts[0].readonly, true);
  assert.equal(validLocal.value.repos.demo.artificerSandbox.mounts[0].readonly, false);

  // Invalid workstation-local containerBinaryPath, reserved passthroughEnv, and overlapping mounts
  const invalidLocal = validateLocalConfig({
    schemaVersion: 1,
    adapters: {
      agy: { containerBinaryPath: "C:\\Tools\\agy.exe" },
    },
    artificerSandbox: {
      passthroughEnv: ["GH_TOKEN", "docker_host"],
      mounts: [
        { source: "/a,b", target: "/" },
        { source: "/valid", target: "/opt/a" },
        { source: "/valid2", target: "/opt/a/nested" },
      ],
    },
  });
  assert.equal(invalidLocal.ok, false);
  const localErrPaths = new Set(invalidLocal.errors.map((e) => e.path));
  assert.ok(localErrPaths.has("$.adapters.agy.containerBinaryPath"));
  assert.ok(localErrPaths.has("$.artificerSandbox.passthroughEnv[0]"));
  assert.ok(localErrPaths.has("$.artificerSandbox.passthroughEnv[1]"));
  assert.ok(localErrPaths.has("$.artificerSandbox.mounts[0].source"));
  assert.ok(localErrPaths.has("$.artificerSandbox.mounts[0].target"));
  assert.ok(localErrPaths.has("$.artificerSandbox.mounts[2].target"));
});
