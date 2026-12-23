import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyCodexFailure,
  createCodexAdapter,
  parseCodexJsonlOutput,
} from "../src/adapters/codex.mjs";
import { getAdapter } from "../src/adapters/index.mjs";
import {
  buildAgentEnv,
  createAdapterExec,
  ensureRuntimeDirs,
} from "../src/core/process.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.join(__dirname, "fixtures", "codex-envelope.fixtures.json");
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf8"));

function makeTempDir(prefix = "guild-codex-adapter-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("codex.requiredEnvVars declares expected env vars and isolates SCM via buildAgentEnv", () => {
  const adapter = getAdapter("codex");
  assert.equal(adapter.name, "codex");
  const reqEnv = adapter.requiredEnvVars();

  assert.deepEqual(reqEnv, {
    passthrough: [
      "CODEX_HOME",
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
      "OPENAI_PROJECT_ID",
    ],
    secret: [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
    ],
  });

  const tmp = makeTempDir();
  try {
    const runtimeDirs = ensureRuntimeDirs(tmp);
    const { env, secretValues } = buildAgentEnv({
      baseEnv: {
        PATH: process.env.PATH || "/usr/bin",
        CODEX_HOME: "/home/dev/.codex",
        OPENAI_API_KEY: "sk-proj-secretOpenAiKey1234567890",
        GH_TOKEN: "ghp_hostSecretToken1234567890abc",
      },
      requiredEnvVars: reqEnv,
      runtimeDirs,
    });

    assert.equal(env.CODEX_HOME, "/home/dev/.codex");
    assert.equal(env.OPENAI_API_KEY, "sk-proj-secretOpenAiKey1234567890");
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.ok(secretValues.includes("sk-proj-secretOpenAiKey1234567890"));
    assert.ok(secretValues.includes("ghp_hostSecretToken1234567890abc"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("codex.probe unwraps Windows npm .cmd shims and handles --version failures", async () => {
  const tmp = makeTempDir();
  try {
    const cliJs = path.join(tmp, "node_modules", "@openai", "codex", "bin", "codex.js");
    fs.mkdirSync(path.dirname(cliJs), { recursive: true });
    fs.writeFileSync(cliJs, "console.log('codex');\n", "utf8");
    const cmdShim = path.join(tmp, "codex.cmd");
    fs.writeFileSync(
      cmdShim,
      '@node "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      "utf8"
    );

    const adapter = createCodexAdapter({}, { platform: "win32", env: { APPDATA: tmp } });
    const probeOk = await adapter.probe(async (req) => {
      if (req.command === "where.exe") {
        return {
          exitCode: 0,
          durationMs: 4,
          timedOut: false,
          stdoutText: `${path.join(tmp, "codex")}\r\n${cmdShim}\r\n`,
          stderrText: "",
        };
      }
      assert.equal(req.command, process.execPath);
      assert.deepEqual(req.args, [cliJs, "--version"]);
      return { exitCode: 0, durationMs: 8, timedOut: false, stdoutText: "codex-cli 0.42.0\n", stderrText: "" };
    });
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.version, "codex-cli 0.42.0");
    assert.equal(probeOk.binaryPath, cliJs);

    const probeFail = await createCodexAdapter({ adapters: { codex: { binaryPath: "/bin/codex" } } }).probe(
      async () => ({ exitCode: 1, durationMs: 3, timedOut: false, stdoutText: "", stderrText: "bad binary" })
    );
    assert.equal(probeFail.ok, false);
    assert.match(probeFail.details || "", /--version failed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("codex.run builds exact argv & stdinText (including injected schema), never passes --add-dir, escapes reasoning effort, and handles abort", async () => {
  const tmp = makeTempDir();
  try {
    const promptFile = path.join(tmp, "prompt-artificer.md");
    fs.writeFileSync(promptFile, "# Implement feature\n\nUpdate code.", "utf8");

    const schemaPath = path.join(tmp, "review-report.schema.json");
    fs.writeFileSync(
      schemaPath,
      JSON.stringify({ type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } }),
      "utf8"
    );

    const adapter = createCodexAdapter({ adapters: { codex: { binaryPath: "/bin/codex" } } });
    const captured = [];

    // 1. read_only + model + effort + outputSchemaPath (injected into stdinText)
    const roRes = await adapter.run({
      role: "paladin",
      promptFile,
      cwd: tmp,
      permissionMode: "read_only",
      outputSchemaPath: schemaPath,
      model: "gpt-5.3-codex",
      effort: "high",
      timeoutMs: 60_000,
      exec: async (req) => {
        captured.push(req);
        return {
          exitCode: fixtures.successStructuredFenced.exitCode,
          durationMs: 110,
          timedOut: false,
          stdoutText: fixtures.successStructuredFenced.stdout,
          stderrText: fixtures.successStructuredFenced.stderr,
        };
      },
    });
    assert.equal(roRes.status, "ok");
    assert.deepEqual(roRes.structuredOutput, {
      verdict: "APPROVE",
      summary: "Codex approved",
      findings: [],
    });
    assert.ok(captured[0].stdinText.includes("# Implement feature"));
    assert.ok(captured[0].stdinText.includes("## Required JSON Output Schema"));
    assert.deepEqual(captured[0].args, [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--model",
      "gpt-5.3-codex",
      "-c",
      'model_reasoning_effort="high"',
      "-",
    ]);

    // 2. workspace_write never passes --add-dir or --dangerously-bypass-approvals-and-sandbox
    const controller = new AbortController();
    const wwRes = await adapter.run({
      role: "artificer",
      promptFile,
      cwd: tmp,
      permissionMode: "workspace_write",
      timeoutMs: 60_000,
      signal: controller.signal,
      exec: async (req) => {
        captured.push(req);
        return {
          exitCode: fixtures.successMultiTurn.exitCode,
          durationMs: 200,
          timedOut: false,
          stdoutText: fixtures.successMultiTurn.stdout,
          stderrText: fixtures.successMultiTurn.stderr,
        };
      },
    });
    assert.equal(wwRes.status, "ok");
    assert.equal(captured[1].signal, controller.signal);
    assert.deepEqual(captured[1].args, [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "-",
    ]);
    assert.equal(captured[1].args.includes("--add-dir"), false);
    assert.equal(captured[1].args.includes("--dangerously-bypass-approvals-and-sandbox"), false);

    // 3. Up-front aborted signal short-circuits
    const aborted = new AbortController();
    aborted.abort();
    let called = false;
    const abortRes = await adapter.run({
      role: "sage",
      promptFile: path.join(tmp, "missing.md"),
      cwd: tmp,
      permissionMode: "read_only",
      signal: aborted.signal,
      exec: async () => {
        called = true;
        return { exitCode: 0, durationMs: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(called, false);
    assert.equal(abortRes.status, "aborted");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseCodexJsonlOutput aggregates multi-turn non-double-counted tokens, handles transient reconnects, and classifies failures", async () => {
  // Multi-turn non-double-counted usage:
  // Turn 1: input=1000 (cached=400 -> nonCached=600), output=250 (reasoning=100 -> nonReason=150) => 1250
  // Turn 2: input=500 (cached=100 -> nonCached=400), output=200 (reasoning=50 -> nonReason=150) => 700
  // Total: inputTokens=1000, outputTokens=300, thinkingTokens=150, cacheReadTokens=500, totalTokens=1950
  const multi = parseCodexJsonlOutput(fixtures.successMultiTurn.stdout);
  assert.equal(multi.ok, true);
  assert.equal(multi.resultText, "# Spec\n\nReady from Codex.");
  assert.deepEqual(multi.usage, {
    inputTokens: 1000,
    outputTokens: 300,
    thinkingTokens: 150,
    cacheReadTokens: 500,
    totalTokens: 1950,
    estimated: false,
  });

  const parts = parseCodexJsonlOutput(fixtures.successContentArray.stdout);
  assert.equal(parts.ok, true);
  assert.equal(parts.resultText, "# Spec\n\nJoined content parts.");

  const proseBrace = parseCodexJsonlOutput(fixtures.successStructuredProseWithBrace.stdout, {
    expectStructured: true,
  });
  assert.equal(proseBrace.ok, true);
  assert.equal(proseBrace.structuredOutput?.verdict, "APPROVE");

  // Empty usage -> undefined
  const emptyUsage = parseCodexJsonlOutput(fixtures.emptyUsage.stdout);
  assert.equal(emptyUsage.ok, true);
  assert.equal(emptyUsage.usage, undefined);

  // Non-object structured output rejected
  assert.equal(
    parseCodexJsonlOutput(fixtures.invalidStructuredPrimitive.stdout, { expectStructured: true }).ok,
    false
  );

  // End-to-end classification through adapter.run
  const tmp = makeTempDir();
  try {
    const promptFile = path.join(tmp, "prompt.md");
    fs.writeFileSync(promptFile, "# Prompt", "utf8");
    const adapter = createCodexAdapter({ adapters: { codex: { binaryPath: "/bin/codex" } } });

    // Transient reconnect error followed by item.completed + turn.completed -> ok
    const recovered = await adapter.run({
      role: "sage",
      promptFile,
      cwd: tmp,
      permissionMode: "read_only",
      timeoutMs: 60_000,
      exec: async () => ({
        exitCode: fixtures.transientReconnectSuccess.exitCode,
        durationMs: 40,
        timedOut: false,
        stdoutText: fixtures.transientReconnectSuccess.stdout,
        stderrText: fixtures.transientReconnectSuccess.stderr,
      }),
    });
    assert.equal(recovered.status, "ok");
    assert.match(recovered.resultText, /Transient error succeeded/);

    const failureCases = [
      ["terminalErrorNoTurnCompleted", "rate_limited"],
      ["quotaInsufficientQuota429", "quota_exhausted"],
      ["rateLimit429", "rate_limited"],
      ["authError", "auth_error"],
      ["timeoutError", "timeout"],
      ["crashUnanchoredNumbers", "crash"],
      ["emptyResponseExitZero", "crash"],
      ["malformedStdout", "crash"],
    ];

    for (const [name, expected] of failureCases) {
      const fx = fixtures[name];
      const res = await adapter.run({
        role: "sage",
        promptFile,
        cwd: tmp,
        permissionMode: "read_only",
        timeoutMs: 60_000,
        exec: async () => ({
          exitCode: fx.exitCode,
          durationMs: 30,
          timedOut: false,
          stdoutText: fx.stdout,
          stderrText: fx.stderr,
        }),
      });
      assert.equal(res.status, expected, `Expected ${name} -> ${expected}, got ${res.status}`);
    }

    assert.equal(classifyCodexFailure({ timedOut: true }), "timeout");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("codex end-to-end subprocess via createAdapterExec redacts logs and result.error", async () => {
  const tmp = makeTempDir();
  try {
    const runtimeDirs = ensureRuntimeDirs(tmp);
    const logDir = path.join(tmp, "logs");
    const promptFile = path.join(logDir, "prompt-sage.md");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(promptFile, "# Codex Subprocess Test", "utf8");

    const fakeScript = path.join(tmp, "fake-codex.mjs");
    fs.writeFileSync(
      fakeScript,
      [
        "let stdin = '';",
        "process.stdin.on('data', (d) => { stdin += d; });",
        "process.stdin.on('end', () => {",
        "  const key = process.env.OPENAI_API_KEY || '';",
        "  const gh = process.env.GH_TOKEN || 'MISSING_GH';",
        "  console.error('codex stderr ' + key + ' gh=' + gh);",
        "  console.log(JSON.stringify({",
        "    type: 'turn.failed',",
        "    error: { message: 'HTTP 429: You exceeded your current quota (insufficient_quota) key=' + key + ' len=' + stdin.length }",
        "  }));",
        "  process.exit(1);",
        "});",
      ].join("\n"),
      "utf8"
    );

    const apiKey = "sk-proj-secretOpenAiKey1234567890";
    const ghToken = "ghp_hostSecretToken1234567890abcd";
    const adapter = getAdapter("codex", {
      adapters: { codex: { binaryPath: fakeScript } },
    });

    const { env, secretValues } = buildAgentEnv({
      baseEnv: {
        ...process.env,
        OPENAI_API_KEY: apiKey,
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
      logPrefix: "codex-e2e",
    });

    const res = await adapter.run({
      role: "sage",
      promptFile,
      cwd: tmp,
      permissionMode: "read_only",
      timeoutMs: 15_000,
      exec,
    });

    assert.equal(res.status, "quota_exhausted");
    assert.equal((res.error || "").includes(apiKey), false);
    assert.equal((res.error || "").includes(ghToken), false);
    assert.ok((res.error || "").includes("[REDACTED]"));

    const stderrLog = fs.readFileSync(path.join(logDir, "codex-e2e-sage.stderr.log"), "utf8");
    assert.equal(stderrLog.includes(apiKey), false);
    assert.ok(stderrLog.includes("gh=MISSING_GH"));
    assert.ok(stderrLog.includes("[REDACTED]"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
