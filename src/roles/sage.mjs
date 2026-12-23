import fs from "node:fs";
import path from "node:path";
import { ensureFreshContextPack } from "../core/context-pack.mjs";
import {
  archiveAndRollback,
  assertUnchangedRepo,
  getHeadSha,
  snapshotIgnoredFiles,
} from "../core/git.mjs";
import { safeNotify } from "../core/progress.mjs";
import { redact } from "../core/redactor.mjs";
import {
  appendEvent,
  computeSha256,
  writeArtifact,
  writeState,
} from "../core/store.mjs";
import { addUsage, summarizeUsageForScope } from "../core/usage.mjs";
import {
  DEFAULT_RETRY_LIMITS,
  DEFAULT_TIMEOUTS_SEC,
  findUnresolvedCheckpoints,
  validateMarkdownArtifact,
} from "../core/validators.mjs";

const SEVERITY_BULLET_RE = /^[-*]\s*\[(BLOCKER|MAJOR|NIT)\]/gim;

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

function isSubstepCompleted(questDir, record) {
  if (!record || typeof record.path !== "string" || typeof record.sha256 !== "string") {
    return false;
  }
  const absPath = path.join(questDir, record.path);
  if (!fs.existsSync(absPath)) {
    return false;
  }
  try {
    return computeSha256(absPath) === record.sha256;
  } catch {
    return false;
  }
}

function countSeverities(markdown) {
  const counts = { BLOCKER: 0, MAJOR: 0, NIT: 0 };
  if (typeof markdown !== "string") {
    return counts;
  }
  SEVERITY_BULLET_RE.lastIndex = 0;
  let match;
  while ((match = SEVERITY_BULLET_RE.exec(markdown)) !== null) {
    const sev = match[1].toUpperCase();
    if (Object.hasOwn(counts, sev)) {
      counts[sev] += 1;
    }
  }
  return counts;
}

function normalizeLensOutputs(lensOutputs) {
  if (Array.isArray(lensOutputs)) {
    return lensOutputs.map((entry) => ({
      lens: String(entry?.lens ?? entry?.name ?? "unknown"),
      markdown: String(entry?.markdown ?? ""),
    }));
  }
  if (lensOutputs && typeof lensOutputs === "object") {
    return Object.entries(lensOutputs).map(([lens, markdown]) => ({
      lens,
      markdown: String(markdown ?? ""),
    }));
  }
  return [];
}

/**
 * Compile Goldfish lens Markdown reviews into a deterministic summary with a
 * BLOCKER / MAJOR / NIT severity-count Markdown table followed by per-lens H2 sections.
 *
 * @param {Array<{ lens: string, markdown: string }> | Record<string, string>} lensOutputs
 * @returns {string}
 */
export function compileGoldfishSummary(lensOutputs) {
  const entries = normalizeLensOutputs(lensOutputs);
  const totals = { BLOCKER: 0, MAJOR: 0, NIT: 0 };

  const tableLines = [
    "# Goldfish Review Summary",
    "",
    "| Lens | BLOCKER | MAJOR | NIT |",
    "| :--- | :---: | :---: | :---: |",
  ];

  const sections = [];

  for (const { lens, markdown } of entries) {
    const counts = countSeverities(markdown);
    totals.BLOCKER += counts.BLOCKER;
    totals.MAJOR += counts.MAJOR;
    totals.NIT += counts.NIT;
    tableLines.push(`| ${lens} | ${counts.BLOCKER} | ${counts.MAJOR} | ${counts.NIT} |`);

    const normalizedMd = markdown.replace(/\r\n/g, "\n").trim();
    sections.push(`## Lens: ${lens}\n\n${normalizedMd}`);
  }

  tableLines.push(`| **Total** | **${totals.BLOCKER}** | **${totals.MAJOR}** | **${totals.NIT}** |`);

  const body = [tableLines.join("\n"), ...sections].join("\n\n");
  return body.endsWith("\n") ? body : `${body}\n`;
}

/**
 * Execute the Sage & Goldfish EGM analysis phase (`initial`, `revise`, or `re_audit`)
 * with per-substep SHA-256 checkpointing, bounded Markdown validation retries,
 * and post-call read-only Git enforcement.
 *
 * @param {object} params
 * @returns {Promise<
 *   | { ok: true, state: object, specPath: string, baselinePath: string, unresolvedCheckpoints: string[], specMarkdown: string, durationMs?: number, usage: object | null, taskBreakdown: Record<string, object> }
 *   | { ok: false, pauseOrBlock: "PAUSED_QUOTA" | "BLOCKED_DM", reason: string, state: object, archivedDir?: string }
 * >}
 */
export async function runSagePhase({
  guildRoot,
  questDir,
  state,
  manifest,
  repoPath,
  gitGlobalArgs = [],
  mode = "initial",
  nextState = "AWAITING_SPEC_APPROVAL",
  invokeAdapter,
  secretValues = [],
  persistState,
  recordEvent,
  onPersonaComplete = null,
  onProgress = null,
}) {
  if (mode !== "initial" && mode !== "revise" && mode !== "re_audit") {
    throw new Error(`Invalid Sage mode "${String(mode)}". Expected "initial", "revise", or "re_audit".`);
  }
  if (typeof invokeAdapter !== "function") {
    throw new TypeError("runSagePhase requires an invokeAdapter callback.");
  }

  const persist = typeof persistState === "function"
    ? async (nextState) => persistState(nextState)
    : async (nextState) => writeState(questDir, nextState);

  const emitEvent = typeof recordEvent === "function"
    ? async (event) => recordEvent(event)
    : async (event) => appendEvent(questDir, event, secretValues);

  const gitOpts = { guildRoot, gitGlobalArgs, secretValues };
  const expectedHeadSha = await getHeadSha(repoPath, gitOpts);
  const preIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);

  const rev = String(state.specRevision ?? 1);
  if (!state.substeps || typeof state.substeps !== "object") {
    state.substeps = {};
  }
  if (!state.substeps[rev] || typeof state.substeps[rev] !== "object") {
    state.substeps[rev] = { mode, lenses: {} };
  } else {
    state.substeps[rev].mode = mode;
    if (!state.substeps[rev].lenses || typeof state.substeps[rev].lenses !== "object") {
      state.substeps[rev].lenses = {};
    }
  }
  state.updatedAt = new Date().toISOString();
  await persist(state);

  const contextPackInfo = await ensureFreshContextPack(
    questDir,
    repoPath,
    manifest,
    state.issueSnapshot,
    secretValues
  );
  const contextPackText = fs.readFileSync(contextPackInfo.absPath, "utf8").replace(/\r\n/g, "\n");

  const sageTimeoutMs = (manifest?.timeoutsSec?.sage ?? DEFAULT_TIMEOUTS_SEC.sage) * 1000;
  const goldfishTimeoutMs = (manifest?.timeoutsSec?.goldfish ?? DEFAULT_TIMEOUTS_SEC.goldfish) * 1000;
  const specRetryLimit =
    (manifest?.retryLimits?.spec ?? DEFAULT_RETRY_LIMITS.spec) +
    (state.grantedRetries?.spec ?? 0);

  async function runMarkdownStep({
    stepId,
    role,
    templateRelPath,
    templateVars,
    outputRelPaths,
    timeoutMs,
    onSuccess,
    progressMeta = {},
  }) {
    let validationFeedback = "";
    let stepUsage = null;
    const stepLabel = progressMeta.label || stepId;
    const completedLabel = progressMeta.completedLabel || stepLabel;
    const lensMeta = progressMeta.lens !== undefined ? { lens: progressMeta.lens } : {};
    const extraMeta = {
      ...(progressMeta.lensIndex !== undefined ? { lensIndex: progressMeta.lensIndex } : {}),
      ...(progressMeta.lensTotal !== undefined ? { lensTotal: progressMeta.lensTotal } : {}),
    };

    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: role,
        stage: "ANALYZING",
        step: stepId,
        label: stepLabel,
        ...(progressMeta.detail !== undefined ? { detail: progressMeta.detail } : {}),
        ...extraMeta,
      },
      secretValues
    );

    while (true) {
      let promptBody = renderPromptTemplate(path.join(guildRoot, templateRelPath), templateVars);
      if (validationFeedback) {
        promptBody = `${promptBody.trimEnd()}\n\n${validationFeedback}\n`;
      }
      const redactedPrompt = redact(promptBody, secretValues);
      const promptArtifact = writeArtifact(questDir, `logs/prompt-${stepId}.md`, redactedPrompt);

      let adapterRes;
      try {
        adapterRes = await invokeAdapter({
          role,
          promptFile: promptArtifact.absPath,
          cwd: repoPath,
          permissionMode: "read_only",
          timeoutMs,
          stage: "ANALYZING",
          revision: Number(rev),
          step: stepId,
        });
      } catch (err) {
        const reason = `${role} adapter invocation threw an error during ${stepId}: ${err?.message || String(err)}`;
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: role,
          adapter: state.adapter ?? null,
          step: stepId,
          ...lensMeta,
          attempt: Number(rev),
          status: "crash",
          model: null,
          effort: null,
          durationMs: 0,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          summary: reason,
        });
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: reason,
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
          },
          secretValues
        );
        return {
          ok: false,
          pauseOrBlock: "BLOCKED_DM",
          reason,
        };
      }

      stepUsage = addUsage(stepUsage, adapterRes?.usage);
      const singleUsage = adapterRes?.usage;
      const model = adapterRes?.resolvedModel ?? null;
      const effort = adapterRes?.resolvedEffort ?? null;

      try {
        await assertUnchangedRepo(repoPath, expectedHeadSha, gitOpts);
      } catch (mutationErr) {
        const archiveDir = path.join(questDir, "artifacts", `aborted-ANALYZING-rev${rev}-${stepId}`);
        try {
          await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);
        } catch {
          // Best-effort rollback if repo mutation check failed
        }
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: role,
          adapter: state.adapter ?? null,
          step: stepId,
          ...lensMeta,
          attempt: Number(rev),
          status: "rollback",
          model,
          effort,
          durationMs: adapterRes?.durationMs ?? 0,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          ...(singleUsage ? { usage: singleUsage } : {}),
          summary: mutationErr.message,
        });
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: mutationErr.message,
            durationMs: adapterRes?.durationMs ?? 0,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
          },
          secretValues
        );
        return {
          ok: false,
          pauseOrBlock: "BLOCKED_DM",
          reason: mutationErr.message,
          archivedDir: archiveDir,
        };
      }

      if (!adapterRes || adapterRes.status !== "ok") {
        const status = adapterRes?.status ?? "crash";
        const detail = adapterRes?.error ? `: ${adapterRes.error}` : "";
        const reason = `${role} step "${stepId}" failed with adapter status "${status}"${detail}`;
        await emitEvent({
          questId: state.questId,
          eventType: "invocation_failed",
          fromState: "ANALYZING",
          toState: "ANALYZING",
          stage: "ANALYZING",
          actor: role,
          adapter: state.adapter ?? null,
          step: stepId,
          ...lensMeta,
          attempt: Number(rev),
          status,
          model,
          effort,
          durationMs: adapterRes?.durationMs ?? 0,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          ...(singleUsage ? { usage: singleUsage } : {}),
          summary: reason,
        });
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: reason,
            durationMs: adapterRes?.durationMs,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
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
      if (validation.ok) {
        const cleanMarkdown = redact(validation.markdown, secretValues);
        const writtenArtifacts = outputRelPaths.map((relPath) =>
          writeArtifact(questDir, relPath, cleanMarkdown)
        );
        const extraCompleted = (await onSuccess(writtenArtifacts, cleanMarkdown, adapterRes)) ?? {};
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: completedLabel,
            durationMs: adapterRes.durationMs ?? 0,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
            ...(extraCompleted && typeof extraCompleted === "object" ? extraCompleted : {}),
          },
          secretValues
        );
        return {
          ok: true,
          markdown: cleanMarkdown,
          artifacts: writtenArtifacts,
          durationMs: adapterRes.durationMs ?? 0,
          usage: stepUsage ?? singleUsage ?? null,
        };
      }

      if (!state.retryCounts || typeof state.retryCounts !== "object") {
        state.retryCounts = { spec: 0, illusionist: 0, gauntlet: 0, paladin: 0, artificerAttempts: 0 };
      }
      const nextRetryCount = (state.retryCounts.spec ?? 0) + 1;
      state.retryCounts.spec = nextRetryCount;
      state.updatedAt = new Date().toISOString();

      const invalidRaw = redact(String(adapterRes.resultText ?? ""), secretValues);
      writeArtifact(questDir, `logs/invalid-${stepId}-retry${nextRetryCount}.txt`, invalidRaw);
      await persist(state);

      const errorSummary = validation.errors.join("; ");
      const isCapExhausted = nextRetryCount >= specRetryLimit;
      const failSummary = isCapExhausted
        ? `Markdown validation failed in "${stepId}" (${errorSummary}); spec retry limit (${specRetryLimit}) reached.`
        : `Markdown validation failed in "${stepId}" (${errorSummary}); retry ${nextRetryCount}/${specRetryLimit}.`;
      await emitEvent({
        questId: state.questId,
        eventType: "invocation_failed",
        fromState: "ANALYZING",
        toState: "ANALYZING",
        stage: "ANALYZING",
        actor: role,
        adapter: state.adapter ?? null,
        step: stepId,
        ...lensMeta,
        attempt: Number(rev),
        status: "invalid_markdown",
        model,
        effort,
        durationMs: adapterRes.durationMs ?? 0,
        gitShaBefore: expectedHeadSha,
        gitShaAfter: expectedHeadSha,
        ...(singleUsage ? { usage: singleUsage } : {}),
        summary: failSummary,
      });

      if (isCapExhausted) {
        safeNotify(
          onProgress,
          {
            type: "step_failed",
            persona: role,
            stage: "ANALYZING",
            step: stepId,
            label: stepLabel,
            summary: failSummary,
            durationMs: adapterRes.durationMs ?? 0,
            ...(singleUsage ? { usage: singleUsage } : {}),
            ...(stepUsage ? { stepUsage } : {}),
            ...extraMeta,
          },
          secretValues
        );
        return {
          ok: false,
          pauseOrBlock: "BLOCKED_DM",
          reason: failSummary,
        };
      }

      safeNotify(
        onProgress,
        {
          type: "step_retry",
          persona: role,
          stage: "ANALYZING",
          step: stepId,
          label: stepLabel,
          detail: `Markdown retry ${nextRetryCount}/${specRetryLimit}`,
          retryAttempt: nextRetryCount,
          retryMax: specRetryLimit,
          durationMs: adapterRes.durationMs ?? 0,
          ...(singleUsage ? { usage: singleUsage } : {}),
          ...(stepUsage ? { stepUsage } : {}),
          ...extraMeta,
        },
        secretValues
      );

      validationFeedback = [
        "## Previous Output Validation Failure",
        `Your previous output was rejected because: ${errorSummary}`,
        "Return ONLY valid raw Markdown starting with a `# ` top-level heading and containing at least 40 non-whitespace characters.",
      ].join("\n");
    }
  }

  async function runSequentialLenses(draftMarkdown) {
    const lenses = Array.isArray(state.lenses) && state.lenses.length > 0
      ? state.lenses
      : manifest?.defaultLenses ?? ["combined"];
    const lensOutputs = [];

    for (let i = 0; i < lenses.length; i += 1) {
      const lens = lenses[i];
      const lensIndex = i + 1;
      const lensTotal = lenses.length;
      const lensLabel = `lens ${lensIndex}/${lensTotal}: ${lens}`;
      const relPath = `artifacts/goldfish-${lens}.md`;
      const existingRecord = state.substeps[rev].lenses[lens];
      const stepId = rev === "1" ? `goldfish-${lens}` : `goldfish-${lens}-rev${rev}`;

      if (isSubstepCompleted(questDir, existingRecord)) {
        const existingMd = fs.readFileSync(path.join(questDir, relPath), "utf8").replace(/\r\n/g, "\n");
        const counts = countSeverities(existingMd);
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "goldfish",
            stage: "ANALYZING",
            step: stepId,
            label: lensLabel,
            lensIndex,
            lensTotal,
            counts,
            cached: true,
          },
          secretValues
        );
        lensOutputs.push({
          lens,
          stepId,
          markdown: existingMd,
          counts,
          durationMs: undefined,
          usage: null,
        });
        continue;
      }

      const stepRes = await runMarkdownStep({
        stepId,
        role: "goldfish",
        templateRelPath: `prompts/egm/goldfish-${lens}.md`,
        templateVars: {
          LENS: lens,
          CONTEXT_PACK: contextPackText,
          SPEC_DRAFT: draftMarkdown,
        },
        outputRelPaths: [relPath],
        timeoutMs: goldfishTimeoutMs,
        progressMeta: {
          label: "Auditing spec draft",
          detail: lensLabel,
          completedLabel: lensLabel,
          lens,
          lensIndex,
          lensTotal,
        },
        onSuccess: async ([written], markdown, adapterRes) => {
          state.substeps[rev].lenses[lens] = {
            path: written.path,
            sha256: written.sha256,
          };
          state.updatedAt = new Date().toISOString();
          await persist(state);

          const counts = countSeverities(markdown);
          await emitEvent({
            questId: state.questId,
            eventType: "goldfish_completed",
            fromState: "ANALYZING",
            toState: "ANALYZING",
            actor: "goldfish",
            adapter: state.adapter ?? null,
            step: stepId,
            lens,
            attempt: Number(rev),
            status: "ok",
            model: adapterRes.resolvedModel ?? null,
            effort: adapterRes.resolvedEffort ?? null,
            durationMs: adapterRes.durationMs ?? 0,
            gitShaBefore: expectedHeadSha,
            gitShaAfter: expectedHeadSha,
            ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
            summary: `Goldfish ${lens} completed (BLOCKER: ${counts.BLOCKER}, MAJOR: ${counts.MAJOR}, NIT: ${counts.NIT})`,
            artifactRefs: [{ name: `goldfish_${lens}`, path: written.path, sha256: written.sha256 }],
          });
          return { counts };
        },
      });

      if (!stepRes.ok) {
        return { ok: false, ...stepRes };
      }
      lensOutputs.push({
        lens,
        stepId,
        markdown: stepRes.markdown,
        counts: countSeverities(stepRes.markdown),
        durationMs: stepRes.durationMs,
        usage: stepRes.usage ?? null,
      });
    }

    return { ok: true, lensOutputs };
  }

  async function notifyGoldfishComplete(lensOutputs) {
    if (typeof onPersonaComplete !== "function") {
      return;
    }
    const lensResults = lensOutputs.map((entry) => {
      const stepId =
        entry.stepId ?? (rev === "1" ? `goldfish-${entry.lens}` : `goldfish-${entry.lens}-rev${rev}`);
      const lensUsage =
        entry.usage ??
        summarizeUsageForScope(state.tokenUsage, {
          persona: "goldfish",
          revision: Number(rev),
          task: stepId,
        }).usage ??
        null;
      return {
        lens: entry.lens,
        counts: entry.counts ?? countSeverities(entry.markdown),
        usage: lensUsage,
      };
    });
    const totalUsage = lensResults.reduce((acc, r) => addUsage(acc, r.usage), null);
    let totalDurationMs = 0;
    let hasMeasuredDuration = false;
    for (const entry of lensOutputs) {
      if (Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
        totalDurationMs += entry.durationMs;
        hasMeasuredDuration = true;
      }
    }
    await onPersonaComplete({
      role: "goldfish",
      specRevision: Number(rev),
      lensResults,
      usage: totalUsage,
      durationMs: hasMeasuredDuration ? totalDurationMs : undefined,
    });
  }

  async function ensureSummary(lensOutputs) {
    const summaryRelPath = "artifacts/goldfish-summary.md";
    if (isSubstepCompleted(questDir, state.substeps[rev].summary)) {
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "goldfish",
          stage: "ANALYZING",
          step: "goldfish-summary",
          label: "Compiled Goldfish summary",
          cached: true,
        },
        secretValues
      );
      return fs.readFileSync(path.join(questDir, summaryRelPath), "utf8").replace(/\r\n/g, "\n");
    }

    safeNotify(
      onProgress,
      {
        type: "step_started",
        persona: "goldfish",
        stage: "ANALYZING",
        step: "goldfish-summary",
        label: "Compiling Goldfish summary",
        detail: `rev ${rev}`,
      },
      secretValues
    );

    const summaryMd = redact(compileGoldfishSummary(lensOutputs), secretValues);
    const written = writeArtifact(questDir, summaryRelPath, summaryMd);
    state.substeps[rev].summary = {
      path: written.path,
      sha256: written.sha256,
    };
    state.updatedAt = new Date().toISOString();
    await persist(state);

    await emitEvent({
      questId: state.questId,
      eventType: "substep_completed",
      fromState: "ANALYZING",
      toState: "ANALYZING",
      actor: "guild",
      adapter: null,
      attempt: Number(rev),
      status: "ok",
      durationMs: 0,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: expectedHeadSha,
      summary: `Compiled Goldfish summary for spec revision ${rev}`,
      artifactRefs: [{ name: "goldfish_summary", path: written.path, sha256: written.sha256 }],
    });

    safeNotify(
      onProgress,
      {
        type: "step_completed",
        persona: "goldfish",
        stage: "ANALYZING",
        step: "goldfish-summary",
        label: "Compiled Goldfish summary",
        durationMs: 0,
      },
      secretValues
    );

    return summaryMd;
  }

  async function ensureSynthesize(draftMarkdown, summaryMarkdown) {
    const specAbsPath = path.join(questDir, "spec.md");
    const baselineAbsPath = path.join(questDir, "spec.baseline.md");
    const stepId = rev === "1" ? "sage-synthesize" : `sage-synthesize-rev${rev}`;

    if (
      isSubstepCompleted(questDir, state.substeps[rev].synthesize) &&
      fs.existsSync(specAbsPath) &&
      fs.existsSync(baselineAbsPath)
    ) {
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "sage",
          stage: "ANALYZING",
          step: stepId,
          label: "Synthesized spec.md",
          cached: true,
        },
        secretValues
      );
      const existingSpec = fs.readFileSync(specAbsPath, "utf8").replace(/\r\n/g, "\n");
      return { ok: true, specMarkdown: existingSpec, durationMs: undefined };
    }

    const stepRes = await runMarkdownStep({
      stepId,
      role: "sage",
      templateRelPath: "prompts/egm/sage-synthesize.md",
      templateVars: {
        CONTEXT_PACK: contextPackText,
        SPEC_DRAFT: draftMarkdown,
        GOLDFISH_SUMMARY: summaryMarkdown,
      },
      outputRelPaths: ["spec.md", "spec.baseline.md"],
      timeoutMs: sageTimeoutMs,
      progressMeta: {
        label: "Synthesizing spec.md",
        detail: `rev ${rev}`,
        completedLabel: "Synthesized spec.md",
      },
      onSuccess: async ([specWritten], _markdown, adapterRes) => {
        state.substeps[rev].synthesize = {
          path: specWritten.path,
          sha256: specWritten.sha256,
        };
        state.updatedAt = new Date().toISOString();
        await persist(state);

        await emitEvent({
          questId: state.questId,
          eventType: mode === "initial" ? "spec_ready" : "spec_revised",
          fromState: "ANALYZING",
          toState: nextState,
          actor: "sage",
          adapter: state.adapter ?? null,
          step: stepId,
          attempt: Number(rev),
          status: "ok",
          model: adapterRes.resolvedModel ?? null,
          effort: adapterRes.resolvedEffort ?? null,
          durationMs: adapterRes.durationMs ?? 0,
          gitShaBefore: expectedHeadSha,
          gitShaAfter: expectedHeadSha,
          ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
          summary: mode === "initial"
            ? `Synthesized initial spec (revision ${rev})`
            : `Re-audited and synthesized spec (revision ${rev})`,
          artifactRefs: [{ name: "spec", path: specWritten.path, sha256: specWritten.sha256 }],
        });
      },
    });

    if (!stepRes.ok) {
      return { ok: false, ...stepRes };
    }
    return { ok: true, specMarkdown: stepRes.markdown, durationMs: stepRes.durationMs };
  }

  let finalSpecMarkdown;
  let sageDurationMs;

  if (mode === "initial") {
    const draftRelPath = "artifacts/spec.draft.md";
    const draftStepId = rev === "1" ? "sage-draft" : `sage-draft-rev${rev}`;
    let draftMarkdown;
    if (isSubstepCompleted(questDir, state.substeps[rev].draft)) {
      safeNotify(
        onProgress,
        {
          type: "step_completed",
          persona: "sage",
          stage: "ANALYZING",
          step: draftStepId,
          label: "Drafted spec.draft.md",
          cached: true,
        },
        secretValues
      );
      draftMarkdown = fs.readFileSync(path.join(questDir, draftRelPath), "utf8").replace(/\r\n/g, "\n");
    } else {
      const draftRes = await runMarkdownStep({
        stepId: draftStepId,
        role: "sage",
        templateRelPath: "prompts/egm/sage-draft.md",
        templateVars: {
          REPO_SLUG: state.repoSlug,
          ISSUE_NUMBER: String(state.issueSnapshot?.number ?? ""),
          ISSUE_TITLE: String(state.issueSnapshot?.title ?? ""),
          CONTEXT_PACK: contextPackText,
        },
        outputRelPaths: [draftRelPath],
        timeoutMs: sageTimeoutMs,
        progressMeta: {
          label: "Drafting spec.draft.md",
          detail: `rev ${rev}`,
          completedLabel: "Drafted spec.draft.md",
        },
        onSuccess: async ([written], _markdown, adapterRes) => {
          state.substeps[rev].draft = {
            path: written.path,
            sha256: written.sha256,
          };
          state.updatedAt = new Date().toISOString();
          await persist(state);

          await emitEvent({
            questId: state.questId,
            eventType: "substep_completed",
            fromState: "ANALYZING",
            toState: "ANALYZING",
            actor: "sage",
            adapter: state.adapter ?? null,
            step: draftStepId,
            attempt: Number(rev),
            status: "ok",
            model: adapterRes.resolvedModel ?? null,
            effort: adapterRes.resolvedEffort ?? null,
            durationMs: adapterRes.durationMs ?? 0,
            gitShaBefore: expectedHeadSha,
            gitShaAfter: expectedHeadSha,
            ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
            summary: `Completed sage-draft for spec revision ${rev}`,
            artifactRefs: [{ name: "spec_draft", path: written.path, sha256: written.sha256 }],
          });
        },
      });
      if (!draftRes.ok) {
        return {
          ok: false,
          pauseOrBlock: draftRes.pauseOrBlock,
          reason: draftRes.reason,
          ...(draftRes.archivedDir ? { archivedDir: draftRes.archivedDir } : {}),
          state,
        };
      }
      draftMarkdown = draftRes.markdown;
    }

    const lensesRes = await runSequentialLenses(draftMarkdown);
    if (!lensesRes.ok) {
      return {
        ok: false,
        pauseOrBlock: lensesRes.pauseOrBlock,
        reason: lensesRes.reason,
        ...(lensesRes.archivedDir ? { archivedDir: lensesRes.archivedDir } : {}),
        state,
      };
    }

    const summaryMarkdown = await ensureSummary(lensesRes.lensOutputs);
    await notifyGoldfishComplete(lensesRes.lensOutputs);
    const synthRes = await ensureSynthesize(draftMarkdown, summaryMarkdown);
    if (!synthRes.ok) {
      return {
        ok: false,
        pauseOrBlock: synthRes.pauseOrBlock,
        reason: synthRes.reason,
        ...(synthRes.archivedDir ? { archivedDir: synthRes.archivedDir } : {}),
        state,
      };
    }
    finalSpecMarkdown = synthRes.specMarkdown;
    sageDurationMs = synthRes.durationMs;
  } else {
    // mode === "revise" or mode === "re_audit"
    const baselinePath = path.join(questDir, "spec.baseline.md");
    const specPath = path.join(questDir, "spec.md");
    const diffPath = path.join(questDir, "artifacts", "spec-diff.patch");

    const specBaselineText = fs.existsSync(baselinePath)
      ? fs.readFileSync(baselinePath, "utf8").replace(/\r\n/g, "\n")
      : fs.existsSync(specPath)
        ? fs.readFileSync(specPath, "utf8").replace(/\r\n/g, "\n")
        : "";
    const specDiffText = fs.existsSync(diffPath)
      ? fs.readFileSync(diffPath, "utf8").replace(/\r\n/g, "\n")
      : "";

    if (mode === "revise") {
      const reviseStepId = `sage-revise-rev${rev}`;
      if (
        isSubstepCompleted(questDir, state.substeps[rev].revise) &&
        fs.existsSync(specPath) &&
        fs.existsSync(baselinePath)
      ) {
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "sage",
            stage: "ANALYZING",
            step: reviseStepId,
            label: "Revised spec.md",
            cached: true,
          },
          secretValues
        );
        finalSpecMarkdown = fs.readFileSync(specPath, "utf8").replace(/\r\n/g, "\n");
        sageDurationMs = undefined;
      } else {
        const reviseRes = await runMarkdownStep({
          stepId: reviseStepId,
          role: "sage",
          templateRelPath: "prompts/egm/sage-revise.md",
          templateVars: {
            CONTEXT_PACK: contextPackText,
            SPEC_BASELINE: specBaselineText,
            SPEC_DIFF: specDiffText,
          },
          outputRelPaths: ["spec.md", "spec.baseline.md"],
          timeoutMs: sageTimeoutMs,
          progressMeta: {
            label: "Revising spec.md",
            detail: `rev ${rev}`,
            completedLabel: "Revised spec.md",
          },
          onSuccess: async ([specWritten], _markdown, adapterRes) => {
            state.substeps[rev].revise = {
              path: specWritten.path,
              sha256: specWritten.sha256,
            };
            state.updatedAt = new Date().toISOString();
            await persist(state);

            await emitEvent({
              questId: state.questId,
              eventType: "spec_revised",
              fromState: "ANALYZING",
              toState: nextState,
              actor: "sage",
              adapter: state.adapter ?? null,
              step: reviseStepId,
              attempt: Number(rev),
              status: "ok",
              model: adapterRes.resolvedModel ?? null,
              effort: adapterRes.resolvedEffort ?? null,
              durationMs: adapterRes.durationMs ?? 0,
              gitShaBefore: expectedHeadSha,
              gitShaAfter: expectedHeadSha,
              ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
              summary: `Applied DM revision to spec (revision ${rev})`,
              artifactRefs: [{ name: "spec", path: specWritten.path, sha256: specWritten.sha256 }],
            });
          },
        });
        if (!reviseRes.ok) {
          return {
            ok: false,
            pauseOrBlock: reviseRes.pauseOrBlock,
            reason: reviseRes.reason,
            ...(reviseRes.archivedDir ? { archivedDir: reviseRes.archivedDir } : {}),
            state,
          };
        }
        finalSpecMarkdown = reviseRes.markdown;
        sageDurationMs = reviseRes.durationMs;
      }
    } else {
      // mode === "re_audit"
      const draftRelPath = "artifacts/spec.draft.md";
      const reviseStepId = `sage-revise-rev${rev}`;
      let updatedDraftMarkdown;
      if (isSubstepCompleted(questDir, state.substeps[rev].revise)) {
        safeNotify(
          onProgress,
          {
            type: "step_completed",
            persona: "sage",
            stage: "ANALYZING",
            step: reviseStepId,
            label: "Revised spec.draft.md",
            cached: true,
          },
          secretValues
        );
        updatedDraftMarkdown = fs.readFileSync(path.join(questDir, draftRelPath), "utf8").replace(/\r\n/g, "\n");
      } else {
        const reviseDraftRes = await runMarkdownStep({
          stepId: reviseStepId,
          role: "sage",
          templateRelPath: "prompts/egm/sage-revise.md",
          templateVars: {
            CONTEXT_PACK: contextPackText,
            SPEC_BASELINE: specBaselineText,
            SPEC_DIFF: specDiffText,
          },
          outputRelPaths: [draftRelPath],
          timeoutMs: sageTimeoutMs,
          progressMeta: {
            label: "Revising spec draft for re-audit",
            detail: `rev ${rev}`,
            completedLabel: "Revised spec.draft.md",
          },
          onSuccess: async ([draftWritten], _markdown, adapterRes) => {
            const record = { path: draftWritten.path, sha256: draftWritten.sha256 };
            state.substeps[rev].revise = record;
            state.substeps[rev].draft = record;
            state.updatedAt = new Date().toISOString();
            await persist(state);

            await emitEvent({
              questId: state.questId,
              eventType: "substep_completed",
              fromState: "ANALYZING",
              toState: "ANALYZING",
              actor: "sage",
              adapter: state.adapter ?? null,
              step: reviseStepId,
              attempt: Number(rev),
              status: "ok",
              model: adapterRes.resolvedModel ?? null,
              effort: adapterRes.resolvedEffort ?? null,
              durationMs: adapterRes.durationMs ?? 0,
              gitShaBefore: expectedHeadSha,
              gitShaAfter: expectedHeadSha,
              ...(adapterRes.usage ? { usage: adapterRes.usage } : {}),
              summary: `Updated spec draft via sage-revise for re-audit (revision ${rev})`,
              artifactRefs: [{ name: "spec_draft", path: draftWritten.path, sha256: draftWritten.sha256 }],
            });
          },
        });
        if (!reviseDraftRes.ok) {
          return {
            ok: false,
            pauseOrBlock: reviseDraftRes.pauseOrBlock,
            reason: reviseDraftRes.reason,
            ...(reviseDraftRes.archivedDir ? { archivedDir: reviseDraftRes.archivedDir } : {}),
            state,
          };
        }
        updatedDraftMarkdown = reviseDraftRes.markdown;
      }

      const lensesRes = await runSequentialLenses(updatedDraftMarkdown);
      if (!lensesRes.ok) {
        return {
          ok: false,
          pauseOrBlock: lensesRes.pauseOrBlock,
          reason: lensesRes.reason,
          ...(lensesRes.archivedDir ? { archivedDir: lensesRes.archivedDir } : {}),
          state,
        };
      }

      const summaryMarkdown = await ensureSummary(lensesRes.lensOutputs);
      await notifyGoldfishComplete(lensesRes.lensOutputs);
      const synthRes = await ensureSynthesize(updatedDraftMarkdown, summaryMarkdown);
      if (!synthRes.ok) {
        return {
          ok: false,
          pauseOrBlock: synthRes.pauseOrBlock,
          reason: synthRes.reason,
          ...(synthRes.archivedDir ? { archivedDir: synthRes.archivedDir } : {}),
          state,
        };
      }
      finalSpecMarkdown = synthRes.specMarkdown;
      sageDurationMs = synthRes.durationMs;
    }
  }

  const sageScope = summarizeUsageForScope(state.tokenUsage, {
    persona: "sage",
    revision: Number(rev),
  });

  return {
    ok: true,
    state,
    specPath: path.join(questDir, "spec.md"),
    baselinePath: path.join(questDir, "spec.baseline.md"),
    unresolvedCheckpoints: findUnresolvedCheckpoints(finalSpecMarkdown),
    specMarkdown: finalSpecMarkdown,
    durationMs: sageDurationMs,
    usage: sageScope.usage,
    taskBreakdown: sageScope.byTask,
  };
}
