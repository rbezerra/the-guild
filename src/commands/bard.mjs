import fs from "node:fs";
import path from "node:path";
import { createCliAnimator } from "../cli/animator.mjs";
import { safeNotify } from "../core/progress.mjs";
import { collectSecretValues } from "../core/redactor.mjs";
import { findQuestDir, readState } from "../core/store.mjs";
import { validateLocalConfig, validateManifest } from "../core/validators.mjs";
import { createRateLimitedRunner } from "../fsm/engine.mjs";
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
 * Executes `guild bard <quest-id> [--lang pt-BR|en] [--no-anim] [--verbose]`.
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
    stderr.write("Usage: guild bard <quest-id> [--lang pt-BR|en] [--no-anim] [--verbose]\n");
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
  if (signalContext) {
    signalContext.onCleanup = () => animator.stop();
  }

  const dispatchProgress = (ev) => {
    animator.handleProgress(ev);
    if (typeof onProgress === "function") {
      onProgress(ev);
    }
  };

  try {
    const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
    const state = readState(questDir);
    const localConfig = loadLocalConfig(guildRoot);
    const manifest = loadManifestOptional(guildRoot, repoSlug);
    const secretValues = collectSecretValues(process.env, localConfig.secretEnvVars);

    const labels = Array.isArray(state?.issueSnapshot?.labels) ? state.issueSnapshot.labels : [];
    const isBoss = labels.some((l) => String(l).toLowerCase() === "boss");
    safeNotify(
      dispatchProgress,
      {
        type: "quest_init",
        persona: "bard",
        questMeta: {
          questId: state.questId,
          issueNumber: state.issueSnapshot?.number ?? null,
          issueTitle: state.issueSnapshot?.title ?? "",
          isBoss,
          illusionistEnabled: Boolean(state.illusionistEnabled),
          paladinEnabled: Boolean(state.paladinEnabled),
          lenses: Array.isArray(state.lenses) ? [...state.lenses] : [],
        },
      },
      secretValues
    );

    const onVerboseLine = values.verbose
      ? (line, stream) => animator.writeLogLine(`[guild:${stream}] ${line}`)
      : null;

    const invokeAdapter = createRateLimitedRunner({
      guildRoot,
      questDir,
      state,
      manifest,
      localConfig,
      adapterName: values.adapter ?? state.adapter,
      model: values.model ?? state.model,
      effort: values.effort ?? state.effort,
      secretValues,
      verbose: Boolean(values.verbose),
      sleepFn,
      onVerboseLine,
      onProgress: dispatchProgress,
    });

    const res = await runBard({
      guildRoot,
      questDir,
      state,
      manifest,
      lang,
      invokeAdapter,
      secretValues,
      onProgress: dispatchProgress,
    });

    animator.stop();
    if (res.ok) {
      stdout.write(`Bard draft written: ${res.draftPath}\n`);
      return { exitCode: 0, result: res };
    }

    stderr.write(`Bard failed (${res.pauseOrBlock}): ${res.reason}\n`);
    return {
      exitCode: res.pauseOrBlock === "PAUSED_QUOTA" ? 2 : 3,
      result: res,
    };
  } finally {
    animator.stop();
    if (signalContext) {
      signalContext.onCleanup = null;
    }
  }
}
