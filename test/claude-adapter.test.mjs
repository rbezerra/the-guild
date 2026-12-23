import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyClaudeFailure,
  createClaudeAdapter,
  parseClaudeJsonEnvelope,
} from "../src/adapters/claude.mjs";
import { getAdapter } from "../src/adapters/index.mjs";
import {
  buildAgentEnv,
  createAdapterExec,
  ensureRuntimeDirs,
} from "../src/core/process.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.join(__dirname, "fixtures", "claude-envelope.fixtures.json");
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf8"));

function makeTempDir(prefix = "guild-claude-adapter-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("claude.requiredEnvVars omits BEDROCK, includes Vertex GOOGLE_APPLICATION_CREDENTIALS, and isolates SCM via buildAgentEnv", () => {
  const adapter = getAdapter("claude");
  assert.equal(adapter.name, "claude");
  const reqEnv = adapter.requiredEnvVars();

  assert.equal(reqEnv.passthrough.includes("CLAUDE_CODE_USE_BEDROCK"), false);
  assert.ok(reqEnv.passthrough.includes("CLAUDE_CONFIG_DIR"));
  assert.ok(reqEnv.passthrough.includes("ANTHROPIC_BASE_URL"));
  assert.ok(reqEnv.passthrough.includes("CLAUDE_CODE_USE_VERTEX"));
  assert.ok(reqEnv.passthrough.includes("GOOGLE_APPLICATION_CREDENTIALS"));
  assert.deepEqual(reqEnv.secret, [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ]);

  const tmp = makeTempDir();
  try {
    const runtimeDirs = ensureRuntimeDirs(tmp);
    const { env, secretValues } = buildAgentEnv({
      baseEnv: {
        PATH: process.env.PATH || "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-testkey1234567890abcdef",
        GOOGLE_APPLICATION_CREDENTIALS: "/creds/vertex.json",
        CLAUDE_CODE_USE_BEDROCK: "1",
        GH_TOKEN: "ghp_hostSecretToken1234567890abc",
      },
      requiredEnvVars: reqEnv,
      runtimeDirs,
    });

    assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-testkey1234567890abcdef");
    assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, "/creds/vertex.json");
    assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GH_CONFIG_DIR, runtimeDirs.emptyGhConfig);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.ok(secretValues.includes("sk-ant-testkey1234567890abcdef"));
    assert.ok(secretValues.includes("ghp_hostSecretToken1234567890abc"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude.probe resolves binary precedence (localConfig -> PATH -> fallbacks) and handles --version failures", async () => {
  // 1. Explicit binaryPath
  const configured = createClaudeAdapter(
    { adapters: { claude: { binaryPath: "/opt/bin/claude" } } },
    { platform: "linux", env: { ANTHROPIC_API_KEY: "sk-ant-123456789012345678" } }
  );
  const p1 = await configured.probe(async (req) => {
    assert.equal(req.command, "/opt/bin/claude");
    assert.deepEqual(req.args, ["--version"]);
    return { exitCode: 0, durationMs: 10, timedOut: false, stdoutText: "2.1.0 (Claude Code)\n", stderrText: "" };
  });
  assert.equal(p1.ok, true);
  assert.equal(p1.version, "2.1.0 (Claude Code)");
  assert.equal(p1.binaryPath, "/opt/bin/claude");

  // 2. PATH lookup with Windows npm .cmd unwrapping
  const tmp = makeTempDir();
  try {
    const cliJs = path.join(tmp, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    fs.mkdirSync(path.dirname(cliJs), { recursive: true });
    fs.writeFileSync(cliJs, "console.log('claude');\n", "utf8");
    const cmdShim = path.join(tmp, "claude.cmd");
    fs.writeFileSync(
      cmdShim,
      '@node "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
      "utf8"
    );

    const viaPath = createClaudeAdapter({}, { platform: "win32", env: {} });
    const p2 = await viaPath.probe(async (req) => {
      if (req.command === "where.exe") {
        return {
          exitCode: 0,
          durationMs: 5,
          timedOut: false,
          stdoutText: `${path.join(tmp, "claude")}\r\n${cmdShim}\r\n`,
          stderrText: "",
        };
      }
      assert.equal(req.command, process.execPath);
      assert.deepEqual(req.args, [cliJs, "--version"]);
      return { exitCode: 0, durationMs: 12, timedOut: false, stdoutText: "2.1.1\n", stderrText: "" };
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.binaryPath, cliJs);
    assert.equal(p2.version, "2.1.1");

    // 3. Fallback path (~/.local/bin/claude on POSIX) + XDG hint
    const fakeHome = path.join(tmp, "home");
    const fallbackBin = path.join(fakeHome, ".local", "bin", "claude");
    fs.mkdirSync(path.dirname(fallbackBin), { recursive: true });
    fs.writeFileSync(fallbackBin, "#!/bin/sh\n", "utf8");

    const viaFallback = createClaudeAdapter({}, { platform: "linux", env: { HOME: fakeHome } });
    const p3 = await viaFallback.probe(async (req) => {
      if (req.command === "which") {
        return { exitCode: 1, durationMs: 5, timedOut: false, stdoutText: "", stderrText: "not found" };
      }
      assert.equal(req.command, fallbackBin);
      return { exitCode: 0, durationMs: 8, timedOut: false, stdoutText: "2.1.2\n", stderrText: "" };
    });
    assert.equal(p3.ok, true);
    assert.equal(p3.binaryPath, fallbackBin);
    assert.match(p3.details || "", /XDG_CONFIG_HOME/);

    // 4. --version non-zero failure
    const failProbe = await configured.probe(async () => ({
      exitCode: 1,
      durationMs: 5,
      timedOut: false,
      stdoutText: "",
      stderrText: "broken claude binary",
    }));
    assert.equal(failProbe.ok, false);
    assert.match(failProbe.details || "", /--version failed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude.run builds exact argv & stdinText for read_only/workspace_write, handles schema/model/effort, abort signals, and bad inputs", async () => {
  const tmp = makeTempDir();
  try {
    const promptDir = path.join(tmp, "logs");
    fs.mkdirSync(promptDir, { recursive: true });
    const promptFile = path.join(promptDir, "prompt-sage.md");
    fs.writeFileSync(promptFile, "# Prompt Body\n\nFollow instructions.", "utf8");

    const schemaPath = path.join(tmp, "review-report.schema.json");
    const schemaObj = { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } };
    fs.writeFileSync(schemaPath, JSON.stringify(schemaObj, null, 2), "utf8");

    const adapter = createClaudeAdapter({ adapters: { claude: { binaryPath: "/bin/claude" } } });
    const captured = [];

    // 1. read_only with model & effort
    const roRes = await adapter.run({
      role: "sage",
      promptFile,
      cwd: tmp,
      permissionMode: "read_only",
      model: "claude-sonnet-4-5",
      effort: "high",
      timeoutMs: 60_000,
      exec: async (req) => {
        captured.push(req);
        return {
          exitCode: fixtures.successText.exitCode,
          durationMs: 120,
          timedOut: false,
          stdoutText: fixtures.successText.stdout,
          stderrText: fixtures.successText.stderr,
        };
      },
    });
    assert.equal(roRes.status, "ok");
    assert.equal(captured[0].stdinText, "# Prompt Body\n\nFollow instructions.");
    assert.deepEqual(captured[0].args, [
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--add-dir",
      promptDir,
      "--permission-mode",
      "plan",
      "--disallowedTools",
      "Edit,Write,NotebookEdit,Bash",
      "--model",
      "claude-sonnet-4-5",
      "--effort",
      "high",
    ]);

    // 2. workspace_write with outputSchemaPath (minified JSON), Bash disallowed, never --dangerously-skip-permissions
    const controller = new AbortController();
    const wwRes = await adapter.run({
      role: "artificer",
      promptFile,
      cwd: tmp,
      permissionMode: "workspace_write",
      outputSchemaPath: schemaPath,
      timeoutMs: 60_000,
      signal: controller.signal,
      exec: async (req) => {
        captured.push(req);
        return {
          exitCode: fixtures.successStructuredNative.exitCode,
          durationMs: 95,
          timedOut: false,
          stdoutText: fixtures.successStructuredNative.stdout,
          stderrText: fixtures.successStructuredNative.stderr,
        };
      },
    });
    assert.equal(wwRes.status, "ok");
    assert.equal(captured[1].signal, controller.signal);
    assert.deepEqual(captured[1].args, [
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--add-dir",
      promptDir,
      "--permission-mode",
      "acceptEdits",
      "--disallowedTools",
      "Bash",
      "--json-schema",
      JSON.stringify(schemaObj),
    ]);
    assert.equal(captured[1].args.includes("--dangerously-skip-permissions"), false);

    // 3. Up-front aborted signal short-circuits without reading files or calling exec
    const abortedController = new AbortController();
    abortedController.abort();
    let execCalled = false;
    const abortRes = await adapter.run({
      role: "sage",
      promptFile: path.join(tmp, "nonexistent.md"),
      cwd: tmp,
      permissionMode: "read_only",
      signal: abortedController.signal,
      exec: async () => {
        execCalled = true;
        return { exitCode: 0, durationMs: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(execCalled, false);
    assert.equal(abortRes.status, "aborted");

    // 4. Missing promptFile / bad schema returns normalized crash without throwing
    const missingPromptRes = await adapter.run({
      role: "sage",
      promptFile: path.join(tmp, "does-not-exist.md"),
      cwd: tmp,
      permissionMode: "read_only",
      exec: async () => ({ exitCode: 0, durationMs: 0, timedOut: false, stdoutText: "", stderrText: "" }),
    });
    assert.equal(missingPromptRes.status, "crash");
    assert.match(missingPromptRes.error || "", /Unable to read promptFile/);

    const badSchemaPath = path.join(tmp, "bad.schema.json");
    fs.writeFileSync(badSchemaPath, "{bad json", "utf8");
    const badSchemaRes = await adapter.run({
      role: "paladin",
      promptFile,
      cwd: tmp,
      permissionMode: "read_only",
      outputSchemaPath: badSchemaPath,
      exec: async () => ({ exitCode: 0, durationMs: 0, timedOut: false, stdoutText: "", stderrText: "" }),
    });
    assert.equal(badSchemaRes.status, "crash");
    assert.match(badSchemaRes.error || "", /Invalid outputSchemaPath/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeJsonEnvelope and classifyClaudeFailure handle all envelope and error fixtures", async () => {
  const plain = parseClaudeJsonEnvelope(fixtures.successText.stdout);
  assert.equal(plain.ok, true);
  assert.equal(plain.resultText, "# Spec\n\nReady from Claude.");
  assert.deepEqual(plain.usage, {
    inputTokens: 1200,
    outputTokens: 300,
    thinkingTokens: 0,
    cacheReadTokens: 500,
    totalTokens: 2000,
    costUsd: 0.042,
    estimated: false,
  });

  const arr = parseClaudeJsonEnvelope(fixtures.successEventArray.stdout);
  assert.equal(arr.ok, true);
  assert.equal(arr.resultText, "# Array Result\n\nCompleted.");
  assert.equal(arr.usage?.totalTokens, 500);
  assert.equal(arr.usage?.costUsd, 0.015);

  const nativeStructured = parseClaudeJsonEnvelope(fixtures.successStructuredNative.stdout, {
    expectStructured: true,
  });
  assert.equal(nativeStructured.ok, true);
  assert.deepEqual(nativeStructured.structuredOutput, {
    verdict: "APPROVE",
    summary: "Looks solid",
    findings: [],
  });

  const fenced = parseClaudeJsonEnvelope(fixtures.successStructuredFenced.stdout, {
    expectStructured: true,
  });
  assert.equal(fenced.ok, true);
  assert.equal(fenced.structuredOutput?.verdict, "APPROVE");

  const proseBrace = parseClaudeJsonEnvelope(fixtures.successStructuredProseWithBrace.stdout, {
    expectStructured: true,
  });
  assert.equal(proseBrace.ok, true);
  assert.equal(proseBrace.structuredOutput?.verdict, "REQUEST_CHANGES");

  // Empty usage: {} -> usage is undefined (no zero-token fabrication)
  const emptyUsage = parseClaudeJsonEnvelope(fixtures.emptyUsage.stdout);
  assert.equal(emptyUsage.ok, true);
  assert.equal(emptyUsage.usage, undefined);

  // Non-object & malformed structured responses fail parsing
  assert.equal(
    parseClaudeJsonEnvelope(fixtures.invalidStructuredArray.stdout, { expectStructured: true }).ok,
    false
  );
  assert.equal(
    parseClaudeJsonEnvelope(fixtures.invalidStructuredMalformed.stdout, { expectStructured: true }).ok,
    false
  );

  // Classification across all failure fixtures
  const tmp = makeTempDir();
  try {
    const promptFile = path.join(tmp, "prompt.md");
    fs.writeFileSync(promptFile, "# Prompt", "utf8");
    const adapter = createClaudeAdapter({ adapters: { claude: { binaryPath: "/bin/claude" } } });

    const cases = [
      ["quotaMaxBudget", "quota_exhausted"],
      ["quotaCreditBalance", "quota_exhausted"],
      ["rateLimited", "rate_limited"],
      ["overloaded", "rate_limited"],
      ["authError", "auth_error"],
      ["timeoutError", "timeout"],
      ["crashUnanchoredNumbers", "crash"],
      ["emptyResponseExitZero", "crash"],
      ["malformedStdout", "crash"],
    ];

    for (const [name, expected] of cases) {
      const fx = fixtures[name];
      const res = await adapter.run({
        role: "sage",
        promptFile,
        cwd: tmp,
        permissionMode: "read_only",
        timeoutMs: 60_000,
        exec: async () => ({
          exitCode: fx.exitCode,
          durationMs: 25,
          timedOut: false,
          stdoutText: fx.stdout,
          stderrText: fx.stderr,
        }),
      });
      assert.equal(res.status, expected, `Expected ${name} -> ${expected}, got ${res.status}`);
    }

    assert.equal(classifyClaudeFailure({ timedOut: true }), "timeout");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude end-to-end subprocess via createAdapterExec redacts logs and produces secret-safe result.error", async () => {
  const tmp = makeTempDir();
  try {
    const runtimeDirs = ensureRuntimeDirs(tmp);
    const logDir = path.join(tmp, "logs");
    const promptFile = path.join(logDir, "prompt-sage.md");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(promptFile, "# Secret Test Prompt", "utf8");

    const fakeScript = path.join(tmp, "fake-claude.mjs");
    fs.writeFileSync(
      fakeScript,
      [
        "let stdin = '';",
        "process.stdin.on('data', (d) => { stdin += d; });",
        "process.stdin.on('end', () => {",
        "  const key = process.env.ANTHROPIC_API_KEY || '';",
        "  const gh = process.env.GH_TOKEN || 'MISSING_GH';",
        "  console.error('stderr leak: ' + key + ' gh=' + gh);",
        "  console.log(JSON.stringify({",
        "    type: 'result',",
        "    subtype: 'error_during_execution',",
        "    is_error: true,",
        "    result: 'authentication_error: invalid_api_key ' + key + ' stdin=' + stdin.length",
        "  }));",
        "  process.exit(1);",
        "});",
      ].join("\n"),
      "utf8"
    );

    const apiKey = "sk-ant-api03-secretTestKey1234567890";
    const ghToken = "ghp_hostSecretToken1234567890abcd";
    const adapter = getAdapter("claude", {
      adapters: { claude: { binaryPath: fakeScript } },
    });

    const { env, secretValues } = buildAgentEnv({
      baseEnv: {
        ...process.env,
        ANTHROPIC_API_KEY: apiKey,
        GH_TOKEN: ghToken,
      },
      requiredEnvVars: adapter.requiredEnvVars(),
      runtimeDirs,
    });
    assert.equal(env.GH_TOKEN, undefined);

    const exec = createAdapterExec({
      cwd: tmp,
      env,
      secretValues,
      logDir,
      logPrefix: "claude-e2e",
    });

    const res = await adapter.run({
      role: "sage",
      promptFile,
      cwd: tmp,
      permissionMode: "read_only",
      timeoutMs: 15_000,
      exec,
    });

    assert.equal(res.status, "auth_error");
    assert.equal((res.error || "").includes(apiKey), false);
    assert.equal((res.error || "").includes(ghToken), false);
    assert.ok((res.error || "").includes("[REDACTED]"));

    const stdoutLog = fs.readFileSync(path.join(logDir, "claude-e2e-sage.stdout.log"), "utf8");
    const stderrLog = fs.readFileSync(path.join(logDir, "claude-e2e-sage.stderr.log"), "utf8");
    assert.equal(stdoutLog.includes(apiKey), false);
    assert.equal(stderrLog.includes(apiKey), false);
    assert.ok(stderrLog.includes("gh=MISSING_GH"));
    assert.ok(stderrLog.includes("[REDACTED]"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
