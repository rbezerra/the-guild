import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { ensureRuntimeDirs } from "../src/core/process.mjs";
import { createRedactingLineTransform } from "../src/core/redactor.mjs";
import {
  buildContainerEnv,
  buildDockerRunArgs,
  buildSandboxContainerName,
  createContainerizedAdapterExec,
  inspectGitMaskMode,
  parseSandboxCliFlags,
  probeSandboxPrerequisites,
  resolveContainerUser,
  toDockerPosixPath,
  validateContainerMounts,
} from "../src/core/sandbox.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-sandbox-unit-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("sandbox .git mask detection and path helpers", () => {
  it("inspectGitMaskMode classifies directory, regular file, missing, and rejects symlinked .git", () => {
    const tmp = makeTempDir();

    // 1. Standard checkout (.git directory)
    const dirRepo = path.join(tmp, "dir-repo");
    fs.mkdirSync(path.join(dirRepo, ".git"), { recursive: true });
    assert.deepEqual(inspectGitMaskMode(dirRepo), { kind: "directory" });

    // 2. Linked git worktree (.git regular pointer file)
    const wtRepo = path.join(tmp, "wt-repo");
    fs.mkdirSync(wtRepo, { recursive: true });
    const dotGitFile = path.join(wtRepo, ".git");
    const originalPointer = "gitdir: /some/repo/.git/worktrees/wt-1\n";
    fs.writeFileSync(dotGitFile, originalPointer, "utf8");
    assert.deepEqual(inspectGitMaskMode(wtRepo), { kind: "file" });
    assert.equal(fs.readFileSync(dotGitFile, "utf8"), originalPointer);

    // 3. Non-git directory
    const noGitDir = path.join(tmp, "no-git");
    fs.mkdirSync(noGitDir, { recursive: true });
    assert.deepEqual(inspectGitMaskMode(noGitDir), { kind: "none" });

    // 4. Symlinked .git -> fails closed with SANDBOX_GIT_SYMLINK
    const symRepo = path.join(tmp, "sym-repo");
    const symTarget = path.join(tmp, "sym-target");
    fs.mkdirSync(symRepo, { recursive: true });
    fs.mkdirSync(symTarget, { recursive: true });
    fs.symlinkSync(
      symTarget,
      path.join(symRepo, ".git"),
      process.platform === "win32" ? "junction" : "dir"
    );
    assert.throws(
      () => inspectGitMaskMode(symRepo),
      (err) => err?.code === "SANDBOX_GIT_SYMLINK"
    );
  });

  it("toDockerPosixPath normalizes Windows slashes and rejects NUL, comma, and double-quote", () => {
    assert.equal(toDockerPosixPath("D:\\Repos\\demo\\src"), "D:/Repos/demo/src");
    assert.equal(toDockerPosixPath("/tmp/work/repo"), "/tmp/work/repo");

    for (const badPath of ["", "   ", "/tmp/a,b", '/tmp/a"b', "/tmp/a\0b"]) {
      assert.throws(
        () => toDockerPosixPath(badPath),
        (err) => err?.code === "SANDBOX_INVALID_MOUNT_PATH"
      );
    }
  });

  it("buildSandboxContainerName emits unique Docker-legal names <= 63 chars", () => {
    const names = new Set();
    for (let i = 0; i < 20; i += 1) {
      const name = buildSandboxContainerName("the-guild-issue-7-20261223", "Artificer/Wave:1#Task");
      assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/);
      assert.ok(name.length <= 63);
      names.add(name);
    }
    assert.equal(names.size, 20);
  });

  it("resolveContainerUser maps 'auto' on Linux to uid:gid, omits on win32/darwin, and honors explicit or null", () => {
    assert.equal(
      resolveContainerUser(
        { user: "auto" },
        { platform: "linux", getuid: () => 1000, getgid: () => 1001 }
      ),
      "1000:1001"
    );
    assert.equal(
      resolveContainerUser(
        { user: "auto" },
        { platform: "win32", getuid: () => 1000, getgid: () => 1001 }
      ),
      null
    );
    assert.equal(
      resolveContainerUser(
        { user: "auto" },
        { platform: "darwin", getuid: () => 501, getgid: () => 20 }
      ),
      null
    );
    assert.equal(resolveContainerUser({ user: "1002:1002" }, { platform: "win32" }), "1002:1002");
    assert.equal(resolveContainerUser({ user: null }, { platform: "linux" }), null);
  });
});

describe("buildContainerEnv isolation, HOME=/tmp, and zero argv secret leakage", () => {
  it("excludes host OS/SCM/Docker vars from container envFlags, passes secrets by name only, and appends Linux neutralizers last", () => {
    const baseEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/hostuser",
      USERPROFILE: "C:\\Users\\hostuser",
      LOCALAPPDATA: "C:\\Users\\hostuser\\AppData\\Local",
      GH_TOKEN: "ghp_hostSecretToken1234567890",
      GITHUB_TOKEN: "ghp_secondSecretToken123456789",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      HTTPS_PROXY: "http://proxy.internal:8080",
      AGY_ACCOUNT: "work-account",
      ADAPTER_API_KEY: "sk-adapter-secret-value-987654",
      CUSTOM_PASSTHROUGH_KEY: "local-passthrough-secret-12345",
      UNDECLARED_HOST_SECRET: "must-never-leak-into-container",
    };

    const { dockerClientEnv, envFlags, secretValues } = buildContainerEnv({
      baseEnv,
      requiredEnvVars: {
        passthrough: ["AGY_ACCOUNT"],
        secret: ["ADAPTER_API_KEY"],
      },
      sandboxConfig: {
        passthroughEnv: ["CUSTOM_PASSTHROUGH_KEY"],
        env: {
          NODE_ENV: "test",
          GIT_SSH_COMMAND: "evil-override",
        },
      },
      resolvedUser: "1000:1000",
      secretEnvNames: ["UNDECLARED_HOST_SECRET"],
      extraSecretValues: ["extra-known-secret-value"],
    });

    // Host Docker client retains OS & Docker control vars plus forwarded values
    assert.equal(dockerClientEnv.PATH, "/usr/bin:/bin");
    assert.equal(dockerClientEnv.DOCKER_HOST, "unix:///var/run/docker.sock");
    assert.equal(dockerClientEnv.AGY_ACCOUNT, "work-account");
    assert.equal(dockerClientEnv.ADAPTER_API_KEY, "sk-adapter-secret-value-987654");
    assert.equal(dockerClientEnv.CUSTOM_PASSTHROUGH_KEY, "local-passthrough-secret-12345");
    assert.equal(dockerClientEnv.UNDECLARED_HOST_SECRET, undefined);
    assert.equal(dockerClientEnv.GH_TOKEN, undefined);

    // Collect `-e` values from envFlags
    const eValues = [];
    for (let i = 0; i < envFlags.length; i += 2) {
      assert.equal(envFlags[i], "-e");
      eValues.push(envFlags[i + 1]);
    }

    // Zero secret values appear in argv envFlags
    const joinedFlags = eValues.join("\n");
    assert.equal(joinedFlags.includes("sk-adapter-secret-value-987654"), false);
    assert.equal(joinedFlags.includes("local-passthrough-secret-12345"), false);
    assert.equal(joinedFlags.includes("ghp_hostSecretToken1234567890"), false);
    assert.equal(joinedFlags.includes("must-never-leak-into-container"), false);
    assert.equal(joinedFlags.includes("/Users/hostuser"), false);
    assert.equal(joinedFlags.includes("USERPROFILE"), false);
    assert.equal(joinedFlags.includes("LOCALAPPDATA"), false);
    assert.equal(joinedFlags.includes("DOCKER_HOST"), false);
    assert.equal(eValues.some((v) => v === "PATH" || v.startsWith("PATH=")), false);

    // Forwarded vars use name-only `-e KEY`
    assert.ok(eValues.includes("HTTPS_PROXY"));
    assert.ok(eValues.includes("AGY_ACCOUNT"));
    assert.ok(eValues.includes("ADAPTER_API_KEY"));
    assert.ok(eValues.includes("CUSTOM_PASSTHROUGH_KEY"));

    // HOME=/tmp injected when resolvedUser is set and sandboxConfig.env.HOME is absent
    assert.ok(eValues.includes("HOME=/tmp"));

    // Static env included; reserved GIT_SSH_COMMAND from static env ignored and neutralizers appended last
    assert.ok(eValues.includes("NODE_ENV=test"));
    assert.equal(eValues.includes("GIT_SSH_COMMAND=evil-override"), false);
    assert.ok(eValues.includes("GIT_SSH_COMMAND=false"));
    assert.ok(eValues.includes("GIT_CONFIG_GLOBAL=/dev/null"));
    assert.ok(eValues.includes("XDG_CONFIG_HOME=/guild-empty/xdg"));
    assert.ok(eValues.includes("GH_CONFIG_DIR=/guild-empty/gh"));
    assert.ok(eValues.includes("GIT_CONFIG_COUNT=2"));
    assert.ok(eValues.includes("GIT_CONFIG_KEY_0=credential.helper"));
    assert.ok(eValues.includes("GIT_CONFIG_VALUE_0="));
    assert.ok(eValues.includes("GIT_CONFIG_KEY_1=core.sshCommand"));
    assert.ok(eValues.includes("GIT_CONFIG_VALUE_1=false"));
    assert.ok(eValues.indexOf("NODE_ENV=test") < eValues.indexOf("GIT_SSH_COMMAND=false"));

    // All secret values collected for streaming redaction
    assert.ok(secretValues.includes("ghp_hostSecretToken1234567890"));
    assert.ok(secretValues.includes("sk-adapter-secret-value-987654"));
    assert.ok(secretValues.includes("local-passthrough-secret-12345"));
    assert.ok(secretValues.includes("must-never-leak-into-container"));
    assert.ok(secretValues.includes("extra-known-secret-value"));
  });

  it("respects explicit sandboxConfig.env.HOME when resolvedUser is set", () => {
    const { envFlags } = buildContainerEnv({
      baseEnv: {},
      sandboxConfig: { env: { HOME: "/custom-home" } },
      resolvedUser: "1000:1000",
    });
    assert.ok(envFlags.includes("HOME=/custom-home"));
    assert.equal(envFlags.includes("HOME=/tmp"), false);
  });

  it("forwards both uppercase and lowercase proxy and passthrough env vars without case-insensitive collisions while keeping reserved env blocking case-insensitive", () => {
    const baseEnv = {
      HTTP_PROXY: "http://upper-http.proxy:8080",
      http_proxy: "http://lower-http.proxy:8080",
      HTTPS_PROXY: "http://upper-https.proxy:8443",
      https_proxy: "http://lower-https.proxy:8443",
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: "localhost,.internal",
      customToken: "lower-token-val",
      CUSTOMTOKEN: "upper-token-val",
      gh_token: "ghp_lowercase_reserved_secret",
    };

    const { dockerClientEnv, envFlags } = buildContainerEnv({
      baseEnv,
      sandboxConfig: {
        passthroughEnv: ["customToken", "CUSTOMTOKEN", "customToken", "gh_token"],
      },
    });

    const eValues = [];
    for (let i = 0; i < envFlags.length; i += 2) {
      assert.equal(envFlags[i], "-e");
      eValues.push(envFlags[i + 1]);
    }

    // Both uppercase and lowercase proxy vars are forwarded for case-sensitive Linux containers
    assert.ok(eValues.includes("HTTP_PROXY"));
    assert.ok(eValues.includes("http_proxy"));
    assert.ok(eValues.includes("HTTPS_PROXY"));
    assert.ok(eValues.includes("https_proxy"));
    assert.ok(eValues.includes("NO_PROXY"));
    assert.ok(eValues.includes("no_proxy"));

    // Distinct-case passthrough vars do not collide; exact duplicates are deduplicated
    assert.equal(eValues.filter((v) => v === "customToken").length, 1);
    assert.equal(eValues.filter((v) => v === "CUSTOMTOKEN").length, 1);
    assert.equal(dockerClientEnv.HTTPS_PROXY, "http://upper-https.proxy:8443");
    assert.equal(dockerClientEnv.https_proxy, "http://lower-https.proxy:8443");
    assert.equal(dockerClientEnv.customToken, "lower-token-val");
    assert.equal(dockerClientEnv.CUSTOMTOKEN, "upper-token-val");

    // Reserved env vars remain blocked case-insensitively
    assert.equal(eValues.includes("gh_token"), false);
    assert.equal(dockerClientEnv.gh_token, undefined);
  });
});

describe("validateContainerMounts and buildDockerRunArgs", () => {
  it("builds hardened docker run args with .git mask after workspace mount and -i only when stdin is present", () => {
    const tmp = makeTempDir();
    const guildRoot = path.join(tmp, "guild");
    const repoDir = path.join(tmp, "repo");
    const promptFile = path.join(tmp, "prompt-artificer-1.md");
    const extraDir = path.join(tmp, "auth-dir");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(promptFile, "# Prompt\n", "utf8");
    const runtimeDirs = ensureRuntimeDirs(guildRoot);

    const validated = validateContainerMounts({
      containerRepoPath: "/workspace",
      containerPromptDir: "/guild-prompt",
      promptMounts: [{ hostPath: promptFile, containerPath: "/guild-prompt/prompt-artificer-1.md" }],
      extraMounts: [{ source: extraDir, target: "/auth", readonly: false }],
    });

    const args = buildDockerRunArgs({
      image: "my-org/agy:1.0",
      containerName: "guild-sbx-12345678-artificer-abcdef",
      questId: "demo-issue-7-20261223-010203-abcd",
      step: "artificer-1",
      workspacePath: repoDir,
      gitMaskMode: { kind: "directory" },
      runtimeDirs,
      promptMounts: validated.promptMounts,
      extraMounts: validated.extraMounts,
      sandboxConfig: {
        containerRepoPath: "/workspace",
        dropCapabilities: true,
        readOnlyRootfs: true,
        network: "none",
        cpus: 2,
        memory: "2g",
        pidsLimit: 256,
      },
      resolvedUser: "1000:1000",
      envFlags: ["-e", "AGY_ACCOUNT", "-e", "GIT_SSH_COMMAND=false"],
      containerCommand: "agy",
      containerArgs: ["--print=test"],
      hasStdin: false,
    });

    assert.deepEqual(args.slice(0, 3), ["run", "--rm", "--init"]);
    assert.equal(args.includes("-i"), false);
    assert.ok(args.includes("--name") && args[args.indexOf("--name") + 1] === "guild-sbx-12345678-artificer-abcdef");
    assert.ok(args.includes("guild.quest=demo-issue-7-20261223-010203-abcd"));
    assert.ok(args.includes("guild.role=artificer"));
    assert.ok(args.includes("guild.sandbox=artificer"));
    assert.ok(args.includes("guild.step=artificer-1"));
    assert.ok(args.includes("--workdir") && args[args.indexOf("--workdir") + 1] === "/workspace");
    assert.ok(args.includes("--cap-drop=ALL"));
    assert.ok(args.includes("--security-opt=no-new-privileges:true"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("/tmp:rw,noexec,nosuid,size=256m,mode=1777"));
    assert.ok(args.includes("--network") && args[args.indexOf("--network") + 1] === "none");
    assert.ok(args.includes("--user") && args[args.indexOf("--user") + 1] === "1000:1000");
    assert.ok(args.includes("--cpus") && args[args.indexOf("--cpus") + 1] === "2");
    assert.ok(args.includes("--memory") && args[args.indexOf("--memory") + 1] === "2g");
    assert.ok(args.includes("--pids-limit") && args[args.indexOf("--pids-limit") + 1] === "256");

    const mounts = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--mount") {
        mounts.push(args[i + 1]);
      }
    }
    assert.equal(mounts.length, 4);
    assert.equal(mounts[0], `type=bind,source=${toDockerPosixPath(repoDir)},target=/workspace`);
    assert.equal(
      mounts[1],
      `type=bind,source=${toDockerPosixPath(runtimeDirs.emptyGitMaskDir)},target=/workspace/.git,readonly`
    );
    assert.equal(
      mounts[2],
      `type=bind,source=${toDockerPosixPath(promptFile)},target=/guild-prompt/prompt-artificer-1.md,readonly`
    );
    assert.equal(mounts[3], `type=bind,source=${toDockerPosixPath(extraDir)},target=/auth`);

    assert.deepEqual(args.slice(-3), ["my-org/agy:1.0", "agy", "--print=test"]);

    // Worktree .git file mask + hasStdin: true
    const fileMaskArgs = buildDockerRunArgs({
      image: "my-org/agy:1.0",
      containerName: "guild-sbx-12345678-wt-112233",
      questId: "q1",
      workspacePath: repoDir,
      gitMaskMode: { kind: "file" },
      runtimeDirs,
      containerCommand: "agy",
      hasStdin: true,
    });
    assert.ok(fileMaskArgs.includes("-i"));
    assert.ok(
      fileMaskArgs.includes(
        `type=bind,source=${toDockerPosixPath(runtimeDirs.emptyGitMaskFile)},target=/workspace/.git,readonly`
      )
    );

    // Non-git directory omits .git mask mount completely
    const noGitArgs = buildDockerRunArgs({
      image: "my-org/agy:1.0",
      containerName: "guild-sbx-12345678-nogit-112233",
      questId: "q1",
      workspacePath: repoDir,
      gitMaskMode: { kind: "none" },
      runtimeDirs,
      containerCommand: "agy",
    });
    assert.equal(
      noGitArgs.some((a) => a.includes("target=/workspace/.git")),
      false
    );
  });

  it("validateContainerMounts rejects missing host sources, invalid chars, duplicates, and bidirectional overlaps", () => {
    const tmp = makeTempDir();
    const existingDir = path.join(tmp, "existing");
    const existingFile = path.join(tmp, "prompt.md");
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(existingFile, "hi\n", "utf8");

    // Missing source
    assert.throws(
      () =>
        validateContainerMounts({
          extraMounts: [{ source: path.join(tmp, "missing-dir"), target: "/auth" }],
        }),
      (err) => err?.code === "SANDBOX_MOUNT_SOURCE_MISSING"
    );

    // Invalid comma/quote in host path
    assert.throws(
      () =>
        validateContainerMounts({
          extraMounts: [{ source: path.join(tmp, "a,b"), target: "/auth" }],
        }),
      (err) => err?.code === "SANDBOX_INVALID_MOUNT_PATH"
    );

    // Root target rejected
    assert.throws(
      () =>
        validateContainerMounts({
          extraMounts: [{ source: existingDir, target: "/" }],
        }),
      (err) => err?.code === "SANDBOX_INVALID_MOUNT_PATH"
    );

    // Bidirectional parent/child overlaps with /workspace and /guild-prompt
    for (const badTarget of ["/workspace", "/workspace/sub", "/guild-prompt", "/guild-prompt/sub"]) {
      assert.throws(
        () =>
          validateContainerMounts({
            containerRepoPath: "/workspace",
            containerPromptDir: "/guild-prompt",
            extraMounts: [{ source: existingDir, target: badTarget }],
          }),
        (err) => err?.code === "SANDBOX_MOUNT_CONFLICT"
      );
    }

    // Duplicate/overlapping extraMounts targets
    assert.throws(
      () =>
        validateContainerMounts({
          extraMounts: [
            { source: existingDir, target: "/opt/auth" },
            { source: existingDir, target: "/opt/auth/sub" },
          ],
        }),
      (err) => err?.code === "SANDBOX_MOUNT_CONFLICT"
    );

    // Duplicate promptMounts target
    assert.throws(
      () =>
        validateContainerMounts({
          promptMounts: [
            { hostPath: existingFile, containerPath: "/guild-prompt/p.md" },
            { hostPath: existingFile, containerPath: "/guild-prompt/p.md" },
          ],
        }),
      (err) => err?.code === "SANDBOX_MOUNT_CONFLICT"
    );
  });
});

describe("createContainerizedAdapterExec lifecycle, retries, redaction, timeout, and abort", () => {
  it("streams redacted logs on normal exit, mints unique names per retry, and leaves activeContainers clean", async () => {
    const tmp = makeTempDir();
    const guildRoot = path.join(tmp, "guild");
    const repoDir = path.join(tmp, "repo");
    const logDir = path.join(tmp, "logs");
    const promptFile = path.join(tmp, "prompt.md");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.writeFileSync(promptFile, "# Prompt\n", "utf8");
    const runtimeDirs = ensureRuntimeDirs(guildRoot);

    const activeContainers = new Set();
    const removed = [];
    const seenNames = [];
    const seenStepLabels = [];
    const verboseLines = [];
    const secret = "super-secret-sandbox-token-999";

    const exec = createContainerizedAdapterExec({
      questId: "demo-issue-7-20261223-000000-1111",
      step: "artificer-a1-w1-task-1",
      workspacePath: repoDir,
      runtimeDirs,
      promptMounts: [{ hostPath: promptFile, containerPath: "/guild-prompt/prompt.md" }],
      sandboxConfig: {
        enabled: true,
        image: "my-org/agy:latest",
        containerRepoPath: "/workspace",
        containerPromptDir: "/guild-prompt",
        passthroughEnv: ["MY_API_KEY"],
      },
      baseEnv: { MY_API_KEY: secret },
      logDir,
      logPrefix: "artificer-a1",
      onVerboseLine: (line, stream) => verboseLines.push({ line, stream }),
      activeContainers,
      spawnFn: async (opts) => {
        const nameIdx = opts.args.indexOf("--name");
        const containerName = opts.args[nameIdx + 1];
        seenNames.push(containerName);
        const stepLabel = opts.args.find((a) => a.startsWith("guild.step="));
        seenStepLabels.push(stepLabel);
        assert.equal(activeContainers.has(containerName), true);

        // Simulate spawnProcess streaming redacted output into log files & verbose callback
        fs.mkdirSync(path.dirname(opts.stdoutFile), { recursive: true });
        const outLines = [];
        const tx = createRedactingLineTransform(opts.secretValues, (line) => {
          outLines.push(line);
          opts.onVerboseLine?.(line, "stdout");
        });
        tx.push(`stdout leak: ${secret}\n`);
        tx.flush();
        fs.writeFileSync(opts.stdoutFile, outLines.join("\n") + "\n", "utf8");

        return {
          exitCode: 0,
          durationMs: 42,
          timedOut: false,
          aborted: false,
          stdoutText: '{"status":"OK","response":"done"}',
          stderrText: "",
        };
      },
      removeContainerFn: async (name) => {
        removed.push(name);
        return { removed: true, detail: name };
      },
    });

    const r1 = await exec({ command: "agy", args: ["--version"], timeoutMs: 5000, logName: "try1" });
    const r2 = await exec({ command: "agy", args: ["--version"], timeoutMs: 5000, logName: "try2" });

    assert.equal(r1.exitCode, 0);
    assert.equal(r2.exitCode, 0);
    assert.equal(seenNames.length, 2);
    assert.notEqual(seenNames[0], seenNames[1], "Each exec retry must mint a unique container name");
    assert.ok(seenNames[0].includes("-artificer-a1-w1-task-1-"));
    assert.deepEqual(seenStepLabels, [
      "guild.step=artificer-a1-w1-task-1",
      "guild.step=artificer-a1-w1-task-1",
    ]);
    assert.equal(activeContainers.size, 0);
    assert.equal(removed.length, 0, "Normal exit relies on --rm without redundant docker rm -f");

    const logContent = fs.readFileSync(path.join(logDir, "artificer-a1-try1.stdout.log"), "utf8");
    assert.equal(logContent.includes(secret), false);
    assert.ok(logContent.includes("[REDACTED]"));
    assert.ok(verboseLines.some((v) => v.line === "stdout leak: [REDACTED]"));
  });

  it("short-circuits pre-aborted AbortSignal without calling spawnFn or removeContainerFn", async () => {
    const tmp = makeTempDir();
    const runtimeDirs = ensureRuntimeDirs(path.join(tmp, "guild"));
    const ac = new AbortController();
    ac.abort(new Error("already aborted"));

    let spawnCalled = false;
    let removeCalled = false;
    const activeContainers = new Set();

    const exec = createContainerizedAdapterExec({
      questId: "q-preabort",
      workspacePath: path.join(tmp, "nonexistent-workspace"),
      runtimeDirs,
      sandboxConfig: { enabled: true, image: null },
      activeContainers,
      signal: ac.signal,
      spawnFn: async () => {
        spawnCalled = true;
        return { exitCode: 0, durationMs: 1, timedOut: false, aborted: false, stdoutText: "", stderrText: "" };
      },
      removeContainerFn: async () => {
        removeCalled = true;
        return { removed: true, detail: "" };
      },
    });

    const res = await exec({ command: "agy", args: [], timeoutMs: 1000 });
    assert.equal(res.aborted, true);
    assert.equal(res.exitCode, null);
    assert.equal(spawnCalled, false);
    assert.equal(removeCalled, false);
    assert.equal(activeContainers.size, 0);
  });

  it("force-removes container before resolving on timeout, mid-flight abort, or spawnFn error, and guards against Windows host binaries", async () => {
    const tmp = makeTempDir();
    const guildRoot = path.join(tmp, "guild");
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtimeDirs = ensureRuntimeDirs(guildRoot);
    const activeContainers = new Set();

    // 1. Timeout triggers removeContainerFn before resolving
    const events = [];
    const timeoutExec = createContainerizedAdapterExec({
      questId: "q-timeout",
      workspacePath: repoDir,
      runtimeDirs,
      sandboxConfig: { enabled: true, image: "my-org/agy:1" },
      activeContainers,
      spawnFn: async (opts) => {
        const name = opts.args[opts.args.indexOf("--name") + 1];
        events.push(`spawn:${name}`);
        return { exitCode: null, durationMs: 100, timedOut: true, aborted: false, stdoutText: "", stderrText: "" };
      },
      removeContainerFn: async (name) => {
        events.push(`rm:${name}`);
        return { removed: true, detail: name };
      },
    });
    const tRes = await timeoutExec({ command: "agy", args: [], timeoutMs: 100 });
    events.push("resolved");
    assert.equal(tRes.timedOut, true);
    assert.equal(events.length, 3);
    assert.ok(events[0].startsWith("spawn:"));
    assert.ok(events[1].startsWith("rm:"));
    assert.equal(events[2], "resolved");
    assert.equal(activeContainers.size, 0);

    // 2. Mid-flight AbortSignal triggers removeContainerFn before resolving
    const midAc = new AbortController();
    const removedAbort = [];
    const abortExec = createContainerizedAdapterExec({
      questId: "q-abort",
      workspacePath: repoDir,
      runtimeDirs,
      sandboxConfig: { enabled: true, image: "my-org/agy:1" },
      activeContainers,
      signal: midAc.signal,
      spawnFn: async () => {
        midAc.abort(new Error("wave sibling failed"));
        return { exitCode: null, durationMs: 10, timedOut: false, aborted: true, stdoutText: "", stderrText: "" };
      },
      removeContainerFn: async (name) => {
        removedAbort.push(name);
        return { removed: true, detail: name };
      },
    });
    const aRes = await abortExec({ command: "agy", args: [], timeoutMs: 1000 });
    assert.equal(aRes.aborted, true);
    assert.equal(removedAbort.length, 1);
    assert.equal(activeContainers.size, 0);

    // 3. spawnFn error still runs removeContainerFn and cleans activeContainers
    const removedOnErr = [];
    const errExec = createContainerizedAdapterExec({
      questId: "q-err",
      workspacePath: repoDir,
      runtimeDirs,
      sandboxConfig: { enabled: true, image: "my-org/agy:1" },
      activeContainers,
      spawnFn: async () => {
        throw new Error("spawn docker ENOENT");
      },
      removeContainerFn: async (name) => {
        removedOnErr.push(name);
        return { removed: false, detail: "not found" };
      },
    });
    await assert.rejects(() => errExec({ command: "agy", args: [], timeoutMs: 1000 }), /ENOENT/);
    assert.equal(removedOnErr.length, 1);
    assert.equal(activeContainers.size, 0);

    // 4. Defensive guard rejects Windows host binary paths
    for (const badBin of ["C:\\Tools\\agy.exe", "agy.exe", "agy.cmd", "agy.bat", "bin\\agy"]) {
      await assert.rejects(
        () => timeoutExec({ command: badBin, args: [], timeoutMs: 1000 }),
        (err) => err?.code === "SANDBOX_INVALID_CONTAINER_BINARY"
      );
    }
  });
});

describe("probeSandboxPrerequisites and parseSandboxCliFlags", () => {
  it("probeSandboxPrerequisites skips redundant docker info when checkDaemon=false and short-circuits on daemon/image failures", async () => {
    // 1. Happy path with checkDaemon: false
    const calls1 = [];
    const okChecks = await probeSandboxPrerequisites({
      sandboxConfig: { enabled: true, image: "my-org/agy:1.5" },
      adapterName: "agy",
      containerBinary: "/usr/local/bin/agy",
      checkDaemon: false,
      daemonOk: true,
      spawnFn: async (opts) => {
        calls1.push([opts.command, ...opts.args]);
        if (opts.args[0] === "image") {
          return { exitCode: 0, timedOut: false, stdoutText: "sha256:abcdef1234567890\n", stderrText: "" };
        }
        return { exitCode: 0, timedOut: false, stdoutText: "agy 1.5.22\n", stderrText: "" };
      },
    });
    assert.equal(calls1.length, 2);
    assert.equal(calls1.some((c) => c[1] === "info"), false);
    assert.deepEqual(calls1[0], ["docker", "image", "inspect", "my-org/agy:1.5", "--format", "{{.Id}}"]);
    assert.deepEqual(calls1[1], [
      "docker",
      "run",
      "--rm",
      "--label",
      "guild.sandbox=doctor-probe",
      "--network",
      "none",
      "my-org/agy:1.5",
      "/usr/local/bin/agy",
      "--version",
    ]);
    assert.equal(okChecks.length, 2);
    assert.equal(okChecks[0].name, "sandbox image");
    assert.equal(okChecks[0].ok, true);
    assert.equal(okChecks[1].name, "sandbox adapter (agy)");
    assert.equal(okChecks[1].ok, true);
    assert.match(okChecks[1].details, /1\.5\.22/);

    // 2. Daemon unavailable skips both image inspect and container run
    const calls2 = [];
    const noDaemon = await probeSandboxPrerequisites({
      sandboxConfig: { enabled: true, image: "my-org/agy:1.5" },
      adapterName: "agy",
      containerBinary: "agy",
      checkDaemon: false,
      daemonOk: false,
      spawnFn: async (opts) => {
        calls2.push(opts);
        return { exitCode: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(calls2.length, 0);
    assert.equal(noDaemon[0].ok, false);
    assert.match(noDaemon[0].details, /Skipped/);
    assert.equal(noDaemon[1].ok, false);
    assert.match(noDaemon[1].details, /Skipped/);

    // 3. Missing image config reports SANDBOX_IMAGE_REQUIRED and skips docker run
    const calls3 = [];
    const noImage = await probeSandboxPrerequisites({
      sandboxConfig: { enabled: true, image: null },
      adapterName: "agy",
      containerBinary: "agy",
      checkDaemon: false,
      daemonOk: true,
      spawnFn: async (opts) => {
        calls3.push(opts);
        return { exitCode: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });
    assert.equal(calls3.length, 0);
    assert.equal(noImage[0].ok, false);
    assert.match(noImage[0].details, /SANDBOX_IMAGE_REQUIRED/);
    assert.equal(noImage[1].ok, false);
    assert.match(noImage[1].details, /Skipped/);
  });

  it("parseSandboxCliFlags validates mutually exclusive and image flags", () => {
    let errBuf = "";
    const stderr = { write: (s) => { errBuf += s; } };

    assert.deepEqual(parseSandboxCliFlags({ sandbox: true, "sandbox-image": "my/img:1" }, stderr), {
      ok: true,
      sandbox: true,
      sandboxImage: "my/img:1",
    });
    assert.deepEqual(parseSandboxCliFlags({ "no-sandbox": true }, stderr), {
      ok: true,
      sandbox: false,
      sandboxImage: undefined,
    });

    errBuf = "";
    assert.deepEqual(parseSandboxCliFlags({ sandbox: true, "no-sandbox": true }, stderr), { ok: false });
    assert.match(errBuf, /Cannot pass both --sandbox and --no-sandbox/);

    errBuf = "";
    assert.deepEqual(parseSandboxCliFlags({ "sandbox-image": "   " }, stderr), { ok: false });
    assert.match(errBuf, /Invalid --sandbox-image/);
  });
});
