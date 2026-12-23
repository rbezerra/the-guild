import fs from "node:fs";
import path from "node:path";
import {
  archiveAndRollback,
  assertUnchangedRepo,
  getDiff,
  getHeadSha,
  snapshotIgnoredFiles,
} from "../core/git.mjs";
import { safeNotify } from "../core/progress.mjs";
import { redact } from "../core/redactor.mjs";
import { appendEvent, writeArtifact } from "../core/store.mjs";
import { summarizeUsageForScope } from "../core/usage.mjs";
import { DEFAULT_TIMEOUTS_SEC, validateReviewReport } from "../core/validators.mjs";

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

function redactStringsDeep(value, secretValues) {
  if (typeof value === "string") {
    return redact(value, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactStringsDeep(item, secretValues));
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactStringsDeep(v, secretValues);
    }
    return out;
  }
  return value;
}

/**
 * Execute opt-in read-only Paladin pre-PR review over `baseSha..lastCheckpointSha`
 * and validate the structured JSON verdict against `schemas/review-report.schema.json`.
 *
 * @param {object} params
 * @returns {Promise<
 *   | { ok: true, report: object, reportPath: string, durationMs: number, usage: object | null }
 *   | { ok: false, pauseOrBlock: "PAUSED_QUOTA" | "BLOCKED_DM", reason: string, invalidSchema?: boolean, archivedDir?: string }
 * >}
 */
export async function runPaladinReview({
  guildRoot,
  questDir,
  state,
  manifest,
  repoPath,
  gitGlobalArgs = [],
  attempt,
  gauntletReport,
  invokeAdapter,
  secretValues = [],
  recordEvent,
  onProgress = null,
}) {
  if (typeof invokeAdapter !== "function") {
    throw new TypeError("runPaladinReview requires an invokeAdapter callback.");
  }

  const emitEvent = typeof recordEvent === "function"
    ? async (event) => recordEvent(event)
    : async (event) => appendEvent(questDir, event, secretValues);

  const gitOpts = { guildRoot, gitGlobalArgs, secretValues };
  const expectedHeadSha = state.lastCheckpointSha || (await getHeadSha(repoPath, gitOpts));
  const preIgnoredSet = await snapshotIgnoredFiles(repoPath, gitOpts);
  const stepId = `paladin-${attempt}`;

  safeNotify(
    onProgress,
    {
      type: "step_started",
      persona: "paladin",
      stage: "PALADIN",
      step: stepId,
      label: `Reviewing diff (attempt #${attempt})`,
      detail: `attempt #${attempt}`,
      attempt,
    },
    secretValues
  );

  const rawDiff = await getDiff(repoPath, state.baseSha, expectedHeadSha, gitOpts);
  const redactedDiff = redact(rawDiff.replace(/\r\n/g, "\n"), secretValues);
  writeArtifact(questDir, `artifacts/review-diff-${attempt}.patch`, redactedDiff);

  const specText = fs.readFileSync(path.join(questDir, "spec.md"), "utf8").replace(/\r\n/g, "\n");
  const designPath = path.join(questDir, "design.md");
  const designText = fs.existsSync(designPath)
    ? fs.readFileSync(designPath, "utf8").replace(/\r\n/g, "\n")
    : "None (Illusionist stage was not enabled for this quest).";
  const gauntletReportJson = redact(JSON.stringify(gauntletReport ?? {}, null, 2), secretValues);

  const assembledPrompt = renderPromptTemplate(
    path.join(guildRoot, "prompts", "roles", "paladin.md"),
    {
      SPEC_MD: specText,
      DESIGN_MD: designText,
      GAUNTLET_REPORT: gauntletReportJson,
      BRANCH_DIFF: redactedDiff,
    }
  );
  const promptArtifact = writeArtifact(
    questDir,
    `logs/prompt-paladin-${attempt}.md`,
    redact(assembledPrompt, secretValues)
  );

  const schemaPath = path.join(guildRoot, "schemas", "review-report.schema.json");
  const timeoutMs = (manifest?.timeoutsSec?.paladin ?? DEFAULT_TIMEOUTS_SEC.paladin) * 1000;

  let adapterRes;
  try {
    adapterRes = await invokeAdapter({
      role: "paladin",
      promptFile: promptArtifact.absPath,
      cwd: repoPath,
      permissionMode: "read_only",
      outputSchemaPath: schemaPath,
      timeoutMs,
      stage: "PALADIN",
      attempt,
      step: stepId,
    });
  } catch (err) {
    const reason = `Paladin adapter threw an error: ${err?.message || String(err)}`;
    await emitEvent({
      questId: state.questId,
      eventType: "invocation_failed",
      fromState: "PALADIN",
      toState: "PALADIN",
      stage: "PALADIN",
      actor: "paladin",
      adapter: state.adapter ?? null,
      step: stepId,
      attempt,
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
        persona: "paladin",
        stage: "PALADIN",
        step: stepId,
        label: `Review attempt #${attempt}`,
        summary: reason,
        attempt,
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

  try {
    await assertUnchangedRepo(repoPath, expectedHeadSha, gitOpts);
  } catch (mutationErr) {
    const archiveDir = path.join(questDir, "artifacts", `aborted-PALADIN-${attempt}`);
    try {
      await archiveAndRollback(repoPath, expectedHeadSha, archiveDir, preIgnoredSet, gitOpts);
    } catch {
      // Best-effort rollback if read-only check failed
    }
    await emitEvent({
      questId: state.questId,
      eventType: "invocation_failed",
      fromState: "PALADIN",
      toState: "PALADIN",
      stage: "PALADIN",
      actor: "paladin",
      adapter: state.adapter ?? null,
      step: stepId,
      attempt,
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
        persona: "paladin",
        stage: "PALADIN",
        step: stepId,
        label: `Review attempt #${attempt}`,
        summary: mutationErr.message,
        durationMs: adapterRes?.durationMs ?? 0,
        ...(singleUsage ? { usage: singleUsage } : {}),
        attempt,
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
    const reason = `Paladin review attempt ${attempt} failed with adapter status "${status}"${adapterRes?.error ? `: ${adapterRes.error}` : ""}`;
    await emitEvent({
      questId: state.questId,
      eventType: "invocation_failed",
      fromState: "PALADIN",
      toState: "PALADIN",
      stage: "PALADIN",
      actor: "paladin",
      adapter: state.adapter ?? null,
      step: stepId,
      attempt,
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
        persona: "paladin",
        stage: "PALADIN",
        step: stepId,
        label: `Review attempt #${attempt}`,
        summary: reason,
        durationMs: adapterRes?.durationMs,
        ...(singleUsage ? { usage: singleUsage } : {}),
        attempt,
      },
      secretValues
    );
    return {
      ok: false,
      pauseOrBlock: mapAdapterFailureToPauseOrBlock(status),
      reason,
    };
  }

  const validation = validateReviewReport(adapterRes.structuredOutput);
  if (!validation.ok) {
    const errorDetail = validation.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join("; ");
    const reason = `Paladin output violated review-report schema: ${errorDetail}`;
    await emitEvent({
      questId: state.questId,
      eventType: "invocation_failed",
      fromState: "PALADIN",
      toState: "PALADIN",
      stage: "PALADIN",
      actor: "paladin",
      adapter: state.adapter ?? null,
      step: stepId,
      attempt,
      status: "invalid_schema",
      model,
      effort,
      durationMs: adapterRes.durationMs ?? 0,
      gitShaBefore: expectedHeadSha,
      gitShaAfter: expectedHeadSha,
      ...(singleUsage ? { usage: singleUsage } : {}),
      summary: reason,
    });
    safeNotify(
      onProgress,
      {
        type: "step_failed",
        persona: "paladin",
        stage: "PALADIN",
        step: stepId,
        label: `Review attempt #${attempt}`,
        summary: reason,
        durationMs: adapterRes.durationMs ?? 0,
        ...(singleUsage ? { usage: singleUsage } : {}),
        attempt,
      },
      secretValues
    );
    return {
      ok: false,
      pauseOrBlock: "BLOCKED_DM",
      invalidSchema: true,
      reason,
    };
  }

  const sanitizedReport = redactStringsDeep(validation.value, secretValues);
  const reportRelPath = `artifacts/review-report-${attempt}.json`;
  const reportArtifact = writeArtifact(
    questDir,
    reportRelPath,
    JSON.stringify(sanitizedReport, null, 2) + "\n"
  );

  await emitEvent({
    questId: state.questId,
    eventType: "paladin_reviewed",
    fromState: "PALADIN",
    toState: sanitizedReport.verdict === "APPROVE" ? "PR_PUBLISHING" : "PALADIN",
    actor: "paladin",
    adapter: state.adapter ?? null,
    step: stepId,
    attempt,
    status: sanitizedReport.verdict.toLowerCase(),
    model,
    effort,
    durationMs: adapterRes.durationMs ?? 0,
    gitShaBefore: expectedHeadSha,
    gitShaAfter: expectedHeadSha,
    ...(singleUsage ? { usage: singleUsage } : {}),
    summary: `Paladin verdict ${sanitizedReport.verdict}: ${sanitizedReport.summary}`,
    artifactRefs: [
      {
        name: `review_report_${attempt}`,
        path: reportArtifact.path,
        sha256: reportArtifact.sha256,
      },
    ],
  });

  const counts = { BLOCKER: 0, MAJOR: 0, NIT: 0 };
  for (const finding of sanitizedReport.findings ?? []) {
    const sev = String(finding?.severity || "").toUpperCase();
    if (Object.hasOwn(counts, sev)) {
      counts[sev] += 1;
    }
  }

  safeNotify(
    onProgress,
    {
      type: "step_completed",
      persona: "paladin",
      stage: "PALADIN",
      step: stepId,
      label: `Reviewed attempt #${attempt}`,
      verdict: sanitizedReport.verdict,
      counts,
      durationMs: adapterRes.durationMs ?? 0,
      ...(singleUsage ? { usage: singleUsage } : {}),
      attempt,
    },
    secretValues
  );

  return {
    ok: true,
    report: sanitizedReport,
    reportPath: reportArtifact.absPath,
    durationMs: adapterRes.durationMs ?? 0,
    usage:
      summarizeUsageForScope(state.tokenUsage, { persona: "paladin", attempt }).usage ??
      adapterRes.usage ??
      null,
  };
}
