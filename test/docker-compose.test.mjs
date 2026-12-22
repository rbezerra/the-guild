import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  applyDockerComposeArgs,
  buildComposeOverrideYaml,
  cleanupComposeRuntimeDir,
  computeSlotPortEnv,
  computeWorktreeComposeIdentity,
  prepareWorktreeComposeContext,
  renderComposeProjectName,
} from "../src/core/docker-compose.mjs";
import { injectDockerQuestLabel } from "../src/core/gauntlet.mjs";
import { ensureRuntimeDirs, teardownDockerComposeProject } from "../src/core/process.mjs";

const tempDirs = [];

function makeTempDir(prefix = "guild-compose-test-") {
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

describe("docker-compose worktree helpers", () => {
  it("renderComposeProjectName sanitizes special chars, lowercases, bounds length, and falls back safely", () => {
    const p1 = renderComposeProjectName("{repo_slug}-i{issue_number}-q{slot}-{quest_hash}", {
      repoSlug: "My_Repo.App!",
      issueNumber: 6,
      slot: 2,
      questId: "my-repo-issue-6-20261222-120000-abcd",
    });
    assert.match(p1, /^[a-z0-9][a-z0-9_-]*$/);
    assert.ok(p1.startsWith("my_repo-app--i6-q2-"));
    assert.ok(p1.length <= 63);

    const fallback = renderComposeProjectName("---!!!---", { slot: 3, questId: "q" });
    assert.equal(fallback, "guild-q3");
  });

  it("computeSlotPortEnv computes slot offsets and throws PORT_OUT_OF_RANGE above 65535", () => {
    const ports = computeSlotPortEnv({ POSTGRES_PORT: 5432, API_PORT: 4000 }, 2, 100);
    assert.deepEqual(ports, {
      POSTGRES_PORT: "5632",
      API_PORT: "4200",
    });

    assert.throws(
      () => computeSlotPortEnv({ HIGH_PORT: 65500 }, 2, 100),
      (err) => err.code === "PORT_OUT_OF_RANGE"
    );
  });

  it("computeWorktreeComposeIdentity returns null when disabled and identity when enabled", () => {
    assert.equal(
      computeWorktreeComposeIdentity({
        repoSlug: "demo",
        issueNumber: 6,
        questId: "q-1",
        slot: 1,
        dockerComposeConfig: { enabled: false },
      }),
      null
    );

    const id = computeWorktreeComposeIdentity({
      repoSlug: "demo",
      issueNumber: 6,
      questId: "q-1",
      slot: 3,
      dockerComposeConfig: {
        enabled: true,
        projectNameTemplate: "{repo_slug}-q{slot}",
        portOffsetStep: 100,
        portEnvVars: { DB_PORT: 5432 },
      },
    });
    assert.deepEqual(id, {
      projectName: "demo-q3",
      portEnv: { DB_PORT: "5732" },
    });
  });

  it("buildComposeOverrideYaml generates !override ports with IPv4/IPv6 formatting and long-syntax git bind mounts", () => {
    assert.equal(
      buildComposeOverrideYaml({ servicePorts: {}, slot: 1, portOffsetStep: 100, gitMount: null }),
      null
    );

    const yaml = buildComposeOverrideYaml({
      servicePorts: {
        db: [{ baseHostPort: 5432, containerPort: 5432 }],
        api: [{ baseHostPort: 4000, containerPort: 4000, protocol: "udp", hostIp: "::1" }],
      },
      slot: 2,
      portOffsetStep: 100,
      gitMount: {
        enabled: true,
        services: ["api"],
        commonGitDir: "D:\\Repos\\demo\\.git",
        containerGitFilePath: "D:\\Guild\\.runtime\\compose\\a1b2c3d4\\container-gitfile",
        containerRepoPath: "/app",
        containerGitDir: "/guild-git",
      },
    });

    assert.ok(yaml.includes("services:\n"));
    assert.ok(yaml.includes('    ports: !override\n      - "127.0.0.1:5632:5432/tcp"'));
    assert.ok(yaml.includes('      - "[::1]:4200:4000/udp"'));
    assert.ok(yaml.includes('      - type: "bind"\n        source: "D:/Repos/demo/.git"\n        target: "/guild-git"\n        read_only: true'));
    assert.ok(
      yaml.includes(
        '      - type: "bind"\n        source: "D:/Guild/.runtime/compose/a1b2c3d4/container-gitfile"\n        target: "/app/.git"\n        read_only: true'
      )
    );

    assert.throws(
      () =>
        buildComposeOverrideYaml({
          servicePorts: { db: [{ baseHostPort: 65500, containerPort: 5432 }] },
          slot: 1,
          portOffsetStep: 100,
        }),
      (err) => err.code === "PORT_OUT_OF_RANGE"
    );
  });

  it("prepareWorktreeComposeContext creates container-gitfile and override YAML without mutating host .git", () => {
    const root = makeTempDir();
    const guildRoot = path.join(root, "guild");
    const wtDir = path.join(root, "wt-1");
    fs.mkdirSync(guildRoot, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    const originalDotGit = "gitdir: D:/Repos/demo/.git/worktrees/demo-i6-a1b2c3d4\r\n";
    fs.writeFileSync(path.join(wtDir, ".git"), originalDotGit, "utf8");

    const ctx = prepareWorktreeComposeContext({
      guildRoot,
      worktreePath: wtDir,
      questId: "demo-issue-6-20261222-120000-abcd",
      repoSlug: "demo",
      issueNumber: 6,
      slot: 2,
      platform: "win32",
      dockerComposeConfig: {
        enabled: true,
        files: ["docker-compose.yml"],
        projectNameTemplate: "{repo_slug}-q{slot}",
        portOffsetStep: 100,
        portEnvVars: { POSTGRES_PORT: 5432 },
        servicePorts: {
          db: [{ baseHostPort: 5432, containerPort: 5432, hostIp: "127.0.0.1", protocol: "tcp" }],
        },
        env: {
          APP_TAG: "{repo_slug}-{compose_project}-s{slot}",
        },
        overrideFile: "docker-compose.guild.yml",
        gitWorktreeMount: {
          mode: "auto",
          services: ["api"],
          containerRepoPath: "/app",
          containerGitDir: "/guild-git",
        },
        startupCmd: ["docker", "compose", "up", "-d", "db"],
        teardownOnCleanup: true,
      },
    });

    assert.equal(ctx.projectName, "demo-q2");
    assert.deepEqual(ctx.portEnv, { POSTGRES_PORT: "5632" });
    assert.equal(ctx.env.COMPOSE_PROJECT_NAME, "demo-q2");
    assert.equal(ctx.env.GUILD_WORKTREE_SLOT, "2");
    assert.equal(ctx.env.GUILD_QUEST_ID, "demo-issue-6-20261222-120000-abcd");
    assert.equal(ctx.env.GUILD_WORKTREE_PATH, wtDir);
    assert.equal(ctx.env.APP_TAG, "demo-demo-q2-s2");
    assert.equal(ctx.env.POSTGRES_PORT, "5632");

    // Host .git file must remain byte-for-byte identical
    assert.equal(fs.readFileSync(path.join(wtDir, ".git"), "utf8"), originalDotGit);

    // container-gitfile uses POSIX gitdir with strict LF
    assert.ok(ctx.containerGitFilePath && fs.existsSync(ctx.containerGitFilePath));
    assert.equal(
      fs.readFileSync(ctx.containerGitFilePath, "utf8"),
      "gitdir: /guild-git/worktrees/demo-i6-a1b2c3d4\n"
    );

    // Override YAML exists and composeFiles order is base -> overrideFile -> generatedOverridePath
    assert.ok(ctx.generatedOverridePath && fs.existsSync(ctx.generatedOverridePath));
    assert.deepEqual(ctx.composeFiles, [
      path.resolve(wtDir, "docker-compose.yml"),
      path.resolve(wtDir, "docker-compose.guild.yml"),
      ctx.generatedOverridePath,
    ]);

    // cleanupComposeRuntimeDir removes generated dir cleanly
    const cleaned = cleanupComposeRuntimeDir(guildRoot, "demo-issue-6-20261222-120000-abcd");
    assert.equal(cleaned.removed, true);
    assert.equal(fs.existsSync(ctx.generatedDir), false);
  });

  it("applyDockerComposeArgs composes cleanly after injectDockerQuestLabel without mutating input", () => {
    const composeContext = {
      projectName: "demo-q1",
      composeFiles: ["/wt/docker-compose.yml", "/runtime/override.yml"],
    };

    const runCmd = ["docker", "compose", "run", "--rm", "api", "mix", "test"];
    const labeled = injectDockerQuestLabel(runCmd, "q-123");
    const finalRun = applyDockerComposeArgs(labeled, composeContext);
    assert.deepEqual(finalRun, [
      "docker",
      "compose",
      "-p",
      "demo-q1",
      "-f",
      "/wt/docker-compose.yml",
      "-f",
      "/runtime/override.yml",
      "run",
      "--label",
      "guild.quest=q-123",
      "--rm",
      "api",
      "mix",
      "test",
    ]);

    const execCmd = ["docker", "compose", "exec", "-T", "db", "pg_isready"];
    assert.deepEqual(applyDockerComposeArgs(execCmd, composeContext), [
      "docker",
      "compose",
      "-p",
      "demo-q1",
      "-f",
      "/wt/docker-compose.yml",
      "-f",
      "/runtime/override.yml",
      "exec",
      "-T",
      "db",
      "pg_isready",
    ]);

    // Already scoped with -p is left untouched
    const preScoped = ["docker", "compose", "-p", "custom-proj", "up", "-d"];
    assert.deepEqual(applyDockerComposeArgs(preScoped, composeContext), preScoped);

    // Non-compose command is left untouched
    assert.deepEqual(applyDockerComposeArgs(["npm", "test"], composeContext), ["npm", "test"]);
  });

  it("ensureRuntimeDirs creates quest-wt/compose and teardownDockerComposeProject works even when files/cwd are deleted", async () => {
    const guildRoot = makeTempDir("guild-proc-rt-");
    const dirs = ensureRuntimeDirs(guildRoot);
    assert.equal(fs.existsSync(dirs.questWorktreesRoot), true);
    assert.equal(fs.existsSync(dirs.composeRoot), true);

    const calls = [];
    const res = await teardownDockerComposeProject({
      projectName: "demo-q2",
      composeFiles: [path.join(guildRoot, "missing-compose.yml")],
      cwd: path.join(guildRoot, "missing-wt"),
      exec: async (opts) => {
        calls.push(opts);
        return { exitCode: 0, timedOut: false, stdoutText: "", stderrText: "" };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "docker");
    assert.deepEqual(calls[0].args, ["compose", "-p", "demo-q2", "down", "-v", "--remove-orphans"]);
    assert.equal(calls[0].cwd, process.cwd());
  });
});
