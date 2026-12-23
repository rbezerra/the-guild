import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getAdapter } from "../src/adapters/index.mjs";
import {
  classifyAgyFailure,
  createAgyAdapter,
  parseAgyJsonEnvelope,
  parseAgyUsageTsv,
} from "../src/adapters/agy.mjs";
import { resetMockScenario, setMockScenario } from "../src/adapters/mock.mjs";
import {
  buildAgentEnv,
  createAdapterExec,
  ensureRuntimeDirs,
} from "../src/core/process.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.join(__dirname, "fixtures", "agy-envelope.fixtures.json");
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf8"));

function makeTempDir(prefix = "guild-adapter-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGit(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

test("getAdapter resolves agy and mock adapters and rejects unknown names", () => {
  const agy = getAdapter("agy", { adapters: { agy: { binaryPath: "/opt/bin/agy" } } });
  assert.equal(agy.name, "agy");
  assert.equal(typeof agy.probe, "function");
  assert.equal(typeof agy.requiredEnvVars, "function");
  assert.equal(typeof agy.run, "function");

  const mock = getAdapter("mock");
  assert.equal(mock.name, "mock");
  assert.equal(typeof mock.probe, "function");
  assert.equal(typeof mock.requiredEnvVars, "function");
  assert.equal(typeof mock.run, "function");

  assert.throws(() => getAdapter("claude"), /Unknown adapter "claude"/);
  assert.throws(() => getAdapter(""), /non-empty string/);
});

test("agy.requiredEnvVars declares AGY_ACCOUNT passthrough with empty secret list", () => {
  const adapter = createAgyAdapter();
  assert.deepEqual(adapter.requiredEnvVars(), {
    passthrough: ["AGY_ACCOUNT"],
    secret: [],
  });
});

test("parseAgyUsageTsv parses healthy and zero-quota 4-column TSV fixtures", () => {
  const healthy = parseAgyUsageTsv(fixtures.usageTsvHealthy);
  assert.equal(healthy.hasZeroQuota, false);
  assert.equal(healthy.windows.length, 3);
  assert.deepEqual(healthy.windows[0], {
    family: "Gemini Models",
    window: "Weekly Limit Remaining",
    percent: 59,
    resetAt: "2026-12-08T17:10:26Z",
  });
  assert.match(healthy.details, /59%/);
  assert.doesNotMatch(healthy.details, /WARNING/i);

  const exhausted = parseAgyUsageTsv(fixtures.usageTsvExhausted);
  assert.equal(exhausted.hasZeroQuota, true);
  assert.equal(exhausted.windows.length, 2);
  assert.equal(exhausted.windows[0].percent, 0);
  assert.match(exhausted.details, /WARNING.*0% quota remaining/i);
});

test("probe resolves binary in precedence order: localConfig -> PATH -> LOCALAPPDATA", async () => {
  // 1. Explicit localConfig.adapters.agy.binaryPath takes precedence
  const calls1 = [];
  const adapterConfigured = createAgyAdapter({
    adapters: { agy: { binaryPath: "/custom/agy-bin" } },
  });
  const probe1 = await adapterConfigured.probe(async (req) => {
    calls1.push(req);
    if (req.args[0] === "--version") {
      return { exitCode: 0, timedOut: false, stdoutText: "agy 1.5.22\n", stderrText: "" };
    }
    if (req.args[0] === "usage") {
      return { exitCode: 0, timedOut: false, stdoutText: fixtures.usageTsvHealthy, stderrText: "" };
    }
    throw new Error(`Unexpected command: ${req.command} ${req.args.join(" ")}`);
  });
  assert.equal(probe1.ok, true);
  assert.equal(probe1.binaryPath, "/custom/agy-bin");
  assert.equal(probe1.version, "agy 1.5.22");
  assert.equal(calls1.length, 2);
  assert.equal(calls1[0].command, "/custom/agy-bin");

  // 2. PATH lookup via where.exe / which (skipping .cmd/.bat shims)
  const adapterPath = createAgyAdapter({});
  const locatorCmd = process.platform === "win32" ? "where.exe" : "which";
  const pathTarget =
    process.platform === "win32"
      ? "C:\\Tools\\agy\\agy.exe"
      : "/usr/local/bin/agy";
  const whereOutput =
    process.platform === "win32"
      ? `C:\\Tools\\agy\\agy.cmd\r\n${pathTarget}\r\n`
      : `${pathTarget}\n`;

  const probe2 = await adapterPath.probe(async (req) => {
    if (req.command === locatorCmd) {
      return { exitCode: 0, timedOut: false, stdoutText: whereOutput, stderrText: "" };
    }
    if (req.command === pathTarget && req.args[0] === "--version") {
      return { exitCode: 0, timedOut: false, stdoutText: "1.5.22\n", stderrText: "" };
    }
    if (req.command === pathTarget && req.args[0] === "usage") {
      return { exitCode: 0, timedOut: false, stdoutText: fixtures.usageTsvExhausted, stderrText: "" };
    }
    return { exitCode: 1, timedOut: false, stdoutText: "", stderrText: "unexpected" };
  });
  assert.equal(probe2.ok, true);
  assert.equal(probe2.binaryPath, pathTarget);
  assert.match(probe2.details, /WARNING.*0%/i);

  // 3. Fallback to %LOCALAPPDATA%\agy\bin\agy.exe when PATH lookup fails
  const tmpLocalAppData = makeTempDir("guild-localappdata-");
  const prevLocalAppData = process.env.LOCALAPPDATA;
  try {
    const fallbackBinDir = path.join(tmpLocalAppData, "agy", "bin");
    fs.mkdirSync(fallbackBinDir, { recursive: true });
    const fallbackExe = path.join(fallbackBinDir, "agy.exe");
    fs.writeFileSync(fallbackExe, "stub", "utf8");
    process.env.LOCALAPPDATA = tmpLocalAppData;

    const adapterFallback = createAgyAdapter({});
    const probe3 = await adapterFallback.probe(async (req) => {
      if (req.command === locatorCmd) {
        return { exitCode: 1, timedOut: false, stdoutText: "", stderrText: "not found" };
      }
      if (req.command === fallbackExe && req.args[0] === "--version") {
        return { exitCode: 0, timedOut: false, stdoutText: "1.5.22\n", stderrText: "" };
      }
      if (req.command === fallbackExe && req.args[0] === "usage") {
        return { exitCode: 0, timedOut: false, stdoutText: fixtures.usageTsvHealthy, stderrText: "" };
      }
      return { exitCode: 1, timedOut: false, stdoutText: "", stderrText: "unexpected" };
    });
    assert.equal(probe3.ok, true);
    assert.equal(probe3.binaryPath, fallbackExe);
  } finally {
    if (prevLocalAppData === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = prevLocalAppData;
    }
    fs.rmSync(tmpLocalAppData, { recursive: true, force: true });
  }
});

test("probe fails when --version or usage exits non-zero", async () => {
  const adapter = createAgyAdapter({ adapters: { agy: { binaryPath: "/bin/agy" } } });

  const failVersion = await adapter.probe(async (req) => {
    if (req.args[0] === "--version") {
      return { exitCode: 1, timedOut: false, stdoutText: "", stderrText: "broken binary" };
    }
    throw new Error("usage should not be called after --version failure");
  });
  assert.equal(failVersion.ok, false);
  assert.match(failVersion.details, /--version failed/);

  const failUsage = await adapter.probe(async (req) => {
    if (req.args[0] === "--version") {
      return { exitCode: 0, timedOut: false, stdoutText: "1.5.22\n", stderrText: "" };
    }
    return { exitCode: 2, timedOut: false, stdoutText: "", stderrText: "not logged in" };
  });
  assert.equal(failUsage.ok, false);
  assert.equal(failUsage.version, "1.5.22");
  assert.match(failUsage.details, /usage failed/);
});

test("agy.run builds exact CLI args for read_only and workspace_write modes", async () => {
  const adapter = createAgyAdapter({ adapters: { agy: { binaryPath: "/bin/agy" } } });
  const promptFile = path.join(os.tmpdir(), "quest-1", "logs", "prompt-sage.md");
  const schemaFile = path.join(os.tmpdir(), "schemas", "review-report.schema.json");

  const captured = [];
  const exec = async (req) => {
    captured.push(req);
    return {
      exitCode: fixtures.successText.exitCode,
      stdoutText: fixtures.successText.stdout,
      stderrText: fixtures.successText.stderr,
      timedOut: false,
      durationMs: 4200,
    };
  };

  // read_only: --mode plan --sandbox, NO --disable-slash-commands, plus --print-timeout clamp
  const roRes = await adapter.run({
    role: "sage",
    promptFile,
    cwd: os.tmpdir(),
    permissionMode: "read_only",
    model: "gemini-2.5-pro",
    effort: "high",
    timeoutMs: 300_000,
    exec,
  });
  assert.equal(roRes.status, "ok");
  assert.deepEqual(captured[0].args, [
    "--add-dir",
    path.dirname(promptFile),
    `--print=Follow every instruction in the file: ${promptFile}`,
    "--output-format",
    "json",
    "--print-timeout",
    "290s",
    "--mode",
    "plan",
    "--sandbox",
    "--model",
    "gemini-2.5-pro",
    "--effort",
    "high",
  ]);
  assert.ok(!captured[0].args.includes("--disable-slash-commands"));

  // workspace_write + outputSchemaPath + short timeout clamped to 10s
  await adapter.run({
    role: "artificer",
    promptFile,
    cwd: os.tmpdir(),
    permissionMode: "workspace_write",
    outputSchemaPath: schemaFile,
    timeoutMs: 12_000,
    exec: async (req) => {
      captured.push(req);
      return {
        exitCode: fixtures.successStructuredFenced.exitCode,
        stdoutText: fixtures.successStructuredFenced.stdout,
        stderrText: fixtures.successStructuredFenced.stderr,
        timedOut: false,
        durationMs: 3100,
      };
    },
  });
  assert.deepEqual(captured[1].args, [
    "--add-dir",
    path.dirname(promptFile),
    `--print=Follow every instruction in the file: ${promptFile}`,
    "--output-format",
    "json",
    "--print-timeout",
    "10s",
    "--mode",
    "accept-edits",
    "--sandbox",
    "--disable-slash-commands",
    "--json-schema",
    schemaFile,
  ]);
});

test("parseAgyJsonEnvelope unwraps fixtures, strips ```json fences, and flags invalid structured output", () => {
  const plain = parseAgyJsonEnvelope(fixtures.successText.stdout);
  assert.equal(plain.ok, true);
  assert.equal(plain.resultText, "# Spec\n\nReady.");
  assert.deepEqual(plain.usage, {
    inputTokens: 1200,
    outputTokens: 350,
    thinkingTokens: 100,
    cacheReadTokens: 800,
    totalTokens: 2450,
    estimated: false,
  });
  assert.equal(plain.structuredOutput, undefined);

  const fenced = parseAgyJsonEnvelope(fixtures.successStructuredFenced.stdout, {
    expectStructured: true,
  });
  assert.equal(fenced.ok, true);
  assert.deepEqual(fenced.structuredOutput, {
    verdict: "APPROVE",
    summary: "Clean",
    findings: [],
  });
  assert.deepEqual(fenced.usage, {
    inputTokens: 900,
    outputTokens: 120,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 1020,
    estimated: false,
  });

  // Preamble log lines before final JSON envelope line
  const noisy = parseAgyJsonEnvelope(`Initializing session...\nLoading context...\n${fixtures.successText.stdout}\n`);
  assert.equal(noisy.ok, true);
  assert.equal(noisy.resultText, "# Spec\n\nReady.");

  // Invalid JSON inside structured response
  const badStructuredStdout = JSON.stringify({
    conversation_id: "99999999-9999-9999-9999-999999999999",
    status: "OK",
    response: "```json\n{not valid json\n```",
    error: "",
    duration_seconds: 1.2,
    num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 5 },
    finished_reason: "stop",
  });
  const badStructured = parseAgyJsonEnvelope(badStructuredStdout, { expectStructured: true });
  assert.equal(badStructured.ok, false);
  assert.equal(badStructured.structuredOutput, undefined);
  assert.match(badStructured.parseError, /Failed to parse structured JSON/);
});

test("parseAgyJsonEnvelope and agy.run prefer envelope.structured_output when response has prose preamble or is empty", async () => {
  const payload = {
    verdict: "APPROVE",
    summary: "All checks look good.",
    findings: [],
  };
  const preambleStdout = JSON.stringify({
    conversation_id: "11111111-1111-1111-1111-111111111111",
    status: "SUCCESS",
    response: `I'll start by reading the instructions.\n${JSON.stringify(payload)}`,
    structured_output: payload,
    usage: { input_tokens: 100, output_tokens: 50 },
    finished_reason: "stop",
  });
  const parsedPreamble = parseAgyJsonEnvelope(preambleStdout, { expectStructured: true });
  assert.equal(parsedPreamble.ok, true);
  assert.deepEqual(parsedPreamble.structuredOutput, payload);

  const emptyRespStdout = JSON.stringify({
    conversation_id: "22222222-2222-2222-2222-222222222222",
    status: "SUCCESS",
    response: "",
    structured_output: payload,
    usage: { input_tokens: 80, output_tokens: 40 },
    finished_reason: "stop",
  });
  const parsedEmptyResp = parseAgyJsonEnvelope(emptyRespStdout, { expectStructured: true });
  assert.equal(parsedEmptyResp.ok, true);
  assert.deepEqual(parsedEmptyResp.structuredOutput, payload);

  const adapter = createAgyAdapter({ adapters: { agy: { binaryPath: "/bin/agy" } } });
  const res = await adapter.run({
    role: "paladin",
    promptFile: path.join(os.tmpdir(), "prompt-paladin.md"),
    cwd: os.tmpdir(),
    permissionMode: "read_only",
    outputSchemaPath: "review-report.schema.json",
    timeoutMs: 60_000,
    exec: async () => ({
      exitCode: 0,
      timedOut: false,
      durationMs: 120,
      stdoutText: emptyRespStdout,
      stderrText: "",
    }),
  });
  assert.equal(res.status, "ok");
  assert.deepEqual(res.structuredOutput, payload);
});

test("classifyAgyFailure and agy.run map AGY_ERROR fixtures, regex fallbacks, and empty exit-0", async () => {
  const adapter = createAgyAdapter({ adapters: { agy: { binaryPath: "/bin/agy" } } });
  const promptFile = path.join(os.tmpdir(), "prompt.md");

  const cases = [
    ["timeoutEnvelope", "timeout"],
    ["rateLimitedError", "rate_limited"],
    ["quotaExhaustedError", "quota_exhausted"],
    ["authError", "auth_error"],
    ["emptyResponseExitZero", "crash"],
  ];

  for (const [fixtureName, expectedStatus] of cases) {
    const fx = fixtures[fixtureName];
    const res = await adapter.run({
      role: "goldfish",
      promptFile,
      cwd: os.tmpdir(),
      permissionMode: "read_only",
      timeoutMs: 60_000,
      exec: async () => ({
        exitCode: fx.exitCode,
        timedOut: false,
        durationMs: 100,
        stdoutText: fx.stdout,
        stderrText: fx.stderr,
      }),
    });
    assert.equal(res.status, expectedStatus, `Expected ${fixtureName} -> ${expectedStatus}`);
  }

  // Invalid structured JSON on exit 0 maps to crash
  const invalidStructuredRes = await adapter.run({
    role: "paladin",
    promptFile,
    cwd: os.tmpdir(),
    permissionMode: "read_only",
    outputSchemaPath: "review-report.schema.json",
    timeoutMs: 60_000,
    exec: async () => ({
      exitCode: 0,
      timedOut: false,
      durationMs: 50,
      stdoutText: JSON.stringify({
        status: "OK",
        response: "Here is my review in prose rather than JSON.",
        usage: { input_tokens: 50, output_tokens: 20 },
      }),
      stderrText: "",
    }),
  });
  assert.equal(invalidStructuredRes.status, "crash");

  // Regex fallback checks without AGY_ERROR JSON
  assert.equal(classifyAgyFailure({ exitCode: null, timedOut: true, stderrText: "" }), "timeout");
  assert.equal(classifyAgyFailure({ exitCode: 1, stderrText: "RPC error: DEADLINE_EXCEEDED" }), "timeout");
  assert.equal(classifyAgyFailure({ exitCode: 1, stderrText: "HTTP 429 Retry-After: 15" }), "rate_limited");
  assert.equal(classifyAgyFailure({ exitCode: 1, stderrText: "RESOURCE_EXHAUSTED: quota exceeded" }), "quota_exhausted");
  assert.equal(classifyAgyFailure({ exitCode: 1, stderrText: "UNAUTHENTICATED: please login" }), "auth_error");
  assert.equal(classifyAgyFailure({ exitCode: 139, stderrText: "Segmentation fault" }), "crash");
});

test("buildAgentEnv + createAdapterExec enforce SCM/SSH isolation (Git 2.24 & 2.32), AGY_ACCOUNT passthrough, and redaction", async () => {
  const guildRoot = makeTempDir("guild-iso-root-");
  const logDir = path.join(guildRoot, "logs");
  const fakeXdg = path.join(guildRoot, "fake-xdg");
  fs.mkdirSync(path.join(fakeXdg, "git"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeXdg, "git", "config"),
    "[credential]\n\thelper = !echo leaked-xdg-helper\n[user]\n\tname = HostXdgUser\n",
    "utf8"
  );

  try {
    const runtimeDirs = ensureRuntimeDirs(guildRoot);
    const agy = getAdapter("agy", {
      adapters: { agy: { binaryPath: process.execPath } },
    });

    const { env, secretValues } = buildAgentEnv({
      baseEnv: {
        ...process.env,
        XDG_CONFIG_HOME: fakeXdg,
        AGY_ACCOUNT: "work-account",
        GH_TOKEN: "ghp_secretTokenValue1234567890",
        CUSTOM_TOKEN: "custom-secret-token-value",
      },
      requiredEnvVars: agy.requiredEnvVars(),
      runtimeDirs,
      secretEnvNames: ["CUSTOM_TOKEN"],
    });

    // AGY_ACCOUNT passed through; neutralizers enforced for Git >= 2.24 & >= 2.32
    assert.equal(env.AGY_ACCOUNT, "work-account");
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.CUSTOM_TOKEN, undefined);
    assert.equal(env.GH_CONFIG_DIR, runtimeDirs.emptyGhConfig);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.XDG_CONFIG_HOME, runtimeDirs.emptyGitConfigDir);
    assert.equal(env.GIT_CONFIG_GLOBAL, runtimeDirs.emptyGitConfigFile);
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(env.GIT_ASKPASS, "");
    assert.equal(env.SSH_AUTH_SOCK, "");
    assert.equal(env.GIT_CONFIG_COUNT, "2");
    assert.equal(env.GIT_CONFIG_KEY_0, "credential.helper");
    assert.equal(env.GIT_CONFIG_VALUE_0, "");
    assert.equal(env.GIT_CONFIG_KEY_1, "core.sshCommand");
    assert.equal(env.GIT_CONFIG_VALUE_1, env.GIT_SSH_COMMAND);

    const exec = createAdapterExec({
      cwd: guildRoot,
      env,
      secretValues,
      logDir,
      logPrefix: "iso",
    });

    // Verify git inside isolated env does not load fake XDG credential helper
    const gitCfg = await exec({
      command: "git",
      args: ["config", "--list"],
      timeoutMs: 10_000,
      logName: "git-cred",
    });
    assert.equal(gitCfg.exitCode, 0);
    assert.ok(!gitCfg.stdoutText.includes("leaked-xdg-helper"));
    assert.ok(!gitCfg.stdoutText.includes("HostXdgUser"));

    // Verify SSH transport fails fast under GIT_SSH_COMMAND neutralizer
    const sshFail = await exec({
      command: "git",
      args: ["ls-remote", "ssh://git@127.0.0.1:1/nonexistent/repo.git"],
      timeoutMs: 10_000,
      logName: "git-ssh",
    });
    assert.notEqual(sshFail.exitCode, 0);
    assert.equal(sshFail.timedOut, false);

    // Verify node subprocess via agy.run passes secret redaction to logDir
    const promptDir = path.join(guildRoot, "prompts");
    fs.mkdirSync(promptDir, { recursive: true });
    const promptFile = path.join(promptDir, "prompt.md");
    fs.writeFileSync(promptFile, "# Test", "utf8");

    const fakeAgyScript = path.join(guildRoot, "fake-agy.mjs");
    fs.writeFileSync(
      fakeAgyScript,
      [
        "console.log('AGY_ACCOUNT=' + process.env.AGY_ACCOUNT);",
        "console.error('leak check: ghp_secretTokenValue1234567890 and custom-secret-token-value');",
        `console.log(${JSON.stringify(fixtures.successText.stdout)});`,
      ].join("\n"),
      "utf8"
    );

    const runRes = await agy.run({
      role: "sage",
      promptFile,
      cwd: guildRoot,
      permissionMode: "read_only",
      timeoutMs: 60_000,
      exec: async ({ args, timeoutMs, logName }) =>
        exec({
          command: process.execPath,
          args: [fakeAgyScript, ...args],
          timeoutMs,
          logName,
        }),
    });

    assert.equal(runRes.status, "ok");
    assert.equal(runRes.resultText, "# Spec\n\nReady.");
    const stderrLog = fs.readFileSync(path.join(logDir, "iso-sage.stderr.log"), "utf8");
    assert.ok(!stderrLog.includes("ghp_secretTokenValue1234567890"));
    assert.ok(!stderrLog.includes("custom-secret-token-value"));
    assert.match(stderrLog, /\[REDACTED\]/);
  } finally {
    fs.rmSync(guildRoot, { recursive: true, force: true });
  }
});

test("buildAgentEnv preserves proxy and TLS CA bundle vars while stripping Antigravity session vars", () => {
  const guildRoot = makeTempDir("guild-tls-env-");
  try {
    const runtimeDirs = ensureRuntimeDirs(guildRoot);
    const { env } = buildAgentEnv({
      baseEnv: {
        PATH: process.env.PATH || "/usr/bin",
        HTTPS_PROXY: "http://proxy.local:8080",
        SSL_CERT_FILE: "C:/certs/ca-bundle.pem",
        NODE_EXTRA_CA_CERTS: "C:/certs/extra.pem",
        GH_TOKEN: "ghp_should_be_stripped",
        ANTIGRAVITY_APP_DATA_DIR: "C:/Users/example/.gemini/antigravity",
        AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP: "1",
      },
      requiredEnvVars: { passthrough: ["AGY_ACCOUNT"], secret: [] },
      runtimeDirs,
    });

    assert.equal(env.HTTPS_PROXY, "http://proxy.local:8080");
    assert.equal(env.SSL_CERT_FILE, "C:/certs/ca-bundle.pem");
    assert.equal(env.NODE_EXTRA_CA_CERTS, "C:/certs/extra.pem");
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.ANTIGRAVITY_APP_DATA_DIR, undefined);
    assert.equal(env.AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP, undefined);
    if (process.allowedNodeEnvironmentFlags?.has("--use-system-ca")) {
      assert.match(env.NODE_OPTIONS ?? "", /(?:^|\s)--use-system-ca(?:\s|$)/);
      const { env: env2 } = buildAgentEnv({
        baseEnv: env,
        requiredEnvVars: { passthrough: ["NODE_OPTIONS"], secret: [] },
        runtimeDirs,
      });
      const matches = (env2.NODE_OPTIONS ?? "").match(/--use-system-ca/g) ?? [];
      assert.equal(matches.length, 1);
    }
  } finally {
    fs.rmSync(guildRoot, { recursive: true, force: true });
  }
});

test("mock adapter executes scripted scenarios, GUILD_MOCK_SCENARIO_FILE, file edits, .env creation, and unauthorized commits", async () => {
  const repoDir = makeTempDir("guild-mock-repo-");
  const scenarioFile = path.join(repoDir, "scenario.json");
  const prevScenarioEnv = process.env.GUILD_MOCK_SCENARIO_FILE;
  resetMockScenario();

  try {
    runGit(repoDir, ["init"]);
    runGit(repoDir, ["config", "user.name", "Test User"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
    runGit(repoDir, ["add", "README.md"]);
    runGit(repoDir, ["commit", "-m", "chore: initial commit"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    // 1. In-memory setMockScenario
    const mock = getAdapter("mock");
    const probe = await mock.probe();
    assert.equal(probe.ok, true);
    assert.deepEqual(mock.requiredEnvVars(), {
      passthrough: ["GUILD_MOCK_SCENARIO_FILE"],
      secret: [],
    });

    setMockScenario([
      { status: "rate_limited", durationMs: 12, resultText: "" },
      {
        status: "ok",
        resultText: "Implemented change",
        mutateFiles: { "src/app.txt": "hello world\n" },
        createEnvFile: true,
        createGitCommit: "feat: unauthorized commit",
      },
      {
        status: "ok",
        structuredOutput: { verdict: "REQUEST_CHANGES", summary: "Fix bug", findings: [] },
      },
    ]);

    const r1 = await mock.run({ role: "sage", cwd: repoDir });
    assert.equal(r1.status, "rate_limited");
    assert.equal(r1.exitCode, 1);

    const r2 = await mock.run({ role: "artificer", cwd: repoDir });
    assert.equal(r2.status, "ok");
    assert.equal(r2.resultText, "Implemented change");
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.txt"), "utf8"), "hello world\n");
    assert.ok(fs.existsSync(path.join(repoDir, ".env")));
    const headAfterR2 = runGit(repoDir, ["rev-parse", "HEAD"]);
    assert.notEqual(headAfterR2, baseSha);

    const r3 = await mock.run({ role: "paladin", cwd: repoDir, outputSchemaPath: "schema.json" });
    assert.equal(r3.status, "ok");
    assert.deepEqual(r3.structuredOutput, {
      verdict: "REQUEST_CHANGES",
      summary: "Fix bug",
      findings: [],
    });

    // 2. GUILD_MOCK_SCENARIO_FILE fallback when queue is reset/empty
    resetMockScenario();
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify([
        { status: "quota_exhausted", exitCode: 1, resultText: "" },
        { status: "ok", resultText: "# Spec from file\n\nBody." },
      ]),
      "utf8"
    );
    process.env.GUILD_MOCK_SCENARIO_FILE = scenarioFile;

    const f1 = await mock.run({ role: "sage", cwd: repoDir });
    assert.equal(f1.status, "quota_exhausted");
    const f2 = await mock.run({ role: "sage", cwd: repoDir });
    assert.equal(f2.status, "ok");
    assert.equal(f2.resultText, "# Spec from file\n\nBody.");
  } finally {
    resetMockScenario();
    if (prevScenarioEnv === undefined) {
      delete process.env.GUILD_MOCK_SCENARIO_FILE;
    } else {
      process.env.GUILD_MOCK_SCENARIO_FILE = prevScenarioEnv;
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("agy.run preserves full normalized usage on timeout and ERROR envelopes", async () => {
  const adapter = createAgyAdapter({ adapters: { agy: { binaryPath: "/bin/agy" } } });
  const promptFile = path.join(os.tmpdir(), "prompt-timeout-usage.md");

  const partialTimeoutStdout = JSON.stringify({
    conversation_id: "88888888-8888-8888-8888-888888888888",
    status: "ERROR",
    response: "",
    error: "print timeout after 45s",
    duration_seconds: 45,
    num_turns: 1,
    usage: {
      input_tokens: 1500,
      output_tokens: 240,
      thinking_tokens: 180,
      cache_read_tokens: 400,
      total_tokens: 2320,
      cost_usd: 0.125,
    },
    finished_reason: "print_timeout",
  });

  const timeoutRes = await adapter.run({
    role: "artificer",
    promptFile,
    cwd: os.tmpdir(),
    permissionMode: "workspace_write",
    timeoutMs: 60_000,
    exec: async () => ({
      exitCode: 1,
      timedOut: false,
      durationMs: 45_000,
      stdoutText: partialTimeoutStdout,
      stderrText:
        'AGY_ERROR: {"short_error":"print timeout","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}',
    }),
  });

  assert.equal(timeoutRes.status, "timeout");
  assert.deepEqual(timeoutRes.usage, {
    inputTokens: 1500,
    outputTokens: 240,
    thinkingTokens: 180,
    cacheReadTokens: 400,
    totalTokens: 2320,
    costUsd: 0.125,
    estimated: false,
  });

  const rateLimitBurnStdout = JSON.stringify({
    conversation_id: "88888888-8888-8888-8888-888888888889",
    status: "ERROR",
    response: "",
    error: "HTTP 429 rate limit exceeded",
    usage: {
      input_tokens: 600,
      output_tokens: 20,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    },
    finished_reason: "error",
  });

  const rlRes = await adapter.run({
    role: "sage",
    promptFile,
    cwd: os.tmpdir(),
    permissionMode: "read_only",
    timeoutMs: 60_000,
    exec: async () => ({
      exitCode: 1,
      timedOut: false,
      durationMs: 1200,
      stdoutText: rateLimitBurnStdout,
      stderrText:
        'AGY_ERROR: {"short_error":"HTTP 429","status":"RESOURCE_EXHAUSTED","retryable":true,"reason":"rate_limited"}',
    }),
  });

  assert.equal(rlRes.status, "rate_limited");
  assert.deepEqual(rlRes.usage, {
    inputTokens: 600,
    outputTokens: 20,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 620,
    estimated: false,
  });
});

test("mock adapter normalizes ok default usage, omits usage on non-ok steps by default, and honors explicit step.usage", async () => {
  const mock = getAdapter("mock");
  resetMockScenario();

  try {
    // Default no-step fallback returns normalized 150 estimated tokens
    const fallbackRes = await mock.run({ role: "sage", cwd: os.tmpdir() });
    assert.equal(fallbackRes.status, "ok");
    assert.deepEqual(fallbackRes.usage, {
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 150,
      estimated: true,
    });

    setMockScenario([
      { status: "ok", resultText: "default ok" },
      { status: "rate_limited", resultText: "" },
      { status: "quota_exhausted", resultText: "" },
      { status: "timeout", resultText: "" },
      { status: "auth_error", resultText: "" },
      { status: "crash", resultText: "" },
      {
        status: "rate_limited",
        resultText: "",
        usage: { input_tokens: 300, output_tokens: 40, thinking_tokens: 10 },
      },
      { status: "ok", resultText: "unmeasured ok", usage: null },
      {
        status: "ok",
        resultText: "measured ok",
        usage: { inputTokens: 500, outputTokens: 100, estimated: false },
      },
    ]);

    const okDefault = await mock.run({ role: "sage", cwd: os.tmpdir() });
    assert.deepEqual(okDefault.usage, {
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 150,
      estimated: true,
    });

    for (const expectedStatus of ["rate_limited", "quota_exhausted", "timeout", "auth_error", "crash"]) {
      const errRes = await mock.run({ role: "sage", cwd: os.tmpdir() });
      assert.equal(errRes.status, expectedStatus);
      assert.equal(errRes.usage, undefined);
      assert.equal(Object.hasOwn(errRes, "usage"), false);
    }

    const explicitErrUsage = await mock.run({ role: "sage", cwd: os.tmpdir() });
    assert.equal(explicitErrUsage.status, "rate_limited");
    assert.deepEqual(explicitErrUsage.usage, {
      inputTokens: 300,
      outputTokens: 40,
      thinkingTokens: 10,
      cacheReadTokens: 0,
      totalTokens: 350,
      estimated: true,
    });

    const explicitNull = await mock.run({ role: "sage", cwd: os.tmpdir() });
    assert.equal(explicitNull.status, "ok");
    assert.equal(explicitNull.usage, undefined);
    assert.equal(Object.hasOwn(explicitNull, "usage"), false);

    const explicitMeasured = await mock.run({ role: "sage", cwd: os.tmpdir() });
    assert.equal(explicitMeasured.status, "ok");
    assert.deepEqual(explicitMeasured.usage, {
      inputTokens: 500,
      outputTokens: 100,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 600,
      estimated: false,
    });
  } finally {
    resetMockScenario();
  }
});

test("adapter container sandbox capability, POSIX --add-dir, containerBinaryPath resolution, and disableInnerSandbox", async () => {
  const agy = createAgyAdapter({
    adapters: {
      agy: {
        binaryPath: "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe",
        containerBinaryPath: "/opt/bin/agy-linux",
      },
    },
  });
  const mock = getAdapter("mock");

  assert.equal(agy.supportsContainerSandbox, true);
  assert.equal(mock.supportsContainerSandbox, false);

  const captured = [];
  const okExec = async (req) => {
    captured.push(req);
    return {
      exitCode: 0,
      timedOut: false,
      durationMs: 50,
      stdoutText: fixtures.successText.stdout,
      stderrText: "",
    };
  };

  // 1. Sandboxed run uses containerBinaryPath (never Windows host binaryPath) and POSIX --add-dir
  const res1 = await agy.run({
    role: "artificer",
    promptFile: "/guild-prompt/prompt-artificer-1.md",
    cwd: "/workspace",
    permissionMode: "workspace_write",
    sandboxed: true,
    timeoutMs: 60_000,
    exec: okExec,
  });
  assert.equal(res1.status, "ok");
  assert.equal(captured[0].command, "/opt/bin/agy-linux");
  assert.equal(captured[0].args[0], "--add-dir");
  assert.equal(captured[0].args[1], "/guild-prompt");
  assert.ok(captured[0].args.includes("--sandbox"));
  assert.ok(captured[0].args.includes("--disable-slash-commands"));

  // 2. request.containerBinaryPath overrides localConfig, and disableInnerSandbox omits --sandbox
  await agy.run({
    role: "artificer",
    promptFile: "/guild-prompt/prompt-artificer-2.md",
    cwd: "/workspace",
    permissionMode: "workspace_write",
    sandboxed: true,
    containerBinaryPath: "/usr/bin/agy-custom",
    disableInnerSandbox: true,
    timeoutMs: 60_000,
    exec: okExec,
  });
  assert.equal(captured[1].command, "/usr/bin/agy-custom");
  assert.equal(captured[1].args.includes("--sandbox"), false);
  assert.ok(captured[1].args.includes("--mode") && captured[1].args.includes("accept-edits"));
  assert.ok(captured[1].args.includes("--disable-slash-commands"));

  // 3. Without containerBinaryPath configured, sandboxed run defaults to "agy" (never Windows host binaryPath)
  const agyHostOnly = createAgyAdapter({
    adapters: { agy: { binaryPath: "C:\\Windows\\agy.exe" } },
  });
  await agyHostOnly.run({
    role: "artificer",
    promptFile: "/guild-prompt/prompt-artificer-3.md",
    cwd: "/workspace",
    permissionMode: "workspace_write",
    sandboxed: true,
    timeoutMs: 60_000,
    exec: okExec,
  });
  assert.equal(captured[2].command, "agy");
});
