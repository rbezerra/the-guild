import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyGeminiFailure,
  createGeminiAdapter,
  parseGeminiJsonEnvelope,
} from "../src/adapters/gemini.mjs";
import { getAdapter } from "../src/adapters/index.mjs";
import {
  buildAgentEnv,
  createAdapterExec,
  ensureRuntimeDirs,
} from "../src/core/process.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.join(__dirname, "fixtures", "gemini-envelope.fixtures.json");
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf8"));

function makeTempDir(prefix = "guild-gemini-adapter-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("gemini.requiredEnvVars declares expected env vars and isolates SCM via buildAgentEnv", () => {
  const adapter = getAdapter("gemini");
  assert.equal(adapter.name, "gemini");
  const reqEnv = adapter.requiredEnvVars();

  assert.deepEqual(reqEnv, {
    passthrough: [
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GEMINI_CLI_HOME",
    ],
    secret: [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
    ],
  });

  const tmp = makeTempDir();
  try {
    const runtimeDirs = ensureRuntimeDirs(tmp);
    const { env, secretValues } = buildAgentEnv({
      baseEnv: {
        PATH: process.env.PATH || "/usr/bin",
        GEMINI_API_KEY: "AIzaSySecretGeminiKey1234567890abcd",
        GOOGLE_CLOUD_PROJECT: "my-gcp-project",
        GH_TOKEN: "ghp_hostSecretToken1234567890abc",
      },
      requiredEnvVars: reqEnv,
      runtimeDirs,
    });

    assert.equal(env.GEMINI_API_KEY, "AIzaSySecretGeminiKey1234567890abcd");
    assert.equal(env.GOOGLE_CLOUD_PROJECT, "my-gcp-project");
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.ok(secretValues.includes("AIzaSySecretGeminiKey1234567890abcd"));
    assert.ok(secretValues.includes("ghp_hostSecretToken1234567890abc"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("gemini.probe unwraps Windows npm gemini.cmd shims and emits POSIX XDG hint when no key/ADC env is set", async () => {
  const tmp = makeTempDir();
  try {
    const cliJs = path.join(tmp, "node_modules", "@google", "gemini-cli", "dist", "index.js");
    fs.mkdirSync(path.dirname(cliJs), { recursive: true });
    fs.writeFileSync(cliJs, "console.log('gemini');\n", "utf8");
    const cmdShim = path.join(tmp, "gemini.cmd");
    fs.writeFileSync(
      cmdShim,
      '@node "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n',
      "utf8"
    );

    const winAdapter = createGeminiAdapter({}, { platform: "win32", env: { APPDATA: tmp } });
    const winProbe = await winAdapter.probe(async (req) => {
      if (req.command === "where.exe") {
        return {
          exitCode: 0,
          durationMs: 3,
          timedOut: false,
          stdoutText: `${path.join(tmp, "gemini")}\r\n${path.join(tmp, "gemini.ps1")}\r\n${cmdShim}\r\n`,
          stderrText: "",
        };
      }
      assert.equal(req.command, process.execPath);
      assert.deepEqual(req.args, [cliJs, "--version"]);
      return { exitCode: 0, durationMs: 9, timedOut: false, stdoutText: "0.24.0\n", stderrText: "" };
    });
    assert.equal(winProbe.ok, true);
    assert.equal(winProbe.version, "0.24.0");
    assert.equal(winProbe.binaryPath, cliJs);

    // POSIX hint when no GEMINI_API_KEY / GOOGLE_APPLICATION_CREDENTIALS / GEMINI_CLI_HOME is set
    const posixAdapter = createGeminiAdapter(
      { adapters: { gemini: { binaryPath: "/usr/local/bin/gemini" } } },
      { platform: "linux", env: {} }
    );
    const posixProbe = await posixAdapter.probe(async () => ({
      exitCode: 0,
      durationMs: 5,
      timedOut: false,
      stdoutText: "0.24.0\n",
      stderrText: "",
    }));
    assert.equal(posixProbe.ok, true);
    assert.match(posixProbe.details || "", /XDG_CONFIG_HOME/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("gemini.run builds exact argv & stdinText, ignores effort, never passes --yolo or --sandbox, and handles abort", async () => {
  const tmp = makeTempDir();
  try {
    const promptDir = path.join(tmp, "logs");
    fs.mkdirSync(promptDir, { recursive: true });
    const promptFile = path.join(promptDir, "prompt-paladin.md");
    fs.writeFileSync(promptFile, "# Review Task\n\nAudit diff.", "utf8");

    const schemaPath = path.join(tmp, "review-report.schema.json");
    fs.writeFileSync(
      schemaPath,
      JSON.stringify({ type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } }),
      "utf8"
    );

    const adapter = createGeminiAdapter({ adapters: { gemini: { binaryPath: "/bin/gemini" } } });
    const captured = [];

    // 1. read_only with model, ignored effort, and injected schema
    const roRes = await adapter.run({
      role: "paladin",
      promptFile,
      cwd: tmp,
      permissionMode: "read_only",
      outputSchemaPath: schemaPath,
      model: "gemini-2.5-pro",
      effort: "high",
      timeoutMs: 60_000,
      exec: async (req) => {
        captured.push(req);
        return {
          exitCode: fixtures.successStructuredFenced.exitCode,
          durationMs: 130,
          timedOut: false,
          stdoutText: fixtures.successStructuredFenced.stdout,
          stderrText: fixtures.successStructuredFenced.stderr,
        };
      },
    });
    assert.equal(roRes.status, "ok");
    assert.deepEqual(roRes.structuredOutput, {
      verdict: "APPROVE",
      summary: "Gemini approved",
      findings: [],
    });
    assert.ok(captured[0].stdinText.includes("## Required JSON Output Schema"));
    assert.deepEqual(captured[0].args, [
      "--output-format",
      "json",
      "--include-directories",
      promptDir,
      "--approval-mode",
      "plan",
      "--model",
      "gemini-2.5-pro",
    ]);
    assert.equal(captured[0].args.includes("--effort"), false);

    // 2. workspace_write uses auto_edit, never --yolo or --sandbox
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
          exitCode: fixtures.successMultiModelPrettyWithPreamble.exitCode,
          durationMs: 180,
          timedOut: false,
          stdoutText: fixtures.successMultiModelPrettyWithPreamble.stdout,
          stderrText: fixtures.successMultiModelPrettyWithPreamble.stderr,
        };
      },
    });
    assert.equal(wwRes.status, "ok");
    assert.equal(captured[1].signal, controller.signal);
    assert.deepEqual(captured[1].args, [
      "--output-format",
      "json",
      "--include-directories",
      promptDir,
      "--approval-mode",
      "auto_edit",
    ]);
    assert.equal(captured[1].args.includes("--yolo"), false);
    assert.equal(captured[1].args.includes("--sandbox"), false);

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

test("parseGeminiJsonEnvelope parses pretty-printed preamble output, sums multi-model tokens without double-counting, and classifies errors", async () => {
  const multi = parseGeminiJsonEnvelope(fixtures.successMultiModelPrettyWithPreamble.stdout);
  assert.equal(multi.ok, true);
  assert.equal(multi.resultText, "# Spec\n\nReady from Gemini.");
  assert.deepEqual(multi.usage, {
    inputTokens: 1200,
    outputTokens: 400,
    thinkingTokens: 200,
    cacheReadTokens: 600,
    totalTokens: 2400,
    estimated: false,
  });

  const proseBrace = parseGeminiJsonEnvelope(fixtures.successStructuredProseWithBrace.stdout, {
    expectStructured: true,
  });
  assert.equal(proseBrace.ok, true);
  assert.equal(proseBrace.structuredOutput?.verdict, "APPROVE");

  // Empty stats.models -> usage is undefined
  const emptyUsage = parseGeminiJsonEnvelope(fixtures.emptyUsage.stdout);
  assert.equal(emptyUsage.ok, true);
  assert.equal(emptyUsage.usage, undefined);

  // Non-object structured output rejected
  assert.equal(
    parseGeminiJsonEnvelope(fixtures.invalidStructuredArray.stdout, { expectStructured: true }).ok,
    false
  );

  // Classification across all failure fixtures
  const tmp = makeTempDir();
  try {
    const promptFile = path.join(tmp, "prompt.md");
    fs.writeFileSync(promptFile, "# Prompt", "utf8");
    const adapter = createGeminiAdapter({ adapters: { gemini: { binaryPath: "/bin/gemini" } } });

    const failureCases = [
      ["rateLimitPerMinute", "rate_limited"],
      ["quotaExhaustedDaily", "quota_exhausted"],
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
          durationMs: 20,
          timedOut: false,
          stdoutText: fx.stdout,
          stderrText: fx.stderr,
        }),
      });
      assert.equal(res.status, expected, `Expected ${name} -> ${expected}, got ${res.status}`);
    }

    assert.equal(classifyGeminiFailure({ timedOut: true }), "timeout");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("gemini end-to-end subprocess via createAdapterExec redacts API keys, OAuth tokens, and logs", async () => {
  const tmp = makeTempDir();
  try {
    const runtimeDirs = ensureRuntimeDirs(tmp);
    const logDir = path.join(tmp, "logs");
    const promptFile = path.join(logDir, "prompt-sage.md");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(promptFile, "# Gemini Subprocess Test", "utf8");

    const oauthToken = "ya29.a0AfB_byCdefghijklmnop0123456789";
    const fakeScript = path.join(tmp, "fake-gemini.mjs");
    fs.writeFileSync(
      fakeScript,
      [
        "let stdin = '';",
        "process.stdin.on('data', (d) => { stdin += d; });",
        "process.stdin.on('end', () => {",
        "  const key = process.env.GEMINI_API_KEY || '';",
        "  const gh = process.env.GH_TOKEN || 'MISSING_GH';",
        `  console.error('gemini stderr ' + key + ' oauth=${oauthToken} gh=' + gh);`,
        "  console.log(JSON.stringify({",
        "    response: '',",
        `    error: { code: 401, status: 'UNAUTHENTICATED', message: 'API_KEY_INVALID ' + key + ' ${oauthToken} len=' + stdin.length }`,
        "  }));",
        "  process.exit(1);",
        "});",
      ].join("\n"),
      "utf8"
    );

    const apiKey = "AIzaSySecretGeminiKey1234567890abcd";
    const ghToken = "ghp_hostSecretToken1234567890abcd";
    const adapter = getAdapter("gemini", {
      adapters: { gemini: { binaryPath: fakeScript } },
    });

    const { env, secretValues } = buildAgentEnv({
      baseEnv: {
        ...process.env,
        GEMINI_API_KEY: apiKey,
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
      logPrefix: "gemini-e2e",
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
    assert.equal((res.error || "").includes(oauthToken), false);
    assert.equal((res.error || "").includes(ghToken), false);
    assert.ok((res.error || "").includes("[REDACTED]"));

    const stderrLog = fs.readFileSync(path.join(logDir, "gemini-e2e-sage.stderr.log"), "utf8");
    assert.equal(stderrLog.includes(apiKey), false);
    assert.equal(stderrLog.includes(oauthToken), false);
    assert.ok(stderrLog.includes("gh=MISSING_GH"));
    assert.ok(stderrLog.includes("[REDACTED]"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
