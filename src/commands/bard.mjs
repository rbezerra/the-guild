import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/index.mjs";
import { createCliAnimator } from "../cli/animator.mjs";
import { canonicalizePath } from "../config/manifest.mjs";
import { safeNotify } from "../core/progress.mjs";
import { collectSecretValues } from "../core/redactor.mjs";
import {
  acquireProcessLock,
  acquireQuestProcessLock,
  appendEventSerialized,
  findQuestDir,
  readState,
  writeStateSerialized,
} from "../core/store.mjs";
import { formatGold } from "../core/usage.mjs";
import { validateLocalConfig, validateManifest } from "../core/validators.mjs";
import {
  buildQuestMeta,
  createRateLimitedRunner,
  createRateLimitEventRecorder,
  createUsageRecorder,
} from "../fsm/engine.mjs";
import { runBard } from "../roles/bard.mjs";

const ALLOWED_LANGS = new Set(["pt-BR", "en"]);

function loadLocalConfig(guildRoot) {
  const localPath = path.join(guildRoot, "guild.local.json");
  const exists = fs.existsSync(localPath);
  const raw = exists ? JSON.parse(fs.readFileSync(localPath, "utf8")) : {};
  const res = validateLocalConfig(raw, { fromFile: exists });
  if (!res.ok) {
    throw new Error(
      `Invalid guild.local.json: ${res.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`
    );
  }
  return res.value;
}

function loadManifestOptional(guildRoot, repoSlug) {
  const manifestPath = path.join(guildRoot, "repos", `${repoSlug}.json`);
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const res = validateManifest(raw);
  return res.ok ? res.value : null;
}

/**
 * Executes `guild bard <quest-id> [--lang pt-BR|en] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]`.
 */
export async function runBardCommand({
  guildRoot,
  positionals = [],
  values = {},
  stdout = process.stdout,
  stderr = process.stderr,
  sleepFn,
  signalContext = null,
  onProgress = null,
} = {}) {
  const questId = positionals[1];
  if (!questId) {
    stderr.write(
      "Usage: guild bard <quest-id> [--lang pt-BR|en] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]\n"
    );
    return { exitCode: 1 };
  }

  const lang = values.lang ?? "pt-BR";
  if (!ALLOWED_LANGS.has(lang)) {
    stderr.write(`Invalid --lang "${lang}". Supported languages: pt-BR, en.\n`);
    return { exitCode: 1 };
  }

  const animator = createCliAnimator({
    stream: stderr,
    noAnim: Boolean(values["no-anim"]),
    verbose: Boolean(values.verbose),
  });
  let procLock = null;
  const cleanupSignalResources = () => {
    animator.stop();
    if (procLock) {
      procLock.release();
    }
  };
  if (signalContext) {
    signalContext.onCleanup = cleanupSignalResources;
  }

  const dispatchProgress = (ev) => {
    animator.handleProgress(ev);
    if (typeof onProgress === "function") {
      onProgress(ev);
    }
  };

  try {
    const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
    const localConfig = loadLocalConfig(guildRoot);
    const manifest = loadManifestOptional(guildRoot, repoSlug);
    const secretValues = collectSecretValues(process.env, localConfig.secretEnvVars);
    const canonicalRepoPath = canonicalizePath(
      localConfig?.repos?.[repoSlug]?.repoPath || questDir
    );
    const preLockState = readState(questDir);
    const effectiveAdapter =
      values.adapter ?? preLockState.adapter ?? localConfig.defaultAdapter ?? "agy";
    // Validate adapter fail-fast before acquiring the process lock.
    getAdapter(effectiveAdapter, localConfig);

    try {
      procLock =
        preLockState.checkoutMode === "worktree"
          ? await acquireQuestProcessLock(questDir, {
              repoSlug,
              canonicalRepoPath,
              questId,
            })
          : await acquireProcessLock(guildRoot, repoSlug, canonicalRepoPath, questId);
    } catch (err) {
      if (err?.code === "LOCK_HELD") {
        const holderPid = err?.holder?.pid ?? "unknown";
        const holderQuest = err?.holder?.questId ?? "unknown";
        stderr.write(
          `Cannot run bard for "${questId}": process lock for "${repoSlug}" is held by PID ${holderPid} (quest ${holderQuest}). Wait for the active Guild process to finish and retry.\n`
        );
        return { exitCode: 1 };
      }
      throw err;
    }

    if (signalContext) {
      signalContext.releaseLock = procLock.release;
    }

    const state = readState(questDir);

    safeNotify(
      dispatchProgress,
      {
        type: "quest_init",
        persona: "bard",
        questMeta: buildQuestMeta(state),
      },
      secretValues
    );

    const onVerboseLine = values.verbose
      ? (line, stream) => animator.writeLogLine(`[guild:${stream}] ${line}`)
      : null;

    const persistState = async (stateOrUpdater) => {
      if (typeof stateOrUpdater === "function") {
        return await writeStateSerialized(questDir, async (current) => {
          const updated = await stateOrUpdater(current);
          const next = updated !== undefined ? updated : current;
          next.updatedAt = new Date().toISOString();
          return next;
        });
      }
      stateOrUpdater.updatedAt = new Date().toISOString();
      return await writeStateSerialized(questDir, stateOrUpdater);
    };
    const recordEvent = async (ev) =>
      await appendEventSerialized(
        questDir,
        {
          questId: ev.questId ?? state.questId,
          ...ev,
        },
        secretValues
      );

    const activeAdapter = values.adapter ?? state.adapter ?? localConfig.defaultAdapter ?? "agy";
    const invokeAdapter = createRateLimitedRunner({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      adapterName: activeAdapter,
      cliModel: values.model,
      cliEffort: values.effort,
      secretValues,
      verbose: Boolean(values.verbose),
      sleepFn,
      onVerboseLine,
      onProgress: dispatchProgress,
      onUsageRecorded: createUsageRecorder(state, persistState),
      onRateLimitUsageEvent: createRateLimitEventRecorder(state, recordEvent),
      signalContext,
    });

    const res = await runBard({
      guildRoot,
      questDir,
      state,
      manifest,
      lang,
      adapterName: activeAdapter,
      invokeAdapter,
      secretValues,
      recordEvent,
      onProgress: dispatchProgress,
    });

    animator.stop();
    if (res.ok) {
      stdout.write(`Bard draft written: ${res.draftPath}\n`);
      if (Number.isFinite(res.usage?.totalTokens) && res.usage.totalTokens > 0) {
        const bardFormatted = formatGold(res.usage.totalTokens, {
          estimated: Boolean(res.usage.estimated),
        });
        const totals = state?.tokenUsage?.totals;
        const questTotal =
          Number.isFinite(res.questTotalGold) && res.questTotalGold > 0
            ? res.questTotalGold
            : (totals?.totalTokens ?? res.usage.totalTokens);
        const questEstimated =
          (totals?.calls ?? 0) > 0 && (totals?.estimatedCalls ?? 0) > 0
            ? true
            : Boolean(res.usage.estimated);
        const questTotalFormatted = formatGold(questTotal, {
          estimated: questEstimated,
        });
        stdout.write(`Bard gold: ${bardFormatted} (quest total: ${questTotalFormatted})\n`);
      }
      return { exitCode: 0, result: res };
    }

    stderr.write(`Bard failed (${res.pauseOrBlock}): ${res.reason}\n`);
    return {
      exitCode: res.pauseOrBlock === "PAUSED_QUOTA" ? 2 : 3,
      result: res,
    };
  } finally {
    animator.stop();
    if (procLock) {
      procLock.release();
    }
    if (signalContext) {
      signalContext.onCleanup = null;
      if (signalContext.releaseLock === procLock?.release) {
        signalContext.releaseLock = null;
      }
    }
  }
}
