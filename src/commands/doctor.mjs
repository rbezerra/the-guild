import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/index.mjs";
import { resolveConfig } from "../config/manifest.mjs";
import { runPreflight } from "../core/gauntlet.mjs";
import { assertCleanWorkingTree, checkBaseSync } from "../core/git.mjs";
import * as defaultGithub from "../core/github.mjs";
import {
  buildAgentEnv,
  createAdapterExec,
  ensureRuntimeDirs,
  spawnProcess,
} from "../core/process.mjs";
import { collectSecretValues, redact } from "../core/redactor.mjs";
import { validateLocalConfig } from "../core/validators.mjs";

function parseMinGitVersion(stdoutText) {
  const match = String(stdoutText || "").match(/git version (\d+)\.(\d+)/i);
  if (!match) {
    return null;
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    raw: match[0],
  };
}

function isGitAtLeast224(parsed) {
  if (!parsed) return false;
  if (parsed.major > 2) return true;
  if (parsed.major < 2) return false;
  return parsed.minor >= 24;
}

function usesDockerInGauntlet(manifest) {
  const preflight = manifest?.gauntlet?.preflightCmd;
  if (Array.isArray(preflight) && preflight[0] === "docker") {
    return true;
  }
  const cmds = Array.isArray(manifest?.gauntlet?.commands) ? manifest.gauntlet.commands : [];
  return cmds.some((c) => Array.isArray(c?.cmd) && c.cmd[0] === "docker");
}

function formatCheckTable(checks) {
  const lines = ["Guild Doctor Preflight", "======================"];
  for (const check of checks) {
    const badge = check.ok ? "PASS" : "FAIL";
    lines.push(`[${badge}] ${check.name}: ${check.details}`);
  }
  return lines.join("\n") + "\n";
}

function loadLocalConfigSafe(guildRoot) {
  const localPath = path.join(guildRoot, "guild.local.json");
  const exists = fs.existsSync(localPath);
  const raw = exists ? JSON.parse(fs.readFileSync(localPath, "utf8")) : {};
  const validated = validateLocalConfig(raw, { fromFile: exists });
  if (!validated.ok) {
    throw new Error(
      `Invalid guild.local.json: ${validated.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`
    );
  }
  return validated.value;
}

/**
 * Executes `guild doctor` environment, repository, GitHub, Gauntlet, Docker, and adapter preflight checks.
 */
export async function runDoctorCommand({
  guildRoot,
  values = {},
  stdout = process.stdout,
  stderr = process.stderr,
  github = defaultGithub,
  spawnFn = spawnProcess,
} = {}) {
  const checks = [];
  const verbose = Boolean(values.verbose);
  const onVerboseLine = verbose
    ? (line, stream) => stderr.write(`[doctor:${stream}] ${line}\n`)
    : null;

  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
  checks.push({
    name: "node >= 22",
    ok: Number.isInteger(nodeMajor) && nodeMajor >= 22,
    details: `v${process.versions.node}`,
  });

  try {
    const gitRes = await spawnFn({
      command: "git",
      args: ["--version"],
      cwd: guildRoot,
      timeoutMs: 10000,
    });
    const parsed = parseMinGitVersion(gitRes.stdoutText);
    const ok = gitRes.exitCode === 0 && isGitAtLeast224(parsed);
    checks.push({
      name: "git >= 2.24",
      ok,
      details: parsed ? parsed.raw : (gitRes.stderrText || gitRes.stdoutText || "git not found").trim(),
    });
  } catch (err) {
    checks.push({
      name: "git >= 2.24",
      ok: false,
      details: err?.message || String(err),
    });
  }

  let resolvedConfig = null;
  if (values.repo || values.config) {
    try {
      resolvedConfig = resolveConfig({
        guildRoot,
        repoArg: values.repo,
        configArg: values.config,
        cliOverrides: {
          ...(values.adapter !== undefined ? { adapter: values.adapter } : {}),
        },
      });
      checks.push({
        name: "config",
        ok: true,
        details: `repo=${resolvedConfig.repoSlug}, path=${resolvedConfig.repoPath || "<unset>"}`,
      });
    } catch (err) {
      checks.push({
        name: "config",
        ok: false,
        details: err?.message || String(err),
      });
    }
  }

  const repoPath = resolvedConfig?.repoPath;
  const manifest = resolvedConfig?.manifest;
  const effective = resolvedConfig?.effective;
  const localConfig = resolvedConfig?.localConfig ?? loadLocalConfigSafe(guildRoot);
  const secretValues = collectSecretValues(process.env, effective?.secretEnvVars ?? localConfig.secretEnvVars);

  try {
    const auth = await github.checkAuth({
      cwd: repoPath && fs.existsSync(repoPath) ? repoPath : guildRoot,
      secretValues,
    });
    checks.push({
      name: "gh auth status",
      ok: Boolean(auth.ok),
      details: String(auth.details || "").split(/\r?\n/)[0] || (auth.ok ? "Authenticated" : "Not authenticated"),
    });
  } catch (err) {
    checks.push({
      name: "gh auth status",
      ok: false,
      details: err?.message || String(err),
    });
  }

  if (resolvedConfig) {
    const gitOpts = {
      guildRoot,
      gitGlobalArgs: effective.gitGlobalArgs,
      secretValues,
      onVerboseLine,
    };

    if (!repoPath || !fs.existsSync(repoPath)) {
      checks.push({
        name: "repo working tree",
        ok: false,
        details: `Repository path does not exist: ${String(repoPath)}`,
      });
      checks.push({
        name: "base branch sync",
        ok: false,
        details: "Skipped (missing repoPath)",
      });
    } else {
      try {
        await assertCleanWorkingTree(repoPath, gitOpts);
        checks.push({
          name: "repo working tree",
          ok: true,
          details: "clean",
        });
      } catch (err) {
        checks.push({
          name: "repo working tree",
          ok: false,
          details: err?.message || String(err),
        });
      }

      try {
        const sync = await checkBaseSync(repoPath, manifest.baseBranch, gitOpts);
        const synced = sync.behind === 0 && sync.ahead === 0;
        checks.push({
          name: "base branch sync",
          ok: synced,
          details: `${manifest.baseBranch} (ahead=${sync.ahead}, behind=${sync.behind})`,
        });
      } catch (err) {
        checks.push({
          name: "base branch sync",
          ok: false,
          details: err?.message || String(err),
        });
      }

      if (usesDockerInGauntlet(manifest)) {
        try {
          const dockerRes = await spawnFn({
            command: "docker",
            args: ["info", "--format", "{{.ServerVersion}}"],
            cwd: repoPath,
            timeoutMs: 15000,
          });
          checks.push({
            name: "docker",
            ok: !dockerRes.timedOut && dockerRes.exitCode === 0,
            details:
              dockerRes.exitCode === 0
                ? `Docker server ${dockerRes.stdoutText.trim() || "ready"}`
                : redact(
                    (dockerRes.stderrText || dockerRes.stdoutText || `exit ${dockerRes.exitCode}`).trim(),
                    secretValues
                  ),
          });
        } catch (err) {
          checks.push({
            name: "docker",
            ok: false,
            details: err?.message || String(err),
          });
        }
      }

      if (Array.isArray(manifest.gauntlet?.preflightCmd) && manifest.gauntlet.preflightCmd.length > 0) {
        const preRes = await runPreflight({
          preflightCmd: manifest.gauntlet.preflightCmd,
          repoPath,
          secretValues,
          onVerboseLine,
        });
        checks.push({
          name: "gauntlet preflight",
          ok: preRes.ok,
          details: preRes.summary,
        });
      }
    }
  }

  const adapterName = values.adapter ?? effective?.adapter ?? localConfig.defaultAdapter ?? "agy";
  try {
    const adapter = getAdapter(adapterName, localConfig);
    const runtimeDirs = ensureRuntimeDirs(guildRoot);
    const { env, secretValues: envSecrets } = buildAgentEnv({
      baseEnv: process.env,
      requiredEnvVars: adapter.requiredEnvVars(),
      runtimeDirs,
      secretEnvNames: localConfig.secretEnvVars,
    });
    const probeExec = createAdapterExec({
      cwd: repoPath && fs.existsSync(repoPath) ? repoPath : guildRoot,
      env,
      secretValues: [...new Set([...secretValues, ...envSecrets])],
      logDir: null,
      onVerboseLine,
    });
    const probeRes = await adapter.probe(probeExec);
    checks.push({
      name: `adapter (${adapterName})`,
      ok: Boolean(probeRes.ok),
      details: redact(
        `${probeRes.version || "unknown"}${probeRes.details ? ` — ${probeRes.details}` : ""}`,
        [...new Set([...secretValues, ...envSecrets])]
      ),
    });
  } catch (err) {
    checks.push({
      name: `adapter (${adapterName})`,
      ok: false,
      details: err?.message || String(err),
    });
  }

  const ok = checks.every((c) => c.ok);
  stdout.write(formatCheckTable(checks));
  return {
    ok,
    checks,
    exitCode: ok ? 0 : 1,
  };
}
