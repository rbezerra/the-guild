import fs from "node:fs";
import path from "node:path";
import { safeNotify } from "../core/progress.mjs";
import { redact } from "../core/redactor.mjs";
import { writeArtifact } from "../core/store.mjs";
import { DEFAULT_TIMEOUTS_SEC, validateMarkdownArtifact } from "../core/validators.mjs";

const ALLOWED_BARD_STATES = new Set(["AWAITING_PR_APPROVAL", "COMPLETED", "ABORTED"]);
const MAX_BARD_PATCH_BYTES = 32768;

/**
 * @param {string} status
 * @returns {"PAUSED_QUOTA" | "BLOCKED_DM"}
 */
function mapAdapterFailureToPauseOrBlock(status) {
  if (status === "quota_exhausted" || status === "rate_limited") {
    return "PAUSED_QUOTA";
  }
  return "BLOCKED_DM";
}

function renderPromptTemplate(templatePath, vars) {
  let content = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n");
  for (const [key, value] of Object.entries(vars)) {
    const token = `{{${key}}}`;
    const replacement = value === null || value === undefined ? "" : String(value);
    content = content.split(token).join(replacement);
  }
  return content;
}

function sliceUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0 || !str) {
    return "";
  }
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) {
    return str;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function truncateUtf8WithNote(text, maxBytes, note) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const noteBytes = Buffer.byteLength(note, "utf8");
  if (noteBytes >= maxBytes) {
    return sliceUtf8Bytes(note, maxBytes);
  }
  return sliceUtf8Bytes(text, maxBytes - noteBytes) + note;
}

function loadAttemptPatches(questDir, secretValues) {
  const artifactsDir = path.join(questDir, "artifacts");
  if (!fs.existsSync(artifactsDir)) {
    return "_(No attempt patches recorded.)_";
  }

  const patchFiles = fs
    .readdirSync(artifactsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^attempt-(\d+)\.patch$/i.test(entry.name))
    .map((entry) => {
      const match = /^attempt-(\d+)\.patch$/i.exec(entry.name);
      return {
        name: entry.name,
        num: Number.parseInt(match[1], 10),
        absPath: path.join(artifactsDir, entry.name),
      };
    })
    .sort((a, b) => a.num - b.num);

  if (patchFiles.length === 0) {
    return "_(No attempt patches recorded.)_";
  }

  const parts = [];
  for (const file of patchFiles) {
    const raw = fs.readFileSync(file.absPath, "utf8").replace(/\r\n/g, "\n");
    const clean = redact(raw, secretValues).trimEnd();
    parts.push(`### ${file.name}\n\n\`\`\`diff\n${clean}\n\`\`\``);
  }

  const combined = parts.join("\n\n");
  const truncationNote = `\n\n...[attempt patches truncated at ${MAX_BARD_PATCH_BYTES}-byte cap]`;
  return truncateUtf8WithNote(combined, MAX_BARD_PATCH_BYTES, truncationNote);
}

function formatPrInfo(pr) {
  if (!pr || (!pr.number && !pr.url && !pr.state)) {
    return "_(No Pull Request opened.)_";
  }
  const lines = [];
  if (pr.number) lines.push(`- **PR Number:** #${pr.number}`);
  if (pr.url) lines.push(`- **URL:** ${pr.url}`);
  if (pr.state) lines.push(`- **State:** ${pr.state}`);
  return lines.join("\n");
}

/**
 * Run the offline, read-only Bard technical writer inside `questDir` against curated
 * redacted milestone artifacts and write `drafts/article-${lang}.md`.
 *
 * @param {object} params
 * @returns {Promise<
 *   | { ok: true, draftPath: string, relPath: string, usage: object | null, questTotalGold: number }
 *   | { ok: false, pauseOrBlock: "PAUSED_QUOTA" | "BLOCKED_DM", reason: string }
 * >}
 */
export async function runBard({
  guildRoot,
  questDir,
  state,
  manifest = null,
  lang = "pt-BR",
  adapterName = null,
  invokeAdapter,
  secretValues = [],
  recordEvent = null,
  onProgress = null,
}) {
  if (!state || !ALLOWED_BARD_STATES.has(state.state)) {
    return {
      ok: false,
      pauseOrBlock: "BLOCKED_DM",
      reason: `Bard requires quest state in AWAITING_PR_APPROVAL, COMPLETED, or ABORTED (got "${state?.state ?? "unknown"}").`,
    };
  }

  const specPath = path.join(questDir, "spec.md");
  const eventsPath = path.join(questDir, "events.jsonl");
  const hasSpec = fs.existsSync(specPath);
  const hasEvents = fs.existsSync(eventsPath);
  if (!hasSpec && !hasEvents) {
    return {
      ok: false,
      pauseOrBlock: "BLOCKED_DM",
      reason: "Bard requires spec.md or events.jsonl to exist in the quest directory.",
    };
  }

  if (typeof invokeAdapter !== "function") {
    throw new TypeError("runBard requires an invokeAdapter callback.");
  }

  const emitEvent = typeof recordEvent === "function"
    ? async (event) => recordEvent(event)
    : null;
  const recordedAdapter = adapterName ?? state.adapter ?? null;

  const startMs = Date.now();
  const stepId = `bard-${lang}`;
  const relPath = `drafts/article-${lang}.md`;
  safeNotify(
    onProgress,
    {
      type: "step_started",
      persona: "bard",
      step: stepId,
      label: "Drafting chronicle article",
      detail: `lang: ${lang} (${relPath})`,
    },
    secretValues
  );

  const specText = hasSpec
    ? redact(fs.readFileSync(specPath, "utf8").replace(/\r\n/g, "\n"), secretValues)
    : "_(No spec.md was generated before quest ended.)_";

  const designPath = path.join(questDir, "design.md");
  const designText = fs.existsSync(designPath)
    ? redact(fs.readFileSync(designPath, "utf8").replace(/\r\n/g, "\n"), secretValues)
    : "_(No Illusionist visual spec was generated for this quest.)_";

  const goldfishSummaryPath = path.join(questDir, "artifacts", "goldfish-summary.md");
  const goldfishSummaryText = fs.existsSync(goldfishSummaryPath)
    ? redact(fs.readFileSync(goldfishSummaryPath, "utf8").replace(/\r\n/g, "\n"), secretValues)
    : "_(No Goldfish summary available.)_";

  const chronicleText = hasEvents
    ? redact(fs.readFileSync(eventsPath, "utf8").replace(/\r\n/g, "\n"), secretValues).trim() ||
      "_(Chronicle is empty.)_"
    : "_(No chronicle events recorded.)_";

  const prInfoText = redact(formatPrInfo(state.pr), secretValues);
  const attemptPatchesText = loadAttemptPatches(questDir, secretValues);

  const assembledPrompt = renderPromptTemplate(
    path.join(guildRoot, "prompts", "roles", "bard.md"),
    {
      LANG: lang,
      QUEST_ID: state.questId,
      SPEC_MD: specText,
      DESIGN_MD: designText,
      GOLDFISH_SUMMARY: goldfishSummaryText,
      CHRONICLE_EVENTS: chronicleText,
      PR_INFO: prInfoText,
      ATTEMPT_PATCHES: attemptPatchesText,
    }
  );
  const promptArtifact = writeArtifact(
    questDir,
    `logs/prompt-bard-${lang}.md`,
    redact(assembledPrompt, secretValues)
  );

  const timeoutMs = (manifest?.timeoutsSec?.bard ?? DEFAULT_TIMEOUTS_SEC.bard) * 1000;
  let adapterRes;
  try {
    adapterRes = await invokeAdapter({
      role: "bard",
      promptFile: promptArtifact.absPath,
      cwd: questDir,
      permissionMode: "read_only",
      timeoutMs,
      stage: state.state,
      step: stepId,
    });
  } catch (err) {
    const reason = `Bard adapter threw an error: ${err?.message || String(err)}`;
    const durationMs = Date.now() - startMs;
    if (emitEvent) {
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: state.state,
        toState: state.state,
        stage: state.state,
        actor: "bard",
        adapter: recordedAdapter,
        step: stepId,
        lang,
        status: "crash",
        model: null,
        effort: null,
        durationMs,
        summary: reason,
      });
    }
    safeNotify(
      onProgress,
      {
        type: "step_failed",
        persona: "bard",
        step: stepId,
        label: `Chronicle (${lang})`,
        detail: lang,
        summary: reason,
        durationMs,
      },
      secretValues
    );
    return {
      ok: false,
      pauseOrBlock: "BLOCKED_DM",
      reason,
    };
  }

  const singleUsage = adapterRes?.usage;
  const model = adapterRes?.resolvedModel ?? null;
  const effort = adapterRes?.resolvedEffort ?? null;

  if (!adapterRes || adapterRes.status !== "ok") {
    const status = adapterRes?.status ?? "crash";
    const reason = `Bard failed with adapter status "${status}"${adapterRes?.error ? `: ${adapterRes.error}` : ""}`;
    const durationMs = adapterRes?.durationMs ?? Date.now() - startMs;
    if (emitEvent) {
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: state.state,
        toState: state.state,
        stage: state.state,
        actor: "bard",
        adapter: recordedAdapter,
        step: stepId,
        lang,
        status,
        model,
        effort,
        durationMs,
        ...(singleUsage ? { usage: singleUsage } : {}),
        summary: reason,
      });
    }
    safeNotify(
      onProgress,
      {
        type: "step_failed",
        persona: "bard",
        step: stepId,
        label: `Chronicle (${lang})`,
        detail: lang,
        summary: reason,
        durationMs,
        ...(singleUsage ? { usage: singleUsage } : {}),
      },
      secretValues
    );
    return {
      ok: false,
      pauseOrBlock: mapAdapterFailureToPauseOrBlock(status),
      reason,
    };
  }

  const validation = validateMarkdownArtifact(adapterRes.resultText);
  if (!validation.ok) {
    const reason = `Bard output failed Markdown validation: ${validation.errors.join("; ")}`;
    const durationMs = adapterRes.durationMs ?? Date.now() - startMs;
    if (emitEvent) {
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: state.state,
        toState: state.state,
        stage: state.state,
        actor: "bard",
        adapter: recordedAdapter,
        step: stepId,
        lang,
        status: "invalid_markdown",
        model,
        effort,
        durationMs,
        ...(singleUsage ? { usage: singleUsage } : {}),
        summary: reason,
      });
    }
    safeNotify(
      onProgress,
      {
        type: "step_failed",
        persona: "bard",
        step: stepId,
        label: `Chronicle (${lang})`,
        detail: lang,
        summary: reason,
        durationMs,
        ...(singleUsage ? { usage: singleUsage } : {}),
      },
      secretValues
    );
    return {
      ok: false,
      pauseOrBlock: "BLOCKED_DM",
      reason,
    };
  }

  const cleanDraft = redact(validation.markdown, secretValues);
  const written = writeArtifact(questDir, relPath, cleanDraft);
  const durationMs = adapterRes.durationMs ?? Date.now() - startMs;

  if (emitEvent) {
    await emitEvent({
      questId: state.questId,
      eventType: "bard_completed",
      fromState: state.state,
      toState: state.state,
      actor: "bard",
      adapter: recordedAdapter,
      step: stepId,
      lang,
      status: "ok",
      model,
      effort,
      durationMs,
      ...(singleUsage ? { usage: singleUsage } : {}),
      summary: `Drafted ${written.path}`,
      artifactRefs: [written.path],
    });
  }

  safeNotify(
    onProgress,
    {
      type: "step_completed",
      persona: "bard",
      step: stepId,
      label: `Drafted ${relPath}`,
      detail: lang,
      durationMs,
      ...(singleUsage ? { usage: singleUsage } : {}),
    },
    secretValues
  );

  return {
    ok: true,
    draftPath: written.absPath,
    relPath: written.path,
    usage: adapterRes.usage ?? null,
    questTotalGold: state?.tokenUsage?.totals?.totalTokens ?? 0,
  };
}
