import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { createCliAnimator } from "../cli/animator.mjs";
import { resolveConfig } from "../config/manifest.mjs";
import * as defaultGithub from "../core/github.mjs";
import { safeNotify } from "../core/progress.mjs";
import { findQuestDir, listQuests, readState } from "../core/store.mjs";
import {
  abortQuest,
  approveSpec,
  reviseSpec,
  resumeQuest,
  startQuest,
} from "../fsm/engine.mjs";

export function mapStateToExitCode(stateName) {
  if (stateName === "PAUSED_QUOTA") return 2;
  if (stateName === "BLOCKED_DM") return 3;
  if (stateName === "FAILED") return 1;
  return 0;
}

async function promptIssueSelection({ issues, stdin, stdout }) {
  if (!Array.isArray(issues) || issues.length === 0) {
    throw new Error("No open GitHub issues found for this repository.");
  }

  stdout.write("Open GitHub Issues:\n");
  for (let i = 0; i < issues.length; i += 1) {
    const issue = issues[i];
    const labels = issue.labels?.length ? ` [${issue.labels.join(", ")}]` : "";
    stdout.write(`  ${i + 1}) #${issue.number} ${issue.title}${labels}\n`);
  }

  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question("Select issue (list number or #issue): ")).trim();
    if (!answer) {
      throw new Error("No issue selected.");
    }
    if (answer.startsWith("#")) {
      const issueNum = Number.parseInt(answer.slice(1), 10);
      const found = issues.find((iss) => iss.number === issueNum);
      if (!found) {
        throw new Error(`Issue #${issueNum} is not in the open issues list.`);
      }
      return found.number;
    }
    const num = Number.parseInt(answer, 10);
    if (!Number.isInteger(num) || num <= 0) {
      throw new Error(`Invalid selection: "${answer}"`);
    }
    if (num <= issues.length) {
      return issues[num - 1].number;
    }
    const byIssueNumber = issues.find((iss) => iss.number === num);
    if (byIssueNumber) {
      return byIssueNumber.number;
    }
    throw new Error(`Selection "${answer}" did not match any listed issue.`);
  } finally {
    rl.close();
  }
}

function formatDuration(createdAt, updatedAt) {
  const start = Date.parse(createdAt);
  const end = Date.parse(updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return "unknown";
  }
  const sec = Math.floor((end - start) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  return `${min}m ${remSec}s`;
}

function printQuestList(quests, stdout) {
  if (quests.length === 0) {
    stdout.write("No quests found.\n");
    return;
  }
  stdout.write("Quests:\n");
  for (const q of quests) {
    stdout.write(`- ${q.questId} | ${q.repoSlug} | ${q.state} | ${q.updatedAt}\n`);
  }
}

function printQuestDetail(questDir, state, stdout) {
  const revKey = String(state.specRevision ?? 1);
  const substeps = state.substeps?.[revKey] ?? {};
  const completedLenses = Object.keys(substeps.lenses ?? {});
  const elapsed = formatDuration(state.createdAt, state.updatedAt);

  stdout.write(`Quest: ${state.questId}\n`);
  stdout.write(`Repo: ${state.repoSlug}\n`);
  stdout.write(`State: ${state.state}\n`);
  stdout.write(`Adapter: ${state.adapter ?? "default"} (model=${state.model ?? "default"}, effort=${state.effort ?? "default"})\n`);
  stdout.write(`Branch: ${state.branchName} (base=${state.baseBranch})\n`);
  stdout.write(`Spec Revision: ${state.specRevision} (mode=${substeps.mode ?? "none"}, lenses=${completedLenses.join(", ") || "none"})\n`);
  stdout.write(
    `Retries: spec=${state.retryCounts?.spec ?? 0}, illusionist=${state.retryCounts?.illusionist ?? 0}, artificer=${state.retryCounts?.artificerAttempts ?? 0}, gauntlet=${state.retryCounts?.gauntlet ?? 0}, paladin=${state.retryCounts?.paladin ?? 0}\n`
  );
  if (state.artificer?.activeAttempt) {
    const wavesObj = state.artificer.waves ?? {};
    const doneWaves = Object.values(wavesObj).filter(
      (w) => w?.status === "completed" || w?.status === "noop"
    ).length;
    stdout.write(
      `Artificer Waves: attempt #${state.artificer.activeAttempt} — ${doneWaves}/${state.artificer.totalWaves ?? 0} completed (mode=${state.artificer.mode ?? "waves"}, maxWorkers=${state.artificer.maxWorkers ?? 1})\n`
    );
  } else if (state.artificer?.lastCompletedAttempt) {
    const last = state.artificer.lastCompletedAttempt;
    stdout.write(
      `Artificer Waves: attempt #${last.attempt} — ${last.totalWaves ?? 0}/${last.totalWaves ?? 0} completed (mode=${last.mode ?? "waves"}, maxWorkers=${last.maxWorkers ?? 1})\n`
    );
  }
  stdout.write(`Elapsed: ${elapsed}\n`);
  if (state.pr?.url) {
    stdout.write(`PR: #${state.pr.number} (${state.pr.state}) ${state.pr.url}\n`);
  }
  if (state.escalation?.reason) {
    stdout.write(`Escalation: [${state.escalation.failedState}] ${state.escalation.reason}\n`);
  }
  stdout.write(`Quest Dir: ${questDir}\n`);
  stdout.write(`Spec Path: ${path.join(questDir, "spec.md")}\n`);
  const designPath = path.join(questDir, "design.md");
  if (state.illusionistEnabled || fs.existsSync(designPath)) {
    stdout.write(`Design Path: ${designPath}\n`);
  }
  stdout.write(`Chronicle: ${path.join(questDir, "events.jsonl")}\n`);
  stdout.write(`Artifacts: ${path.join(questDir, "artifacts")}\n`);
  stdout.write(`Logs: ${path.join(questDir, "logs")}\n`);
}

function parseParallelCliFlags(values, stderr) {
  if (values.parallel && values["no-parallel"]) {
    stderr.write("Cannot pass both --parallel and --no-parallel.\n");
    return { ok: false };
  }
  const parallel = values.parallel ? true : values["no-parallel"] ? false : undefined;

  let maxWorkers;
  if (values["max-workers"] !== undefined) {
    const parsed = Number(values["max-workers"]);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
      stderr.write(
        `Invalid --max-workers "${values["max-workers"]}": expected an integer between 1 and 8.\n`
      );
      return { ok: false };
    }
    maxWorkers = parsed;
  }

  let workerModel;
  if (values["worker-model"] !== undefined) {
    if (typeof values["worker-model"] !== "string" || values["worker-model"].trim().length === 0) {
      stderr.write("Invalid --worker-model: expected a non-empty model string.\n");
      return { ok: false };
    }
    workerModel = values["worker-model"].trim();
  }

  let workerEffort;
  if (values["worker-effort"] !== undefined) {
    if (typeof values["worker-effort"] !== "string" || values["worker-effort"].trim().length === 0) {
      stderr.write("Invalid --worker-effort: expected a non-empty effort string.\n");
      return { ok: false };
    }
    workerEffort = values["worker-effort"].trim();
  }

  return { ok: true, parallel, maxWorkers, workerModel, workerEffort };
}

/**
 * Executes `guild quest <start|revise|approve|resume|status|abort>` subcommands.
 */
export async function runQuestCommand({
  guildRoot,
  positionals = [],
  values = {},
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  github = defaultGithub,
  signalContext = null,
  onProgress = null,
} = {}) {
  const subcommand = positionals[1];

  function createAnimatorSession() {
    const animator = createCliAnimator({
      stream: stderr,
      noAnim: Boolean(values["no-anim"]),
      verbose: Boolean(values.verbose),
    });
    if (signalContext) {
      signalContext.onCleanup = () => animator.stop();
    }
    const dispatchProgress = (ev) => {
      animator.handleProgress(ev);
      if (typeof onProgress === "function") {
        onProgress(ev);
      }
    };
    const onVerboseLine = values.verbose
      ? (line, stream) => animator.writeLogLine(`[guild:${stream}] ${line}`)
      : null;
    const onWarning = (line) => animator.writeLogLine(line);
    const cleanup = () => {
      animator.stop();
      if (signalContext) {
        signalContext.onCleanup = null;
      }
    };
    return { animator, dispatchProgress, onVerboseLine, onWarning, cleanup };
  }

  if (subcommand === "start") {
    const parallelFlags = parseParallelCliFlags(values, stderr);
    if (!parallelFlags.ok) {
      return { exitCode: 1 };
    }
    let issueNumber;
    if (values.issue !== undefined) {
      issueNumber = Number(values.issue);
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
        stderr.write(`Invalid --issue "${values.issue}": expected a positive integer.\n`);
        return { exitCode: 1 };
      }
    } else if (!isTTY) {
      stderr.write("--issue <N> is required in non-interactive mode.\n");
      return { exitCode: 1 };
    }

    const { animator, dispatchProgress, onVerboseLine, onWarning, cleanup } =
      createAnimatorSession();
    try {
      if (issueNumber === undefined) {
        const { repoPath } = resolveConfig({
          guildRoot,
          repoArg: values.repo,
          configArg: values.config,
        });
        const fetchStart = Date.now();
        safeNotify(dispatchProgress, {
          type: "step_started",
          persona: "guild",
          step: "fetch_issues",
          label: "Fetching open GitHub issues",
        });
        let issues;
        try {
          issues = await github.listOpenIssues(repoPath);
        } catch (err) {
          safeNotify(dispatchProgress, {
            type: "step_failed",
            persona: "guild",
            step: "fetch_issues",
            label: "Fetch open GitHub issues",
            summary: err?.message || String(err),
            durationMs: Date.now() - fetchStart,
          });
          throw err;
        }
        safeNotify(dispatchProgress, {
          type: "step_completed",
          persona: "guild",
          step: "fetch_issues",
          label: `Fetched ${Array.isArray(issues) ? issues.length : 0} open GitHub issue(s)`,
          durationMs: Date.now() - fetchStart,
        });
        animator.pause();
        issueNumber = await promptIssueSelection({ issues, stdin, stdout });
        animator.resume();
      }

      const res = await startQuest({
        guildRoot,
        repoArg: values.repo,
        configArg: values.config,
        issueNumber,
        lenses: values.lenses,
        branch: values.branch,
        withPaladin: values["with-paladin"] ? true : undefined,
        withIllusionist: values["with-illusionist"] ? true : undefined,
        comments: values["no-comments"] ? false : undefined,
        adapter: values.adapter,
        model: values.model,
        effort: values.effort,
        parallel: parallelFlags.parallel,
        maxWorkers: parallelFlags.maxWorkers,
        workerModel: parallelFlags.workerModel,
        workerEffort: parallelFlags.workerEffort,
        verbose: Boolean(values.verbose),
        onVerboseLine,
        onProgress: dispatchProgress,
        onWarning,
        github,
        signalContext,
      });

      animator.stop();
      if (res.ok) {
        stdout.write(`Quest started: ${res.questId}\n`);
        stdout.write(`State: ${res.state.state}\n`);
        stdout.write(`Spec: ${res.specPath}\n`);
        if (res.designPath) {
          stdout.write(`Design: ${res.designPath}\n`);
        }
        stdout.write(`Unresolved checkpoints (🛑): ${res.unresolvedCheckpoints?.length ?? 0}\n`);
      } else {
        stderr.write(`Quest ${res.questId} halted in ${res.state.state}: ${res.reason}\n`);
      }
      return { exitCode: mapStateToExitCode(res.state.state), result: res };
    } finally {
      cleanup();
    }
  }

  if (subcommand === "revise") {
    const questId = positionals[2];
    if (!questId) {
      stderr.write(
        "Usage: guild quest revise <quest-id> [--re-audit] [--no-comments] [--no-anim] [--verbose]\n"
      );
      return { exitCode: 1 };
    }
    const { animator, dispatchProgress, onVerboseLine, onWarning, cleanup } =
      createAnimatorSession();
    try {
      const res = await reviseSpec({
        guildRoot,
        questId,
        reAudit: Boolean(values["re-audit"]),
        comments: values["no-comments"] ? false : undefined,
        verbose: Boolean(values.verbose),
        onVerboseLine,
        onProgress: dispatchProgress,
        onWarning,
        github,
        signalContext,
      });
      animator.stop();
      if (res.ok) {
        stdout.write(`Spec revised (rev ${res.state.specRevision}): ${res.specPath}\n`);
        if (res.designPath) {
          stdout.write(`Design: ${res.designPath}\n`);
        }
        if (res.archivedSpecPath) {
          stdout.write(`Archived DM edit: ${res.archivedSpecPath}\n`);
        }
        if (res.archivedDesignPath) {
          stdout.write(`Archived DM design edit: ${res.archivedDesignPath}\n`);
        }
        if (res.diffSummary) {
          stdout.write(`--- Diff vs DM edit ---\n${res.diffSummary}\n`);
        }
        if (res.designDiffSummary) {
          stdout.write(`--- Design diff vs DM edit ---\n${res.designDiffSummary}\n`);
        }
      } else {
        stderr.write(`Quest ${res.questId} halted in ${res.state.state}: ${res.reason}\n`);
      }
      return { exitCode: mapStateToExitCode(res.state.state), result: res };
    } finally {
      cleanup();
    }
  }

  if (subcommand === "approve") {
    const questId = positionals[2];
    if (!questId) {
      stderr.write(
        "Usage: guild quest approve <quest-id> [--with-paladin] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--no-comments] [--allow-open-checkpoints] [--force] [--no-anim] [--verbose]\n"
      );
      return { exitCode: 1 };
    }
    const parallelFlags = parseParallelCliFlags(values, stderr);
    if (!parallelFlags.ok) {
      return { exitCode: 1 };
    }
    const { animator, dispatchProgress, onVerboseLine, onWarning, cleanup } =
      createAnimatorSession();
    try {
      const res = await approveSpec({
        guildRoot,
        questId,
        withPaladin: values["with-paladin"] ? true : undefined,
        parallel: parallelFlags.parallel,
        maxWorkers: parallelFlags.maxWorkers,
        workerModel: parallelFlags.workerModel,
        workerEffort: parallelFlags.workerEffort,
        comments: values["no-comments"] ? false : undefined,
        allowOpenCheckpoints: Boolean(values["allow-open-checkpoints"]),
        force: Boolean(values.force),
        verbose: Boolean(values.verbose),
        onVerboseLine,
        onProgress: dispatchProgress,
        onWarning,
        github,
        signalContext,
      });
      animator.stop();
      if (res.ok) {
        stdout.write(`Quest ${res.questId} reached ${res.state.state}\n`);
        if (res.pr?.url) {
          stdout.write(`Pull Request: ${res.pr.url}\n`);
        }
      } else {
        stderr.write(`Quest ${res.questId} halted in ${res.state.state}: ${res.reason}\n`);
      }
      return { exitCode: mapStateToExitCode(res.state.state), result: res };
    } finally {
      cleanup();
    }
  }

  if (subcommand === "resume") {
    const questId = positionals[2];
    if (!questId) {
      stderr.write(
        "Usage: guild quest resume <quest-id> [--adapter <alt>] [--model <name>] [--effort <level>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--grant-retries <N>] [--no-comments] [--no-anim] [--verbose]\n"
      );
      return { exitCode: 1 };
    }
    const parallelFlags = parseParallelCliFlags(values, stderr);
    if (!parallelFlags.ok) {
      return { exitCode: 1 };
    }
    const { animator, dispatchProgress, onVerboseLine, onWarning, cleanup } =
      createAnimatorSession();
    try {
      const res = await resumeQuest({
        guildRoot,
        questId,
        adapter: values.adapter,
        model: values.model,
        effort: values.effort,
        parallel: parallelFlags.parallel,
        maxWorkers: parallelFlags.maxWorkers,
        workerModel: parallelFlags.workerModel,
        workerEffort: parallelFlags.workerEffort,
        grantRetries: values["grant-retries"] !== undefined ? Number(values["grant-retries"]) : undefined,
        comments: values["no-comments"] ? false : undefined,
        verbose: Boolean(values.verbose),
        onVerboseLine,
        onProgress: dispatchProgress,
        onWarning,
        github,
        signalContext,
      });
      animator.stop();
      if (res.ok) {
        stdout.write(`Quest ${res.questId} state: ${res.state.state}\n`);
        if (res.specPath) {
          stdout.write(`Spec: ${res.specPath}\n`);
        }
        if (res.designPath) {
          stdout.write(`Design: ${res.designPath}\n`);
        }
        if (res.pr?.url) {
          stdout.write(`Pull Request (${res.pr.state}): ${res.pr.url}\n`);
        }
      } else {
        stderr.write(`Quest ${res.questId} halted in ${res.state.state}: ${res.reason}\n`);
      }
      return { exitCode: mapStateToExitCode(res.state.state), result: res };
    } finally {
      cleanup();
    }
  }

  if (subcommand === "status") {
    const questId = positionals[2];
    if (!questId) {
      const quests = listQuests(guildRoot);
      printQuestList(quests, stdout);
      return { exitCode: 0, quests };
    }
    const { questDir } = findQuestDir(guildRoot, questId);
    const state = readState(questDir);
    printQuestDetail(questDir, state, stdout);
    return { exitCode: 0, state, questDir };
  }

  if (subcommand === "abort") {
    const questId = positionals[2];
    if (!questId) {
      stderr.write("Usage: guild quest abort <quest-id> [--to-base]\n");
      return { exitCode: 1 };
    }
    const res = await abortQuest({
      guildRoot,
      questId,
      toBase: Boolean(values["to-base"]),
      verbose: Boolean(values.verbose),
      signalContext,
    });
    stdout.write(`Quest ${res.questId} marked ${res.state.state}.\n`);
    return { exitCode: 0, result: res };
  }

  stderr.write(
    `Unknown quest subcommand "${String(subcommand ?? "")}". Expected: start | revise | approve | resume | status | abort.\n`
  );
  return { exitCode: 1 };
}
