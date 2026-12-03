import fs from "node:fs";
import path from "node:path";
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
 * Executes `guild bard <quest-id> [--lang pt-BR|en] [--verbose]`.
 */
export async function runBardCommand({
  guildRoot,
  positionals = [],
  values = {},
  stdout = process.stdout,
  stderr = process.stderr,
  sleepFn,
} = {}) {
  const questId = positionals[1];
  if (!questId) {
    stderr.write("Usage: guild bard <quest-id> [--lang pt-BR|en] [--verbose]\n");
    return { exitCode: 1 };
  }

  const lang = values.lang ?? "pt-BR";
  if (!ALLOWED_LANGS.has(lang)) {
    stderr.write(`Invalid --lang "${lang}". Supported languages: pt-BR, en.\n`);
    return { exitCode: 1 };
  }

  const { questDir, repoSlug } = findQuestDir(guildRoot, questId);
  const state = readState(questDir);
  const localConfig = loadLocalConfig(guildRoot);
  const manifest = loadManifestOptional(guildRoot, repoSlug);
  const secretValues = collectSecretValues(process.env, localConfig.secretEnvVars);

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
  });

  const res = await runBard({
    guildRoot,
    questDir,
    state,
    lang,
    invokeAdapter,
    secretValues,
  });

  if (res.ok) {
    stdout.write(`Bard draft written: ${res.draftPath}\n`);
    return { exitCode: 0, result: res };
  }

  stderr.write(`Bard failed (${res.pauseOrBlock}): ${res.reason}\n`);
  return {
    exitCode: res.pauseOrBlock === "PAUSED_QUOTA" ? 2 : 3,
    result: res,
  };
}
