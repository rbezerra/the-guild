import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  collectSecretValues,
  redact,
  createRedactingLineTransform,
} from "../src/core/redactor.mjs";
import {
  ensureRuntimeDirs,
  buildAgentEnv,
  killProcessTree,
  spawnProcess,
  createAdapterExec,
  cleanupDockerContainers,
  removeDockerContainer,
} from "../src/core/process.mjs";

function makeTempDir(prefix = "guild-sec-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("collectSecretValues registers GH_TOKEN/GITHUB_TOKEN and secretNames >= 8 chars", () => {
  const env = {
    GH_TOKEN: "ghp_1234567890abcdefghij12",
    GITHUB_TOKEN: "short",
    CUSTOM_API_KEY: "super-secret-value",
    TOO_SHORT: "1234567",
    EMPTY: "",
    OTHER_UNLISTED: "not-registered-secret",
  };
  const collected = collectSecretValues(env, ["CUSTOM_API_KEY", "TOO_SHORT", "EMPTY", "MISSING"]);
  assert.deepEqual(new Set(collected), new Set(["ghp_1234567890abcdefghij12", "super-secret-value"]));
});

test("redact scrubs GitHub, tightened sk-, AIza, Bearer, postgres URLs, and PEM blocks", () => {
  const input = [
    "ghp: ghp_AbCdEf0123456789GhIjKlMn",
    "gho: gho_AbCdEf0123456789GhIjKlMn",
    "ghu: ghu_AbCdEf0123456789GhIjKlMn",
    "ghs: ghs_AbCdEf0123456789GhIjKlMn",
    "ghr: ghr_AbCdEf0123456789GhIjKlMn",
    "pat: github_pat_11AAAAAA_0123456789abcdefghij",
    "openai: sk-proj-AbCdEf0123456789_xyz",
    "not-secret: disk-partition-manager-tool and task-implementation-plan",
    "google: AIzaSyD_0123456789abcdefGhIj",
    "google-oauth: ya29.a0AfB_byCdefghijklmnop0123456789",
    "google-oauth-short: ya29.short",
    "auth: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "prose: Bearer ok and bearer authentication should stay",
    "db1: postgres://appuser:s3cr3tPass!@db.internal:5432/prod_db",
    "db2: postgresql://admin:p4ss%40word@localhost/dev",
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAsomethingSecretBase64Line1",
    "MIIEowIBAAKCAQEAsomethingSecretBase64Line2",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");

  const out = redact(input);

  assert.ok(!out.includes("ghp_AbCdEf"));
  assert.ok(!out.includes("gho_AbCdEf"));
  assert.ok(!out.includes("ghu_AbCdEf"));
  assert.ok(!out.includes("ghs_AbCdEf"));
  assert.ok(!out.includes("ghr_AbCdEf"));
  assert.ok(!out.includes("github_pat_11"));
  assert.ok(!out.includes("sk-proj-AbCdEf"));
  assert.ok(out.includes("disk-partition-manager-tool"));
  assert.ok(out.includes("task-implementation-plan"));
  assert.ok(!out.includes("AIzaSyD_"));
  assert.ok(!out.includes("ya29.a0AfB_byCdefghijklmnop0123456789"));
  assert.ok(out.includes("google-oauth: [REDACTED]"));
  assert.ok(out.includes("google-oauth-short: ya29.short"));
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  assert.ok(out.includes("Bearer [REDACTED]"));
  assert.ok(out.includes("bearer authentication should stay"));
  assert.ok(out.includes("postgres://[REDACTED]@db.internal:5432/prod_db"));
  assert.ok(out.includes("postgresql://[REDACTED]@localhost/dev"));
  assert.ok(!out.includes("s3cr3tPass!"));
  assert.ok(!out.includes("somethingSecretBase64Line1"));
  assert.ok(!out.includes("BEGIN RSA PRIVATE KEY"));
});

test("redact scrubs literal, JSON-escaped, and URL-encoded secret variants with >= 8 char guard", () => {
  const complexSecret = 'my/secret+"line1"\nline2';
  const shortSecret = "1234567"; // 7 chars: must NOT be redacted

  const jsonEscaped = JSON.stringify(complexSecret).slice(1, -1);
  const urlEscaped = encodeURIComponent(complexSecret);

  const input = [
    `literal=${complexSecret}`,
    `json=${jsonEscaped}`,
    `url=${urlEscaped}`,
    `short=${shortSecret}`,
  ].join(" | ");

  const out = redact(input, [complexSecret, shortSecret]);
  assert.ok(!out.includes(complexSecret));
  assert.ok(!out.includes(jsonEscaped));
  assert.ok(!out.includes(urlEscaped));
  assert.ok(out.includes("short=1234567"));
});

test("createRedactingLineTransform handles chunk-split secrets and PEM blocks", () => {
  const lines = [];
  const xform = createRedactingLineTransform(["my-custom-secret-123"], (line) => lines.push(line));

  xform.push("token=ghp_12345");
  xform.push("67890abcdefghij12345\n");
  xform.push("before -----BEGIN EC PRIVATE KEY-----\n");
  xform.push("Base64KeyLine1\nBase64KeyLine2\n");
  xform.push("-----END EC PRIVATE KEY----- after\n");
  xform.push("trailing my-custom-secret-123");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "token=[REDACTED]");
  assert.equal(lines[1], "before [REDACTED] after");

  xform.flush();
  assert.equal(lines.length, 3);
  assert.equal(lines[2], "trailing [REDACTED]");
});

test("createRedactingLineTransform enforces 64 KB cap with 256-byte overlap tail", () => {
  const lines = [];
  const xform = createRedactingLineTransform([], (line) => lines.push(line));

  // Place the start of a ghp_ token inside the last 256 bytes of the 65536-byte chunk,
  // and finish it in the second chunk so it spans the 65536-byte forced flush boundary.
  const secretPart1 = "ghp_1234567890"; // 14 chars
  const secretPart2 = "abcdefghij1234567890"; // 20 chars -> full token is 34 chars
  const padLen = 65536 - secretPart1.length;
  const chunk1 = "A".repeat(padLen) + secretPart1;
  const chunk2 = secretPart2 + "_done\n";

  xform.push(chunk1);
  // Forced flush should emit 65536 - 256 = 65280 bytes, keeping the 256-byte tail containing secretPart1.
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, 65536 - 256);
  assert.ok(!lines[0].includes("ghp_"));

  xform.push(chunk2);
  xform.flush();
  assert.equal(lines.length, 2);
  assert.ok(!lines[1].includes("ghp_1234567890"));
  assert.ok(lines[1].includes("[REDACTED]_done"));
});

test("createRedactingLineTransform caps active PEM blocks at 32768 bytes", () => {
  const lines = [];
  const xform = createRedactingLineTransform([], (line) => lines.push(line));

  xform.push("-----BEGIN OPENSSH PRIVATE KEY-----\n");
  // Push 34 KB of lines without an END marker.
  const line1k = "B".repeat(1023) + "\n";
  for (let i = 0; i < 34; i += 1) {
    xform.push(line1k);
  }
  // Should have flushed once the 32768-byte cap was reached, before EOF/flush.
  assert.ok(lines.length > 0, "expected 32 KB PEM cap to flush before EOF");

  // Subsequent normal lines must still be redacted.
  xform.push("after ghp_1234567890abcdefghij12345\n");
  xform.flush();
  assert.ok(lines.some((l) => l === "after [REDACTED]"));
});

test("ensureRuntimeDirs creates .runtime isolation directories and empty-gitconfig file", () => {
  const tmp = makeTempDir();
  try {
    const dirs = ensureRuntimeDirs(tmp);
    assert.ok(fs.statSync(dirs.emptyGhConfig).isDirectory());
    assert.ok(fs.statSync(dirs.emptyGitConfigDir).isDirectory());
    assert.ok(fs.statSync(dirs.emptyHooksDir).isDirectory());
    assert.ok(fs.statSync(dirs.emptyGitConfigFile).isFile());
    assert.equal(fs.readFileSync(dirs.emptyGitConfigFile, "utf8"), "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildAgentEnv forwards allowlisted vars, neutralizes Git/GH/SSH, and collects secrets", async () => {
  const tmp = makeTempDir();
  try {
    const runtimeDirs = ensureRuntimeDirs(tmp);
    const baseEnv = {
      PATH: process.env.PATH,
      HOME: "/tmp/home",
      TMPDIR: "/tmp",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      GH_TOKEN: "ghp_hosttoken12345678901234",
      AGY_ACCOUNT: "work",
      ADAPTER_KEY: "adapter-secret-value-123",
      LOCAL_CUSTOM_SECRET: "local-secret-value-999",
      UNRELATED_HOST_VAR: "must-not-leak",
    };

    const { env, secretValues } = buildAgentEnv({
      baseEnv,
      requiredEnvVars: {
        passthrough: ["AGY_ACCOUNT"],
        secret: ["ADAPTER_KEY"],
      },
      runtimeDirs,
      secretEnvNames: ["LOCAL_CUSTOM_SECRET"],
    });

    assert.equal(env.AGY_ACCOUNT, "work");
    assert.equal(env.ADAPTER_KEY, "adapter-secret-value-123");
    assert.equal(env.UNRELATED_HOST_VAR, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.LOCAL_CUSTOM_SECRET, undefined);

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

    assert.ok(secretValues.includes("ghp_hosttoken12345678901234"));
    assert.ok(secretValues.includes("adapter-secret-value-123"));
    assert.ok(secretValues.includes("local-secret-value-999"));

    // Verify real git CLI sees zero credential helpers / host config under built env
    const gitRes = await spawnProcess({
      command: "git",
      args: ["config", "--list"],
      cwd: tmp,
      env,
      timeoutMs: 5000,
    });
    assert.equal(gitRes.exitCode, 0);
    assert.ok(!gitRes.stdoutText.includes("credential.helper=manager"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("spawnProcess pipes stdin, streams redacted logs, caps memory at 4 MB, and enforces timeouts", async () => {
  const tmp = makeTempDir();
  try {
    const stdoutLog = path.join(tmp, "logs", "out.log");
    const stderrLog = path.join(tmp, "logs", "err.log");
    const verboseLines = [];
    const secret = "super-secret-token-xyz";

    const res = await spawnProcess({
      command: process.execPath,
      args: [
        "-e",
        [
          "let buf = '';",
          "process.stdin.on('data', d => buf += d);",
          "process.stdin.on('end', () => {",
          "  console.log('stdin:' + buf.trim());",
          "  console.log('leak:' + process.env.TEST_SECRET);",
          "  console.error('err:ghp_1234567890abcdefghij12345');",
          "});",
        ].join(" "),
      ],
      cwd: tmp,
      env: { ...process.env, TEST_SECRET: secret },
      stdinText: "hello-guild\n",
      timeoutMs: 5000,
      stdoutFile: stdoutLog,
      stderrFile: stderrLog,
      secretValues: [secret],
      onVerboseLine: (line, stream) => verboseLines.push({ stream, line }),
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.ok(res.stdoutText.includes("stdin:hello-guild"));

    const outFileText = fs.readFileSync(stdoutLog, "utf8");
    const errFileText = fs.readFileSync(stderrLog, "utf8");
    assert.ok(outFileText.includes("stdin:hello-guild"));
    assert.ok(outFileText.includes("leak:[REDACTED]"));
    assert.ok(!outFileText.includes(secret));
    assert.ok(errFileText.includes("err:[REDACTED]"));
    assert.ok(!errFileText.includes("ghp_1234567890"));
    assert.ok(verboseLines.some((v) => v.stream === "stdout" && v.line === "leak:[REDACTED]"));
    assert.ok(verboseLines.some((v) => v.stream === "stderr" && v.line === "err:[REDACTED]"));

    // 4 MB memory cap check
    const bigRes = await spawnProcess({
      command: process.execPath,
      args: ["-e", "process.stdout.write('X'.repeat(5 * 1024 * 1024))"],
      cwd: tmp,
      env: process.env,
      timeoutMs: 10000,
    });
    assert.equal(bigRes.exitCode, 0);
    assert.equal(Buffer.byteLength(bigRes.stdoutText, "utf8"), 4 * 1024 * 1024);

    // Timeout + process tree termination
    const timeoutRes = await spawnProcess({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
      cwd: tmp,
      env: process.env,
      timeoutMs: 150,
    });
    assert.equal(timeoutRes.timedOut, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "spawnProcess rejects .cmd/.bat shims on Windows",
  { skip: process.platform !== "win32" },
  async () => {
    const tmp = makeTempDir();
    try {
      const shimPath = path.join(tmp, "mytool.cmd");
      fs.writeFileSync(shimPath, "@echo off\r\necho hi\r\n", "utf8");

      await assert.rejects(
        () =>
          spawnProcess({
            command: shimPath,
            args: [],
            cwd: tmp,
            env: process.env,
            timeoutMs: 2000,
          }),
        /\.cmd|\.bat|batch shim/i
      );

      await assert.rejects(
        () =>
          spawnProcess({
            command: "mytool",
            args: [],
            cwd: tmp,
            env: { ...process.env, PATH: tmp, PATHEXT: ".EXE;.CMD;.BAT" },
            timeoutMs: 2000,
          }),
        /\.cmd|\.bat|batch shim/i
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);

test("killProcessTree treats non-existent PID as non-fatal", async () => {
  await assert.doesNotReject(() => killProcessTree(9999999));
});

test("createAdapterExec manages optional log files and redacts output", async () => {
  const tmp = makeTempDir();
  try {
    const secret = "adapter-exec-secret-12345";

    const nullLogExec = createAdapterExec({
      cwd: tmp,
      env: process.env,
      secretValues: [secret],
      logDir: null,
    });
    const probeRes = await nullLogExec({
      command: process.execPath,
      args: ["-e", "console.log('probe-ok')"],
      timeoutMs: 5000,
    });
    assert.equal(probeRes.exitCode, 0);
    assert.equal(probeRes.stdoutText.trim(), "probe-ok");

    const logDir = path.join(tmp, "exec-logs");
    const loggedExec = createAdapterExec({
      cwd: tmp,
      env: process.env,
      secretValues: [secret],
      logDir,
      logPrefix: "sage",
    });
    await loggedExec({
      command: process.execPath,
      args: ["-e", `console.log(${JSON.stringify(secret)})`],
      timeoutMs: 5000,
      logName: "draft",
    });

    const stdoutFile = path.join(logDir, "sage-draft.stdout.log");
    assert.ok(fs.existsSync(stdoutFile));
    assert.equal(fs.readFileSync(stdoutFile, "utf8").trim(), "[REDACTED]");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cleanupDockerContainers removes labeled containers best-effort", async () => {
  const calls = [];
  const res = await cleanupDockerContainers("quest-123", {
    exec: async ({ command, args }) => {
      calls.push([command, ...args]);
      if (args[0] === "ps") {
        return { exitCode: 0, stdoutText: "abc123\ndef456\n", stderrText: "" };
      }
      return { exitCode: 0, stdoutText: "abc123\ndef456\n", stderrText: "" };
    },
  });

  assert.deepEqual(res, { removed: ["abc123", "def456"] });
  assert.deepEqual(calls, [
    ["docker", "ps", "-q", "--filter", "label=guild.quest=quest-123"],
    ["docker", "rm", "-f", "abc123", "def456"],
  ]);

  const failSafe = await cleanupDockerContainers("quest-404", {
    exec: async () => {
      throw new Error("docker unavailable");
    },
  });
  assert.deepEqual(failSafe, { removed: [] });
});

test("ensureRuntimeDirs provisions emptyGitMaskDir and 0-byte emptyGitMaskFile and fails closed if tampered", () => {
  const tmp = makeTempDir("guild-mask-test-");
  try {
    const dirs = ensureRuntimeDirs(tmp);
    assert.ok(fs.lstatSync(dirs.emptyGitMaskDir).isDirectory());
    assert.deepEqual(fs.readdirSync(dirs.emptyGitMaskDir), []);
    assert.ok(fs.lstatSync(dirs.emptyGitMaskFile).isFile());
    assert.equal(fs.lstatSync(dirs.emptyGitMaskFile).size, 0);

    // Non-empty emptyGitMaskDir fails closed
    fs.writeFileSync(path.join(dirs.emptyGitMaskDir, "tamper.txt"), "x", "utf8");
    assert.throws(
      () => ensureRuntimeDirs(tmp),
      (err) => err?.code === "SANDBOX_INVALID_MASK_ASSET"
    );
    fs.rmSync(path.join(dirs.emptyGitMaskDir, "tamper.txt"), { force: true });

    // Non-empty emptyGitMaskFile fails closed
    fs.writeFileSync(dirs.emptyGitMaskFile, "non-empty", "utf8");
    assert.throws(
      () => ensureRuntimeDirs(tmp),
      (err) => err?.code === "SANDBOX_INVALID_MASK_ASSET"
    );

    // Symlinked emptyGitMaskDir fails closed
    fs.rmSync(dirs.emptyGitMaskFile, { force: true });
    fs.rmSync(dirs.emptyGitMaskDir, { recursive: true, force: true });
    const dummyDir = path.join(tmp, "dummy-target");
    fs.mkdirSync(dummyDir, { recursive: true });
    fs.symlinkSync(
      dummyDir,
      dirs.emptyGitMaskDir,
      process.platform === "win32" ? "junction" : "dir"
    );
    assert.throws(
      () => ensureRuntimeDirs(tmp),
      (err) => err?.code === "SANDBOX_INVALID_MASK_ASSET"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cleanupDockerContainers includeStopped uses ps -aq and removeDockerContainer removes named containers best-effort", async () => {
  const calls = [];
  const res = await cleanupDockerContainers("quest-789", {
    includeStopped: true,
    exec: async ({ command, args }) => {
      calls.push([command, ...args]);
      if (args[0] === "ps") {
        return { exitCode: 0, stdoutText: "stopped1\nrunning2\n", stderrText: "" };
      }
      return { exitCode: 0, stdoutText: "stopped1\nrunning2\n", stderrText: "" };
    },
  });
  assert.deepEqual(res, { removed: ["stopped1", "running2"] });
  assert.deepEqual(calls, [
    ["docker", "ps", "-aq", "--filter", "label=guild.quest=quest-789"],
    ["docker", "rm", "-f", "stopped1", "running2"],
  ]);

  const rmCalls = [];
  const rmOk = await removeDockerContainer("guild-sbx-12345678-art-abcdef", {
    exec: async ({ command, args }) => {
      rmCalls.push([command, ...args]);
      return { exitCode: 0, timedOut: false, stdoutText: "guild-sbx-12345678-art-abcdef\n", stderrText: "" };
    },
  });
  assert.equal(rmOk.removed, true);
  assert.deepEqual(rmCalls, [["docker", "rm", "-f", "guild-sbx-12345678-art-abcdef"]]);

  const rmErr = await removeDockerContainer("missing-container", {
    exec: async () => {
      throw new Error("daemon offline");
    },
  });
  assert.equal(rmErr.removed, false);
});
