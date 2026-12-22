import { runQuestGc } from "../core/gc.mjs";

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function parseNonNegInt(raw, flagName, defaultVal, stderr) {
  if (raw === undefined) {
    return { ok: true, value: defaultVal };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    stderr.write(`Invalid ${flagName} "${raw}": expected a non-negative integer.\n`);
    return { ok: false };
  }
  const n = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(n) || n < 0) {
    stderr.write(`Invalid ${flagName} "${raw}": expected a non-negative integer.\n`);
    return { ok: false };
  }
  return { ok: true, value: n };
}

function parseNonNegNumber(raw, flagName, defaultVal, stderr) {
  if (raw === undefined) {
    return { ok: true, value: defaultVal };
  }
  const str = String(raw).trim();
  if (str.length === 0) {
    stderr.write(`Invalid ${flagName} "${raw}": expected a non-negative number.\n`);
    return { ok: false };
  }
  const n = Number(str);
  if (!Number.isFinite(n) || n < 0) {
    stderr.write(`Invalid ${flagName} "${raw}": expected a finite non-negative number.\n`);
    return { ok: false };
  }
  return { ok: true, value: n };
}

/**
 * Executes `guild gc` with safe retention defaults, dry-run preview, and optional JSON output.
 */
export async function runGcCommand({
  guildRoot,
  values = {},
  stdout = process.stdout,
  stderr = process.stderr,
  now = new Date(),
  lockOptions = {},
  gitOps = null,
  dockerOps = null,
} = {}) {
  const keepLastRes = parseNonNegInt(values["keep-last"], "--keep-last", 10, stderr);
  if (!keepLastRes.ok) {
    return { exitCode: 1 };
  }
  const maxAgeRes = parseNonNegNumber(values["max-age"], "--max-age", 30, stderr);
  if (!maxAgeRes.ok) {
    return { exitCode: 1 };
  }
  const logsMaxAgeRes = parseNonNegNumber(values["logs-max-age"], "--logs-max-age", 14, stderr);
  if (!logsMaxAgeRes.ok) {
    return { exitCode: 1 };
  }
  const archiveMaxAgeRes = parseNonNegNumber(
    values["archive-max-age"],
    "--archive-max-age",
    7,
    stderr
  );
  if (!archiveMaxAgeRes.ok) {
    return { exitCode: 1 };
  }

  let repoSlug = null;
  if (values.repo !== undefined) {
    const trimmed = String(values.repo).trim();
    if (trimmed.length === 0) {
      stderr.write('Invalid --repo "": expected a non-empty repository slug.\n');
      return { exitCode: 1 };
    }
    repoSlug = trimmed;
  }

  const result = await runQuestGc({
    guildRoot,
    repoSlug,
    dryRun: Boolean(values["dry-run"]),
    keepLast: keepLastRes.value,
    maxAgeDays: maxAgeRes.value,
    logsMaxAgeDays: logsMaxAgeRes.value,
    archiveMaxAgeDays: archiveMaxAgeRes.value,
    pruneWorktrees: !values["no-worktrees"],
    now,
    lockOptions,
    gitOps,
    dockerOps,
  });

  if (values.json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const modeLabel = result.dryRun ? "DRY RUN" : "LIVE";
    stdout.write(`Guild GC (${modeLabel})\n`);
    stdout.write("====================\n");
    if (repoSlug) {
      stdout.write(`Repo filter: ${repoSlug}\n`);
    }
    stdout.write(`Pruned quests: ${result.prunedQuests.length}\n`);
    stdout.write(`Pruned rollback archives: ${result.prunedArchives.length}\n`);
    stdout.write(`Pruned log files: ${result.prunedLogs.length}\n`);
    stdout.write(`Pruned worktrees: ${result.prunedWorktrees.length}\n`);
    stdout.write(`Pruned Compose runtime dirs: ${result.prunedComposeDirs.length}\n`);
    stdout.write(`Skipped items: ${result.skipped.length}\n`);
    stdout.write(
      `${result.dryRun ? "Reclaimable space" : "Reclaimed space"}: ${formatBytes(result.reclaimedBytes)} (${result.reclaimedBytes} bytes)\n`
    );
    if (result.warnings.length > 0) {
      stdout.write(`Warnings (${result.warnings.length}):\n`);
      for (const w of result.warnings) {
        stdout.write(`  - ${w}\n`);
      }
    }
    if (result.errors.length > 0) {
      stdout.write(`Errors (${result.errors.length}):\n`);
      for (const e of result.errors) {
        stdout.write(`  - ${e.path}: ${e.error}\n`);
      }
    }
  }

  return {
    exitCode: result.errors.length > 0 ? 1 : 0,
    result,
  };
}
