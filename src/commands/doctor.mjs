import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/index.mjs";
import { createCliAnimator } from "../cli/animator.mjs";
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
import { safeNotify } from "../core/progress.mjs";
import { collectSecretValues, redact } from "../core/redactor.mjs";
import { parseSandboxCliFlags, probeSandboxPrerequisites } from "../core/sandbox.mjs";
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

function parseDockerComposeVersion(stdoutText) {
  const match = String(stdoutText || "").match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    return null;
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] ? Number.parseInt(match[3], 10) : 0,
    raw: match[0],
  };
}

function isVersionAtLeast(parsed, minMajor, minMinor, minPatch = 0) {
  if (!parsed) return false;
  if (parsed.major !== minMajor) return parsed.major > minMajor;
  if (parsed.minor !== minMinor) return parsed.minor > minMinor;
  return parsed.patch >= minPatch;
}

function usesDockerInGauntlet(manifest, effective = null) {
  const preflight = manifest?.gauntlet?.preflightCmd;
  if (Array.isArray(preflight) && preflight[0] === "docker") {
    return true;
  }
  const cmds = Array.isArray(manifest?.gauntlet?.commands) ? manifest.gauntlet.commands : [];
  if (cmds.some((c) => Array.isArray(c?.cmd) && c.cmd[0] === "docker")) {
    return true;
  }
  const dc = effective?.worktree?.dockerCompose ?? manifest?.worktree?.dockerCompose;
  if (dc?.enabled === true) {
    return true;
  }
  if (Array.isArray(dc?.startupCmd) && dc.startupCmd[0] === "docker") {
    return true;
  }
  return false;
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
  signalContext = null,
  onProgress = null,
} = {}) {
  const checks = [];
  const sandboxFlags = parseSandboxCliFlags(values, stderr);
  if (!sandboxFlags.ok) {
    return {
      ok: false,
      checks,
      exitCode: 1,
    };
  }
  const verbose = Boolean(values.verbose);
  const animator = createCliAnimator({
    stream: stderr,
    noAnim: Boolean(values["no-anim"]),
    verbose,
  });
  if (signalContext) {
    signalContext.onCleanup = () => animator.stop();
  }

  let currentSecrets = collectSecretValues(process.env);
  const dispatchProgress = (ev) => {
    animator.handleProgress(ev);
    if (typeof onProgress === "function") {
      onProgress(ev);
    }
  };
  const onVerboseLine = verbose
    ? (line, stream) => animator.writeLogLine(`[doctor:${stream}] ${redact(line, currentSecrets)}`)
    : null;

  let plannedTotal = 3; // git, gh, adapter

  try {
    const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
    checks.push({
      name: "node >= 22",
      ok: Number.isInteger(nodeMajor) && nodeMajor >= 22,
      details: `v${process.versions.node}`,
    });

    const gitStart = Date.now();
    safeNotify(
      dispatchProgress,
      {
        type: "doctor_check_started",
        persona: "guild",
        step: "git",
        label: "Checking git >= 2.24",
        detail: "git --version",
        total: plannedTotal,
      },
      currentSecrets
    );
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
      safeNotify(
        dispatchProgress,
        {
          type: "doctor_check_done",
          persona: "guild",
          step: "git",
          label: "git >= 2.24",
          ok,
          durationMs: Date.now() - gitStart,
        },
        currentSecrets
      );
    } catch (err) {
      checks.push({
        name: "git >= 2.24",
        ok: false,
        details: err?.message || String(err),
      });
      safeNotify(
        dispatchProgress,
        {
          type: "doctor_check_done",
          persona: "guild",
          step: "git",
          label: "git >= 2.24",
          ok: false,
          durationMs: Date.now() - gitStart,
        },
        currentSecrets
      );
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
            ...(sandboxFlags.sandbox !== undefined ? { sandbox: sandboxFlags.sandbox } : {}),
            ...(sandboxFlags.sandboxImage !== undefined
              ? { sandboxImage: sandboxFlags.sandboxImage }
              : {}),
          },
          requireSandboxImage: false,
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
    currentSecrets = secretValues;

    const sandboxConfig = effective?.artificerSandbox ?? {
      enabled: Boolean(
        sandboxFlags.sandbox !== undefined
          ? sandboxFlags.sandbox
          : (localConfig.artificerSandbox?.enabled ?? false)
      ),
      image:
        sandboxFlags.sandboxImage !== undefined
          ? sandboxFlags.sandboxImage
          : (localConfig.artificerSandbox?.image ?? null),
    };
    const sandboxEnabled = Boolean(sandboxConfig?.enabled);
    const hasExistingRepo = Boolean(resolvedConfig && repoPath && fs.existsSync(repoPath));

    const worktreeEnabled = Boolean(effective?.worktree?.enabled);
    const worktreeComposeEnabled = Boolean(
      worktreeEnabled && effective?.worktree?.dockerCompose?.enabled
    );
    const needsDocker = Boolean(
      (hasExistingRepo && usesDockerInGauntlet(manifest, effective)) || sandboxEnabled
    );

    if (hasExistingRepo) {
      plannedTotal += 2; // repo working tree + base branch sync
      if (worktreeComposeEnabled) {
        plannedTotal += 1; // docker compose version check
      }
      if (Array.isArray(manifest.gauntlet?.preflightCmd) && manifest.gauntlet.preflightCmd.length > 0) {
        plannedTotal += 1;
      }
    }
    if (needsDocker) {
      plannedTotal += 1; // single deduplicated docker info check
    }
    if (sandboxEnabled) {
      plannedTotal += 2; // sandbox image + sandbox adapter
    }

    const ghStart = Date.now();
    safeNotify(
      dispatchProgress,
      {
        type: "doctor_check_started",
        persona: "guild",
        step: "gh_auth",
        label: "Checking gh auth status",
        detail: "GitHub CLI authentication",
        total: plannedTotal,
      },
      currentSecrets
    );
    try {
      const auth = await github.checkAuth({
        cwd: repoPath && fs.existsSync(repoPath) ? repoPath : guildRoot,
        secretValues,
      });
      const authOk = Boolean(auth.ok);
      checks.push({
        name: "gh auth status",
        ok: authOk,
        details: String(auth.details || "").split(/\r?\n/)[0] || (authOk ? "Authenticated" : "Not authenticated"),
      });
      safeNotify(
        dispatchProgress,
        {
          type: "doctor_check_done",
          persona: "guild",
          step: "gh_auth",
          label: "gh auth status",
          ok: authOk,
          durationMs: Date.now() - ghStart,
        },
        currentSecrets
      );
    } catch (err) {
      checks.push({
        name: "gh auth status",
        ok: false,
        details: err?.message || String(err),
      });
      safeNotify(
        dispatchProgress,
        {
          type: "doctor_check_done",
          persona: "guild",
          step: "gh_auth",
          label: "gh auth status",
          ok: false,
          durationMs: Date.now() - ghStart,
        },
        currentSecrets
      );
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
        const treeStart = Date.now();
        safeNotify(
          dispatchProgress,
          {
            type: "doctor_check_started",
            persona: "guild",
            step: "repo_working_tree",
            label: "Checking repo working tree",
            detail: resolvedConfig.repoSlug,
            total: plannedTotal,
          },
          currentSecrets
        );
        try {
          await assertCleanWorkingTree(repoPath, gitOpts);
          checks.push({
            name: "repo working tree",
            ok: true,
            details: "clean",
          });
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_done",
              persona: "guild",
              step: "repo_working_tree",
              label: "repo working tree",
              ok: true,
              durationMs: Date.now() - treeStart,
            },
            currentSecrets
          );
        } catch (err) {
          if (worktreeEnabled && err?.code === "DIRTY_WORKING_TREE") {
            checks.push({
              name: "repo working tree",
              ok: true,
              details: "dirty (allowed in worktree mode)",
            });
            safeNotify(
              dispatchProgress,
              {
                type: "doctor_check_done",
                persona: "guild",
                step: "repo_working_tree",
                label: "repo working tree",
                ok: true,
                durationMs: Date.now() - treeStart,
              },
              currentSecrets
            );
          } else {
            checks.push({
              name: "repo working tree",
              ok: false,
              details: err?.message || String(err),
            });
            safeNotify(
              dispatchProgress,
              {
                type: "doctor_check_done",
                persona: "guild",
                step: "repo_working_tree",
                label: "repo working tree",
                ok: false,
                durationMs: Date.now() - treeStart,
              },
              currentSecrets
            );
          }
        }

        const syncStart = Date.now();
        safeNotify(
          dispatchProgress,
          {
            type: "doctor_check_started",
            persona: "guild",
            step: "base_branch_sync",
            label: "Checking base branch sync",
            detail: manifest.baseBranch,
            total: plannedTotal,
          },
          currentSecrets
        );
        try {
          const sync = await checkBaseSync(repoPath, manifest.baseBranch, gitOpts);
          const synced = sync.behind === 0 && sync.ahead === 0;
          checks.push({
            name: "base branch sync",
            ok: synced,
            details: `${manifest.baseBranch} (ahead=${sync.ahead}, behind=${sync.behind})`,
          });
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_done",
              persona: "guild",
              step: "base_branch_sync",
              label: "base branch sync",
              ok: synced,
              durationMs: Date.now() - syncStart,
            },
            currentSecrets
          );
        } catch (err) {
          checks.push({
            name: "base branch sync",
            ok: false,
            details: err?.message || String(err),
          });
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_done",
              persona: "guild",
              step: "base_branch_sync",
              label: "base branch sync",
              ok: false,
              durationMs: Date.now() - syncStart,
            },
            currentSecrets
          );
        }
      }
    }

    let dockerDaemonOk = true;
    const dockerCwd = hasExistingRepo ? repoPath : guildRoot;

    if (needsDocker) {
      const dockerStart = Date.now();
      safeNotify(
        dispatchProgress,
        {
          type: "doctor_check_started",
          persona: "guild",
          step: "docker",
          label: "Checking docker",
          detail: "docker info",
          total: plannedTotal,
        },
        currentSecrets
      );
      try {
        const dockerRes = await spawnFn({
          command: "docker",
          args: ["info", "--format", "{{.ServerVersion}}"],
          cwd: dockerCwd,
          timeoutMs: 15000,
        });
        dockerDaemonOk = Boolean(!dockerRes.timedOut && dockerRes.exitCode === 0);
        checks.push({
          name: "docker",
          ok: dockerDaemonOk,
          details:
            dockerRes.exitCode === 0
              ? `Docker server ${dockerRes.stdoutText.trim() || "ready"}`
              : redact(
                  (dockerRes.stderrText || dockerRes.stdoutText || `exit ${dockerRes.exitCode}`).trim(),
                  secretValues
                ),
        });
        safeNotify(
          dispatchProgress,
          {
            type: "doctor_check_done",
            persona: "guild",
            step: "docker",
            label: "docker",
            ok: dockerDaemonOk,
            durationMs: Date.now() - dockerStart,
          },
          currentSecrets
        );
      } catch (err) {
        dockerDaemonOk = false;
        checks.push({
          name: "docker",
          ok: false,
          details: err?.message || String(err),
        });
        safeNotify(
          dispatchProgress,
          {
            type: "doctor_check_done",
            persona: "guild",
            step: "docker",
            label: "docker",
            ok: false,
            durationMs: Date.now() - dockerStart,
          },
          currentSecrets
        );
      }
    }

    if (resolvedConfig && hasExistingRepo) {
      if (worktreeComposeEnabled) {
        const composeStart = Date.now();
        const requiresOverrideTag =
          Object.keys(effective.worktree.dockerCompose.servicePorts ?? {}).length > 0;
        const minMajor = 2;
        const minMinor = requiresOverrideTag ? 24 : 0;
        const requiredLabel = `>= ${minMajor}.${minMinor}.0`;

        safeNotify(
          dispatchProgress,
          {
            type: "doctor_check_started",
            persona: "guild",
            step: "docker_compose",
            label: `Checking docker compose (${requiredLabel})`,
            detail: "docker compose version --short",
            total: plannedTotal,
          },
          currentSecrets
        );
        try {
          const composeRes = await spawnFn({
            command: "docker",
            args: ["compose", "version", "--short"],
            cwd: repoPath,
            timeoutMs: 15000,
          });
          const parsedVer = parseDockerComposeVersion(composeRes.stdoutText);
          const composeOk =
            !composeRes.timedOut &&
            composeRes.exitCode === 0 &&
            isVersionAtLeast(parsedVer, minMajor, minMinor, 0);
          checks.push({
            name: "docker compose",
            ok: composeOk,
            details: parsedVer
              ? `v${parsedVer.raw} (required ${requiredLabel})`
              : redact(
                  (composeRes.stderrText || composeRes.stdoutText || `exit ${composeRes.exitCode}`).trim(),
                  secretValues
                ),
          });
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_done",
              persona: "guild",
              step: "docker_compose",
              label: "docker compose",
              ok: composeOk,
              durationMs: Date.now() - composeStart,
            },
            currentSecrets
          );
        } catch (err) {
          checks.push({
            name: "docker compose",
            ok: false,
            details: err?.message || String(err),
          });
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_done",
              persona: "guild",
              step: "docker_compose",
              label: "docker compose",
              ok: false,
              durationMs: Date.now() - composeStart,
            },
            currentSecrets
          );
        }
      }

      if (Array.isArray(manifest.gauntlet?.preflightCmd) && manifest.gauntlet.preflightCmd.length > 0) {
        const preStart = Date.now();
        const hasStartupCmd =
          worktreeComposeEnabled &&
          Array.isArray(effective.worktree.dockerCompose.startupCmd) &&
          effective.worktree.dockerCompose.startupCmd.length > 0;
        if (hasStartupCmd) {
          checks.push({
            name: "gauntlet preflight",
            ok: true,
            details: "Deferred to per-worktree startupCmd",
          });
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_done",
              persona: "guild",
              step: "gauntlet_preflight",
              label: "gauntlet preflight",
              ok: true,
              durationMs: Date.now() - preStart,
            },
            currentSecrets
          );
        } else {
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_started",
              persona: "guild",
              step: "gauntlet_preflight",
              label: "Checking gauntlet preflight",
              detail: resolvedConfig.repoSlug,
              total: plannedTotal,
            },
            currentSecrets
          );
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
          safeNotify(
            dispatchProgress,
            {
              type: "doctor_check_done",
              persona: "guild",
              step: "gauntlet_preflight",
              label: "gauntlet preflight",
              ok: preRes.ok,
              durationMs: Date.now() - preStart,
            },
            currentSecrets
          );
        }
      }
    }

    const adapterName = values.adapter ?? effective?.adapter ?? localConfig.defaultAdapter ?? "agy";

    if (sandboxEnabled) {
      const containerBinary =
        localConfig?.adapters?.[adapterName]?.containerBinaryPath || adapterName;
      const sandboxChecks = await probeSandboxPrerequisites({
        sandboxConfig,
        adapterName,
        containerBinary,
        cwd: dockerCwd,
        env: process.env,
        secretValues,
        checkDaemon: false,
        daemonOk: dockerDaemonOk,
        spawnFn,
        onCheckEvent: (ev) => {
          if (ev.phase === "started") {
            safeNotify(
              dispatchProgress,
              {
                type: "doctor_check_started",
                persona: "guild",
                step: ev.step,
                label: ev.label,
                detail: ev.detail,
                total: plannedTotal,
              },
              currentSecrets
            );
          } else {
            safeNotify(
              dispatchProgress,
              {
                type: "doctor_check_done",
                persona: "guild",
                step: ev.step,
                label: ev.label,
                ok: Boolean(ev.ok),
                durationMs: ev.durationMs ?? 0,
              },
              currentSecrets
            );
          }
        },
      });
      checks.push(...sandboxChecks);
    }
    const adapterStart = Date.now();
    safeNotify(
      dispatchProgress,
      {
        type: "doctor_check_started",
        persona: "guild",
        step: `adapter:${adapterName}`,
        label: `Probing adapter (${adapterName})`,
        detail: adapterName,
        total: plannedTotal,
      },
      currentSecrets
    );
    try {
      const adapter = getAdapter(adapterName, localConfig);
      const runtimeDirs = ensureRuntimeDirs(guildRoot);
      const { env, secretValues: envSecrets } = buildAgentEnv({
        baseEnv: process.env,
        requiredEnvVars: adapter.requiredEnvVars(),
        runtimeDirs,
        secretEnvNames: localConfig.secretEnvVars,
      });
      const combinedSecrets = [...new Set([...secretValues, ...envSecrets])];
      currentSecrets = combinedSecrets;
      const probeExec = createAdapterExec({
        cwd: repoPath && fs.existsSync(repoPath) ? repoPath : guildRoot,
        env,
        secretValues: combinedSecrets,
        logDir: null,
        onVerboseLine,
      });
      const probeRes = await adapter.probe(probeExec);
      const probeOk = Boolean(probeRes.ok);
      checks.push({
        name: `adapter (${adapterName})`,
        ok: probeOk,
        details: redact(
          `${probeRes.version || "unknown"}${probeRes.details ? ` — ${probeRes.details}` : ""}`,
          combinedSecrets
        ),
      });
      safeNotify(
        dispatchProgress,
        {
          type: "doctor_check_done",
          persona: "guild",
          step: `adapter:${adapterName}`,
          label: `adapter (${adapterName})`,
          ok: probeOk,
          durationMs: Date.now() - adapterStart,
        },
        currentSecrets
      );
    } catch (err) {
      checks.push({
        name: `adapter (${adapterName})`,
        ok: false,
        details: err?.message || String(err),
      });
      safeNotify(
        dispatchProgress,
        {
          type: "doctor_check_done",
          persona: "guild",
          step: `adapter:${adapterName}`,
          label: `adapter (${adapterName})`,
          ok: false,
          durationMs: Date.now() - adapterStart,
        },
        currentSecrets
      );
    }

    animator.stop();
    const ok = checks.every((c) => c.ok);
    stdout.write(formatCheckTable(checks));
    return {
      ok,
      checks,
      exitCode: ok ? 0 : 1,
    };
  } finally {
    animator.stop();
    if (signalContext) {
      signalContext.onCleanup = null;
    }
  }
}
