import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MAX_CMD_SHIM_BYTES,
  MAX_SAFE_ERROR_CHARS,
  buildPromptWithInjectedSchema,
  buildSafeAdapterError,
  classifyCommonFailure,
  extractBalancedJsonObjects,
  extractStructuredJson,
  findBinaryInPathSync,
  findBinaryViaExec,
  parseJsonLines,
  parseLastJsonObject,
  parseNpmCmdShimTarget,
  resolveAdapterBinaryForProbe,
  resolveAdapterBinaryForRun,
  toExecTarget,
} from "../src/adapters/shared.mjs";

function makeTempDir(prefix = "guild-shared-adapter-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("parseNpmCmdShimTarget and toExecTarget unwrap Windows npm/pnpm/yarn .cmd shims and reject bad/oversized shims", () => {
  const tmp = makeTempDir();
  try {
    // 1. Standard npm .cmd shim with %dp0%, spaces in path, and intermediate Node CLI flags
    const spacedScript = path.join(tmp, "node_modules", "my org", "cli pkg", "bin", "cli.js");
    fs.mkdirSync(path.dirname(spacedScript), { recursive: true });
    fs.writeFileSync(spacedScript, "console.log('ok');\n", "utf8");

    const npmShim = path.join(tmp, "gemini.cmd");
    fs.writeFileSync(
      npmShim,
      [
        "@ECHO off",
        "SET dp0=%~dp0",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --no-warnings "%dp0%\\node_modules\\my org\\cli pkg\\bin\\cli.js" %*',
      ].join("\r\n"),
      "utf8"
    );

    assert.equal(parseNpmCmdShimTarget(npmShim), spacedScript);
    const target1 = toExecTarget(npmShim, { platform: "win32", adapterName: "gemini" });
    assert.equal(target1.ok, true);
    if (target1.ok) {
      assert.equal(target1.command, process.execPath);
      assert.deepEqual(target1.prefixArgs, [spacedScript]);
      assert.equal(target1.binaryPath, spacedScript);
      assert.equal(target1.shimPath, npmShim);
    }

    // 2. %~dp0 shim with forward slashes and .mjs extension
    const mjsScript = path.join(tmp, "dist", "entry.mjs");
    fs.mkdirSync(path.dirname(mjsScript), { recursive: true });
    fs.writeFileSync(mjsScript, "export {};\n", "utf8");

    const tildeShim = path.join(tmp, "codex.cmd");
    fs.writeFileSync(tildeShim, '@node "%~dp0/dist/entry.mjs" %*\r\n', "utf8");
    assert.equal(parseNpmCmdShimTarget(tildeShim), mjsScript);

    // 3. Direct .mjs/.js script target unwraps to process.execPath
    const directScriptTarget = toExecTarget(mjsScript, { platform: "win32", adapterName: "codex" });
    assert.equal(directScriptTarget.ok, true);
    if (directScriptTarget.ok) {
      assert.equal(directScriptTarget.command, process.execPath);
      assert.deepEqual(directScriptTarget.prefixArgs, [mjsScript]);
    }

    // 4. Non-Node .cmd batch file rejected with actionable error
    const nonNodeShim = path.join(tmp, "plain.cmd");
    fs.writeFileSync(nonNodeShim, "@echo off\r\necho hello\r\n", "utf8");
    assert.equal(parseNpmCmdShimTarget(nonNodeShim), null);
    const badTarget = toExecTarget(nonNodeShim, { platform: "win32", adapterName: "codex" });
    assert.equal(badTarget.ok, false);
    if (!badTarget.ok) {
      assert.match(badTarget.error, /shell: false/i);
      assert.match(badTarget.error, /adapters\.codex\.binaryPath/);
    }

    // 5. Oversized (> 16 KB) .cmd file rejected without parsing
    const bigShim = path.join(tmp, "oversized.cmd");
    const padding = "REM " + "A".repeat(MAX_CMD_SHIM_BYTES) + "\r\n";
    fs.writeFileSync(bigShim, `${padding}node "%dp0%\\dist\\entry.mjs" %*\r\n`, "utf8");
    assert.equal(parseNpmCmdShimTarget(bigShim), null);
    const oversizedTarget = toExecTarget(bigShim, { platform: "win32", adapterName: "gemini" });
    assert.equal(oversizedTarget.ok, false);

    // 6. .ps1 PowerShell script rejected on win32
    const ps1Target = toExecTarget(path.join(tmp, "gemini.ps1"), {
      platform: "win32",
      adapterName: "gemini",
    });
    assert.equal(ps1Target.ok, false);
    if (!ps1Target.ok) {
      assert.match(ps1Target.error, /PowerShell/i);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("findBinaryInPathSync and findBinaryViaExec skip extensionless POSIX shims and .ps1 on win32, prefer .exe/.com, and fall back to parseable .cmd", async () => {
  const tmp = makeTempDir();
  try {
    const npmBin = path.join(tmp, "npm-bin");
    const nativeBin = path.join(tmp, "native-bin");
    fs.mkdirSync(npmBin, { recursive: true });
    fs.mkdirSync(nativeBin, { recursive: true });

    const entryJs = path.join(npmBin, "node_modules", "tool", "cli.js");
    fs.mkdirSync(path.dirname(entryJs), { recursive: true });
    fs.writeFileSync(entryJs, "console.log('tool');\n", "utf8");

    // npm installs extensionless POSIX script, .ps1, and .cmd in the same directory
    const posixShim = path.join(npmBin, "mycli");
    const ps1Shim = path.join(npmBin, "mycli.ps1");
    const cmdShim = path.join(npmBin, "mycli.cmd");
    fs.writeFileSync(posixShim, "#!/bin/sh\nexec node cli.js\n", "utf8");
    fs.writeFileSync(ps1Shim, "# pwsh\n", "utf8");
    fs.writeFileSync(cmdShim, '@"%_prog%" "%dp0%\\node_modules\\tool\\cli.js" %*\r\n', "utf8");

    // Only npmBin on PATH -> skips extensionless and .ps1, selects parseable .cmd
    const foundCmd = findBinaryInPathSync("mycli", {
      platform: "win32",
      env: { PATH: npmBin },
    });
    assert.equal(foundCmd, cmdShim);

    // When nativeBin also has .exe, .exe takes precedence over .cmd
    const exePath = path.join(nativeBin, "mycli.exe");
    fs.writeFileSync(exePath, "MZ", "utf8");
    const foundExe = findBinaryInPathSync("mycli", {
      platform: "win32",
      env: { PATH: `${npmBin};${nativeBin}` },
    });
    assert.equal(foundExe, exePath);

    // where.exe returning extensionless first, then .ps1, then .cmd -> selects .cmd
    const viaWhereCmd = await findBinaryViaExec(
      async (req) => {
        assert.equal(req.command, "where.exe");
        return {
          exitCode: 0,
          durationMs: 5,
          timedOut: false,
          stdoutText: `${posixShim}\r\n${ps1Shim}\r\n${cmdShim}\r\n`,
          stderrText: "",
        };
      },
      "mycli",
      { platform: "win32" }
    );
    assert.equal(viaWhereCmd, cmdShim);

    // where.exe returning extensionless, .cmd, and .exe -> prefers .exe
    const viaWhereExe = await findBinaryViaExec(
      async () => ({
        exitCode: 0,
        durationMs: 5,
        timedOut: false,
        stdoutText: `${posixShim}\r\n${cmdShim}\r\n${exePath}\r\n`,
        stderrText: "",
      }),
      "mycli",
      { platform: "win32" }
    );
    assert.equal(viaWhereExe, exePath);

    // resolveAdapterBinaryForProbe & ForRun return { ok: false, error } without throwing on bad shim
    const badCmd = path.join(tmp, "broken.cmd");
    fs.writeFileSync(badCmd, "@echo off\r\necho broken\r\n", "utf8");
    const probeBad = await resolveAdapterBinaryForProbe({
      exec: async () => ({ exitCode: 1, durationMs: 1, timedOut: false, stdoutText: "", stderrText: "" }),
      adapterName: "gemini",
      configuredPath: badCmd,
      binaryName: "gemini",
      platform: "win32",
    });
    assert.equal(probeBad.ok, false);

    const runBad = resolveAdapterBinaryForRun({
      adapterName: "gemini",
      configuredPath: badCmd,
      binaryName: "gemini",
      platform: "win32",
    });
    assert.equal(runBad.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseLastJsonObject, parseJsonLines, extractBalancedJsonObjects, and extractStructuredJson handle noisy multi-line output and reject non-objects", () => {
  const noisyPretty = [
    "Bootstrapping CLI...",
    "Notice: stray { brace in startup log",
    "{",
    '  "response": "value with { braces } and \\"quotes\\"",',
    '  "ok": true',
    "}",
  ].join("\n");

  const parsed = parseLastJsonObject(noisyPretty);
  assert.deepEqual(parsed, {
    response: 'value with { braces } and "quotes"',
    ok: true,
  });

  const objects = extractBalancedJsonObjects('prefix { invalid\n{"a": 1}\ntext {"b": "x}y"}');
  assert.deepEqual(objects, [{ a: 1 }, { b: "x}y" }]);

  const lines = parseJsonLines('not json\n{"type":"a"}\n[1,2]\n{"type":"b"}\n');
  assert.deepEqual(lines, [{ type: "a" }, { type: "b" }]);

  // Direct plain object
  const direct = extractStructuredJson('{"verdict":"APPROVE"}');
  assert.equal(direct.ok, true);
  if (direct.ok) {
    assert.deepEqual(direct.value, { verdict: "APPROVE" });
  }

  // Multiple fenced blocks -> last valid plain object wins
  const multiFence = [
    "Example snippet:",
    "```json",
    '{"example": true}',
    "```",
    "Final report:",
    "```json",
    '{"verdict": "APPROVE", "summary": "Final", "findings": []}',
    "```",
  ].join("\n");
  const fenced = extractStructuredJson(multiFence);
  assert.equal(fenced.ok, true);
  if (fenced.ok) {
    assert.deepEqual(fenced.value, { verdict: "APPROVE", summary: "Final", findings: [] });
  }

  // Prose-wrapped JSON with unmatched { in leading prose and braces inside string values
  const proseWrapped =
    'Here is { my analysis:\n{"verdict":"REQUEST_CHANGES","summary":"Fix {x} in parser","findings":[]}';
  const proseRes = extractStructuredJson(proseWrapped);
  assert.equal(proseRes.ok, true);
  if (proseRes.ok) {
    assert.equal(proseRes.value.verdict, "REQUEST_CHANGES");
    assert.equal(proseRes.value.summary, "Fix {x} in parser");
  }

  // Arrays, primitives, and malformed JSON are rejected
  for (const invalid of ["", "[]", "[1, 2]", '"hello"', "42", "true", "null", "{broken"]) {
    const res = extractStructuredJson(invalid);
    assert.equal(res.ok, false, `Expected extractStructuredJson(${JSON.stringify(invalid)}) to fail`);
  }
});

test("buildPromptWithInjectedSchema appends schema instructions without mutating source files", () => {
  const tmp = makeTempDir();
  try {
    const schemaPath = path.join(tmp, "schema.json");
    const schemaContent = '{"type":"object","required":["verdict"]}';
    fs.writeFileSync(schemaPath, schemaContent, "utf8");

    const prompt = "# Review Task\n\nInspect the diff.";
    const injected = buildPromptWithInjectedSchema(prompt, schemaPath);

    assert.ok(injected.startsWith("# Review Task\n\nInspect the diff."));
    assert.ok(injected.includes("## Required JSON Output Schema"));
    assert.ok(injected.includes('"verdict"'));
    // Original schema file remains untouched
    assert.equal(fs.readFileSync(schemaPath, "utf8"), schemaContent);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("classifyCommonFailure enforces quota vs rate-limit precedence and avoids false positives on unanchored numbers", () => {
  // Timeout takes top priority
  assert.equal(classifyCommonFailure({ timedOut: true, diagnosticsText: "HTTP 429" }), "timeout");
  assert.equal(classifyCommonFailure({ diagnosticsText: "DEADLINE_EXCEEDED: timed out" }), "timeout");

  // OpenAI 429 insufficient_quota -> quota_exhausted (NOT rate_limited)
  assert.equal(
    classifyCommonFailure({
      diagnosticsText: "HTTP 429: You exceeded your current quota (insufficient_quota)",
    }),
    "quota_exhausted"
  );
  assert.equal(
    classifyCommonFailure({ diagnosticsText: "error_max_budget_usd reached" }),
    "quota_exhausted"
  );

  // Gemini per-minute 429 RESOURCE_EXHAUSTED -> rate_limited
  assert.equal(
    classifyCommonFailure({
      diagnosticsText:
        "RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Generate Content API requests per minute'",
    }),
    "rate_limited"
  );
  assert.equal(
    classifyCommonFailure({
      diagnosticsText: "RESOURCE_EXHAUSTED: transient capacity issue",
      retryable: true,
    }),
    "rate_limited"
  );

  // Non-retryable daily RESOURCE_EXHAUSTED -> quota_exhausted
  assert.equal(
    classifyCommonFailure({
      diagnosticsText: "RESOURCE_EXHAUSTED: Daily quota limit exceeded",
      retryable: false,
    }),
    "quota_exhausted"
  );

  // Auth errors
  assert.equal(
    classifyCommonFailure({ diagnosticsText: "HTTP 401 Unauthorized: invalid_api_key" }),
    "auth_error"
  );
  assert.equal(
    classifyCommonFailure({ diagnosticsText: "UNAUTHENTICATED: API_KEY_INVALID" }),
    "auth_error"
  );

  // Unanchored numbers in stack traces must NOT false-positive as rate_limited or auth_error
  assert.equal(
    classifyCommonFailure({
      diagnosticsText: "TypeError: Cannot read properties of undefined at src/cli.mjs:429:12",
    }),
    "crash"
  );
  assert.equal(
    classifyCommonFailure({
      diagnosticsText: "listen EADDRINUSE on port 529 while opening socket 401",
    }),
    "crash"
  );
});

test("buildSafeAdapterError redacts embedded secrets and bounds message length", () => {
  const err = buildSafeAdapterError({
    adapterName: "claude",
    status: "auth_error",
    exitCode: 1,
    detail: `Invalid key sk-ant-secretValue1234567890 and token ya29.a0AfB_byCdefghijklmnop0123456789 and ${"x".repeat(700)}`,
  });

  assert.equal(err.includes("sk-ant-secretValue1234567890"), false);
  assert.equal(err.includes("ya29.a0AfB_byCdefghijklmnop0123456789"), false);
  assert.ok(err.includes("[REDACTED]"));
  assert.ok(err.length <= MAX_SAFE_ERROR_CHARS);
  assert.ok(err.endsWith("..."));
});
