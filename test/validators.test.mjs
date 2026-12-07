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
  extractFirstH1Heading,
  findUnresolvedCheckpoints,
  sanitizeMarkdownArtifact,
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
    illusionist: 3,
    gauntlet: 3,
    paladin: 2,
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
