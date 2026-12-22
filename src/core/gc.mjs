import fs from "node:fs";
import path from "node:path";
import { canonicalizePath } from "../config/manifest.mjs";
import {
  pruneWorktrees as defaultPruneWorktrees,
  removeWorktree as defaultRemoveWorktree,
  resolveWorktreeGitDirs as defaultResolveWorktreeGitDirs,
} from "./git.mjs";
import { teardownDockerComposeProject as defaultTeardownDockerComposeProject } from "./process.mjs";
import {
  computeStringSha256,
  isProcessLockFileAlive,
  listWorktreeLeases,
  withRepoGitLock,
} from "./store.mjs";
import { validateLocalConfig } from "./validators.mjs";

const TERMINAL_STATES = new Set(["COMPLETED", "ABORTED", "FAILED"]);
const MS_PER_DAY = 86_400_000;
const QUEST_WT_NAME_RE = /^(.+)-i(\d+)-([0-9a-f]{8})$/i;
const EPHEMERAL_WT_PREFIX_RE = /^([0-9a-f]{8})-/i;

function normalizeRealPathForContainment(p) {
  const posix = path.resolve(p).replace(/\\/g, "/");
  const trimmed = posix.length > 3 ? posix.replace(/\/+$/, "") : posix;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function getSafeRealPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isSymlinkEntry(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Verifies `targetPath` is not a symlink and its resolved realpath resides strictly inside `rootDir`.
 */
function isStrictlyContainedNonSymlink(rootDir, targetPath) {
  if (!rootDir || !targetPath) {
    return false;
  }
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      return false;
    }
  } catch {
    return false;
  }

  const realRoot = getSafeRealPath(rootDir);
  const realTarget = getSafeRealPath(targetPath);
  if (!realRoot || !realTarget) {
    return false;
  }
  const canonRoot = normalizeRealPathForContainment(realRoot);
  const canonTarget = normalizeRealPathForContainment(realTarget);
  return canonTarget !== canonRoot && canonTarget.startsWith(`${canonRoot}/`);
}

/**
 * Recursively computes disk bytes for a file or directory using `lstatSync` without following symlinks.
 */
function computeEntryBytes(entryPath) {
  let lst;
  try {
    lst = fs.lstatSync(entryPath);
  } catch {
    return 0;
  }
  if (lst.isSymbolicLink()) {
    return 0;
  }
  if (lst.isFile()) {
    return lst.size;
  }
  if (!lst.isDirectory()) {
    return 0;
  }
  let total = 0;
  let children;
  try {
    children = fs.readdirSync(entryPath);
  } catch {
    return 0;
  }
  for (const name of children) {
    total += computeEntryBytes(path.join(entryPath, name));
  }
  return total;
}

function loadLocalConfigOptional(guildRoot, warnings) {
  const localPath = path.join(guildRoot, "guild.local.json");
  if (!fs.existsSync(localPath)) {
    return { repos: {}, worktree: undefined };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(localPath, "utf8"));
    const res = validateLocalConfig(raw, { fromFile: true });
    if (!res.ok) {
      warnings.push(
        `Invalid guild.local.json ignored during gc: ${res.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`
      );
      return { repos: {}, worktree: undefined };
    }
    return res.value;
  } catch (err) {
    warnings.push(`Failed to read guild.local.json during gc: ${err?.message || String(err)}`);
    return { repos: {}, worktree: undefined };
  }
}

function removeEntryContained(rootDir, targetPath, errors) {
  if (!isStrictlyContainedNonSymlink(rootDir, targetPath)) {
    errors.push({
      path: targetPath,
      error: `Refusing to delete path outside "${rootDir}" or symlink escape: "${targetPath}"`,
    });
    return false;
  }
  try {
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch (err) {
    errors.push({
      path: targetPath,
      error: err?.message || String(err),
    });
    return false;
  }
}

/**
 * Safely prunes eligible terminal quest directories, old logs/rollback archives inside retained
 * terminal quests, orphaned `.runtime/` worktrees & Compose override directories, and empty
 * `issue-<N>/` parent directories while protecting all active, live-locked, leased, and corrupt quests.
 */
export async function runQuestGc({
  guildRoot,
  repoSlug = null,
  dryRun = false,
  keepLast = 10,
  maxAgeDays = 30,
  logsMaxAgeDays = 14,
  archiveMaxAgeDays = 7,
  pruneWorktrees = true,
  now = new Date(),
  lockOptions = {},
  gitOps = null,
  dockerOps = null,
} = {}) {
  if (!guildRoot || typeof guildRoot !== "string") {
    throw new Error("runQuestGc requires a non-empty guildRoot.");
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid now timestamp passed to runQuestGc: ${String(now)}`);
  }

  const git = {
    removeWorktree: defaultRemoveWorktree,
    pruneWorktrees: defaultPruneWorktrees,
    resolveWorktreeGitDirs: defaultResolveWorktreeGitDirs,
    ...(gitOps ?? {}),
  };
  const docker = {
    teardownDockerComposeProject: defaultTeardownDockerComposeProject,
    ...(dockerOps ?? {}),
  };

  const prunedQuests = [];
  const prunedArchives = [];
  const prunedLogs = [];
  const prunedWorktrees = [];
  const prunedComposeDirs = [];
  const skipped = [];
  const warnings = [];
  const errors = [];
  let reclaimedBytes = 0;

  const localConfig = loadLocalConfigOptional(guildRoot, warnings);
  const questsRoot = path.join(guildRoot, "quests");

  // 1. Global protection inventory across ALL repos (ignores repoSlug filter)
  const protectedQuestIds = new Set();
  const protectedReasonByQuestKey = new Map(); // `${repoSlug}::${questId}` -> reason
  const protectedHashes = new Set();
  const protectedWorktreePaths = new Set();

  const allQuests = []; // valid parsed quest records across all repos
  const hashToQuestMeta = new Map(); // hash8 -> meta (first discovered / latest)
  const worktreePathToQuestMeta = new Map(); // canonWtPath -> meta
  const repoIssueDirs = new Map(); // repoSlug -> Set<issueDirPath>

  const markProtected = (rSlug, qId, reason, wtPath = null) => {
    if (qId) {
      protectedQuestIds.add(qId);
      protectedHashes.add(computeStringSha256(qId).slice(0, 8));
      const key = `${rSlug}::${qId}`;
      if (!protectedReasonByQuestKey.has(key)) {
        protectedReasonByQuestKey.set(key, reason);
      }
    }
    if (wtPath && typeof wtPath === "string") {
      protectedWorktreePaths.add(canonicalizePath(wtPath));
    }
  };

  if (fs.existsSync(questsRoot) && !isSymlinkEntry(questsRoot)) {
    let repoEntries = [];
    try {
      repoEntries = fs.readdirSync(questsRoot, { withFileTypes: true });
    } catch (err) {
      warnings.push(`Unable to scan quests root "${questsRoot}": ${err?.message || String(err)}`);
    }

    for (const repoEntry of repoEntries) {
      const rSlug = repoEntry.name;
      const repoDir = path.join(questsRoot, rSlug);
      if (repoEntry.isSymbolicLink() || !repoEntry.isDirectory()) {
        if (repoEntry.isSymbolicLink()) {
          warnings.push(`Skipping symlinked repository store directory: ${repoDir}`);
        }
        continue;
      }
      if (!isStrictlyContainedNonSymlink(questsRoot, repoDir)) {
        warnings.push(`Skipping non-contained repository store directory: ${repoDir}`);
        continue;
      }

      // Repo-wide .proc.lock
      const repoLockPath = path.join(repoDir, ".proc.lock");
      if (await isProcessLockFileAlive(repoLockPath, lockOptions)) {
        try {
          const parsedLock = JSON.parse(fs.readFileSync(repoLockPath, "utf8"));
          if (parsedLock?.questId) {
            markProtected(rSlug, String(parsedLock.questId), "live_lock");
          }
        } catch {
          // Ignore parse race
        }
      }

      // Repo-wide active-checkout.json
      const checkoutPath = path.join(repoDir, "active-checkout.json");
      if (fs.existsSync(checkoutPath) && !isSymlinkEntry(checkoutPath)) {
        try {
          const parsedCheckout = JSON.parse(fs.readFileSync(checkoutPath, "utf8"));
          if (parsedCheckout?.questId) {
            markProtected(rSlug, String(parsedCheckout.questId), "active_lease");
          }
        } catch {
          warnings.push(`Unparseable active-checkout.json at ${checkoutPath}`);
        }
      }

      // Per-slot worktree leases
      const slotLeases = listWorktreeLeases(guildRoot, rSlug);
      for (const lease of slotLeases) {
        markProtected(rSlug, lease.questId, "active_lease", lease.worktreePath ?? null);
      }

      // Walk issue-<N>/<questId>
      let issueEntries = [];
      try {
        issueEntries = fs.readdirSync(repoDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const issueEntry of issueEntries) {
        if (!issueEntry.name.startsWith("issue-")) continue;
        const issueDir = path.join(repoDir, issueEntry.name);
        if (issueEntry.isSymbolicLink() || !issueEntry.isDirectory()) {
          if (issueEntry.isSymbolicLink()) {
            warnings.push(`Skipping symlinked issue directory: ${issueDir}`);
          }
          continue;
        }
        if (!isStrictlyContainedNonSymlink(questsRoot, issueDir)) {
          warnings.push(`Skipping non-contained issue directory: ${issueDir}`);
          continue;
        }

        if (!repoIssueDirs.has(rSlug)) {
          repoIssueDirs.set(rSlug, new Set());
        }
        repoIssueDirs.get(rSlug).add(issueDir);

        let questEntries = [];
        try {
          questEntries = fs.readdirSync(issueDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const questEntry of questEntries) {
          const questDir = path.join(issueDir, questEntry.name);
          if (questEntry.isSymbolicLink() || !questEntry.isDirectory()) {
            if (questEntry.isSymbolicLink()) {
              warnings.push(`Skipping symlinked quest directory: ${questDir}`);
            }
            continue;
          }
          if (!isStrictlyContainedNonSymlink(questsRoot, questDir)) {
            warnings.push(`Skipping non-contained quest directory: ${questDir}`);
            continue;
          }

          const statePath = path.join(questDir, "state.json");
          let stateObj = null;
          let stateStat = null;
          try {
            if (isSymlinkEntry(statePath)) {
              throw new Error("state.json is a symlink");
            }
            stateStat = fs.statSync(statePath);
            if (!stateStat.isFile()) {
              throw new Error("state.json is not a regular file");
            }
            const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("state.json root is not an object");
            }
            stateObj = parsed;
          } catch (err) {
            const fallbackId = questEntry.name;
            markProtected(rSlug, fallbackId, "corrupt_state");
            warnings.push(
              `Skipping quest directory with missing/corrupt state.json (${questDir}): ${err?.message || String(err)}`
            );
            if (!repoSlug || repoSlug === rSlug) {
              skipped.push({
                kind: "quest",
                questId: fallbackId,
                repoSlug: rSlug,
                path: questDir,
                reason: "corrupt_state",
              });
            }
            continue;
          }

          const qId = String(stateObj.questId || questEntry.name);
          const qHash8 = computeStringSha256(qId).slice(0, 8);
          const wtPath = typeof stateObj.worktree?.path === "string" ? stateObj.worktree.path : null;
          const composeProject =
            typeof stateObj.worktree?.composeProject === "string"
              ? stateObj.worktree.composeProject
              : null;
          const composeTornDownAt = stateObj.worktree?.composeTornDownAt ?? null;
          const removedAt = stateObj.worktree?.removedAt ?? null;

          const parsedUpdatedMs = Date.parse(stateObj.updatedAt);
          const updatedMs = Number.isFinite(parsedUpdatedMs) ? parsedUpdatedMs : stateStat.mtimeMs;

          const meta = {
            repoSlug: rSlug,
            questId: qId,
            questHash8: qHash8,
            questDir,
            issueDir,
            state: stateObj,
            updatedMs,
            worktreePath: wtPath,
            composeProject,
            composeTornDownAt,
            removedAt,
          };
          allQuests.push(meta);
          hashToQuestMeta.set(qHash8, meta);
          if (wtPath) {
            worktreePathToQuestMeta.set(canonicalizePath(wtPath), meta);
          }

          const questLockPath = path.join(questDir, ".proc.lock");
          const hasLiveQuestLock = await isProcessLockFileAlive(questLockPath, lockOptions);
          if (hasLiveQuestLock) {
            markProtected(rSlug, qId, "live_lock", wtPath);
          }
          if (!TERMINAL_STATES.has(stateObj.state)) {
            markProtected(rSlug, qId, "non_terminal", wtPath);
          }
          if (protectedQuestIds.has(qId) && wtPath) {
            protectedWorktreePaths.add(canonicalizePath(wtPath));
          }
        }
      }
    }
  }

  // 2. Scoped Quest Retention Evaluation (per repository)
  const questsByRepo = new Map();
  for (const meta of allQuests) {
    if (repoSlug && meta.repoSlug !== repoSlug) {
      continue;
    }
    if (!questsByRepo.has(meta.repoSlug)) {
      questsByRepo.set(meta.repoSlug, []);
    }
    questsByRepo.get(meta.repoSlug).push(meta);
  }

  const prunedQuestIdsSet = new Set();

  for (const [rSlug, repoQuests] of questsByRepo.entries()) {
    const eligibleTerminal = [];
    for (const meta of repoQuests) {
      const protectKey = `${rSlug}::${meta.questId}`;
      if (protectedQuestIds.has(meta.questId)) {
        skipped.push({
          kind: "quest",
          questId: meta.questId,
          repoSlug: rSlug,
          state: meta.state.state,
          path: meta.questDir,
          reason: protectedReasonByQuestKey.get(protectKey) ?? "protected",
        });
        continue;
      }
      eligibleTerminal.push(meta);
    }

    eligibleTerminal.sort((a, b) => {
      if (b.updatedMs !== a.updatedMs) {
        return b.updatedMs - a.updatedMs;
      }
      return a.questId.localeCompare(b.questId);
    });

    for (let idx = 0; idx < eligibleTerminal.length; idx += 1) {
      const meta = eligibleTerminal[idx];
      const ageDays = (nowMs - meta.updatedMs) / MS_PER_DAY;
      const meetsCountRule = idx >= keepLast;
      const meetsAgeRule = ageDays >= maxAgeDays;
      const candidateForFullPrune = meetsCountRule && meetsAgeRule;

      let pruneQuestDir = candidateForFullPrune;
      let skipReason = !meetsCountRule ? "within_keep_last" : "within_max_age";

      if (pruneQuestDir && !pruneWorktrees) {
        const hasWorktreeOnDisk = Boolean(
          meta.worktreePath && fs.existsSync(meta.worktreePath)
        );
        const hasActiveCompose = Boolean(
          meta.composeProject && !meta.composeTornDownAt && !meta.removedAt
        );
        if (hasWorktreeOnDisk || hasActiveCompose) {
          pruneQuestDir = false;
          skipReason = "worktree_present_no_worktrees_flag";
        }
      }

      if (pruneQuestDir) {
        const bytes = computeEntryBytes(meta.questDir);
        let removedOk = true;
        if (!dryRun) {
          removedOk = removeEntryContained(questsRoot, meta.questDir, errors);
        }
        if (removedOk) {
          prunedQuestIdsSet.add(meta.questId);
          reclaimedBytes += bytes;
          prunedQuests.push({
            questId: meta.questId,
            repoSlug: rSlug,
            state: meta.state.state,
            path: meta.questDir,
            bytes,
            ageDays: Number(ageDays.toFixed(2)),
          });
        }
      } else {
        skipped.push({
          kind: "quest",
          questId: meta.questId,
          repoSlug: rSlug,
          state: meta.state.state,
          path: meta.questDir,
          reason: skipReason,
        });

        // Prune old rollback archives (`artifacts/aborted-*`) inside retained terminal quest
        if (archiveMaxAgeDays !== null && archiveMaxAgeDays !== undefined) {
          const artifactsDir = path.join(meta.questDir, "artifacts");
          if (fs.existsSync(artifactsDir) && isStrictlyContainedNonSymlink(meta.questDir, artifactsDir)) {
            let entries = [];
            try {
              entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
            } catch {
              entries = [];
            }
            for (const entry of entries) {
              if (!entry.name.startsWith("aborted-")) continue;
              const entryPath = path.join(artifactsDir, entry.name);
              if (entry.isSymbolicLink() || !isStrictlyContainedNonSymlink(artifactsDir, entryPath)) {
                warnings.push(`Skipping symlinked or escaping archive entry: ${entryPath}`);
                continue;
              }
              let st;
              try {
                st = fs.lstatSync(entryPath);
              } catch {
                continue;
              }
              const entryAgeDays = (nowMs - st.mtimeMs) / MS_PER_DAY;
              if (entryAgeDays >= archiveMaxAgeDays) {
                const bytes = computeEntryBytes(entryPath);
                let ok = true;
                if (!dryRun) {
                  ok = removeEntryContained(artifactsDir, entryPath, errors);
                }
                if (ok) {
                  reclaimedBytes += bytes;
                  prunedArchives.push({
                    questId: meta.questId,
                    repoSlug: rSlug,
                    name: entry.name,
                    path: entryPath,
                    bytes,
                    ageDays: Number(entryAgeDays.toFixed(2)),
                  });
                }
              }
            }
          }
        }

        // Prune old log files (`logs/*`) inside retained terminal quest
        if (logsMaxAgeDays !== null && logsMaxAgeDays !== undefined) {
          const logsDir = path.join(meta.questDir, "logs");
          if (fs.existsSync(logsDir) && isStrictlyContainedNonSymlink(meta.questDir, logsDir)) {
            let entries = [];
            try {
              entries = fs.readdirSync(logsDir, { withFileTypes: true });
            } catch {
              entries = [];
            }
            for (const entry of entries) {
              const entryPath = path.join(logsDir, entry.name);
              if (entry.isSymbolicLink() || !isStrictlyContainedNonSymlink(logsDir, entryPath)) {
                warnings.push(`Skipping symlinked or escaping log entry: ${entryPath}`);
                continue;
              }
              let st;
              try {
                st = fs.lstatSync(entryPath);
              } catch {
                continue;
              }
              const entryAgeDays = (nowMs - st.mtimeMs) / MS_PER_DAY;
              if (entryAgeDays >= logsMaxAgeDays) {
                const bytes = computeEntryBytes(entryPath);
                let ok = true;
                if (!dryRun) {
                  ok = removeEntryContained(logsDir, entryPath, errors);
                }
                if (ok) {
                  reclaimedBytes += bytes;
                  prunedLogs.push({
                    questId: meta.questId,
                    repoSlug: rSlug,
                    name: entry.name,
                    path: entryPath,
                    bytes,
                    ageDays: Number(entryAgeDays.toFixed(2)),
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // 3. Orphaned Worktree & Runtime Cleanup
  if (pruneWorktrees) {
    const resolveRepoPathFromLocal = (rSlug) => {
      const raw = rSlug ? localConfig?.repos?.[rSlug]?.repoPath : null;
      if (!raw) return null;
      const abs = path.resolve(guildRoot, raw);
      return fs.existsSync(abs) ? abs : null;
    };

    const resolveMainRepoForWorktree = (wtPath, ownerRepoSlug) => {
      const fromLocal = resolveRepoPathFromLocal(ownerRepoSlug);
      if (fromLocal) {
        return fromLocal;
      }
      try {
        const dirs = git.resolveWorktreeGitDirs(wtPath);
        if (
          dirs?.isLinkedWorktree &&
          dirs.commonGitDir &&
          path.basename(dirs.commonGitDir).toLowerCase() === ".git"
        ) {
          const candidateRepo = path.dirname(dirs.commonGitDir);
          if (fs.existsSync(candidateRepo)) {
            return candidateRepo;
          }
        }
      } catch {
        // Not a valid linked worktree or missing .git pointer
      }
      return null;
    };

    const tornDownProjects = new Set();

    const removeOrphanWorktreeEntry = async ({ rootDir, wtPath, ownerMeta, inferredRepoSlug, kind }) => {
      const bytes = computeEntryBytes(wtPath);
      if (dryRun) {
        reclaimedBytes += bytes;
        prunedWorktrees.push({
          kind,
          questId: ownerMeta?.questId ?? null,
          repoSlug: ownerMeta?.repoSlug ?? inferredRepoSlug ?? null,
          path: wtPath,
          bytes,
        });
        return;
      }

      if (!isStrictlyContainedNonSymlink(rootDir, wtPath)) {
        errors.push({
          path: wtPath,
          error: `Refusing to remove worktree outside "${rootDir}" or symlink escape: "${wtPath}"`,
        });
        return;
      }

      if (
        ownerMeta?.composeProject &&
        !ownerMeta?.composeTornDownAt &&
        !tornDownProjects.has(ownerMeta.composeProject)
      ) {
        tornDownProjects.add(ownerMeta.composeProject);
        await docker
          .teardownDockerComposeProject({
            projectName: ownerMeta.composeProject,
            cwd: wtPath,
          })
          .catch(() => {});
      }

      const effectiveRepoSlug = ownerMeta?.repoSlug ?? inferredRepoSlug ?? null;
      const mainRepoPath = resolveMainRepoForWorktree(wtPath, effectiveRepoSlug);
      try {
        if (mainRepoPath) {
          const runRemove = () => git.removeWorktree(mainRepoPath, wtPath, { guildRoot });
          if (effectiveRepoSlug) {
            await withRepoGitLock(guildRoot, effectiveRepoSlug, runRemove);
          } else {
            await runRemove();
          }
        } else {
          warnings.push(
            `Main repository checkout not found for orphaned worktree "${wtPath}"; removed directory directly and skipped git worktree prune.`
          );
          fs.rmSync(wtPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }

        reclaimedBytes += bytes;
        prunedWorktrees.push({
          kind,
          questId: ownerMeta?.questId ?? null,
          repoSlug: effectiveRepoSlug,
          path: wtPath,
          bytes,
        });
      } catch (err) {
        errors.push({
          path: wtPath,
          error: err?.message || String(err),
        });
      }
    };

    // 3a. Persistent quest worktrees (`.runtime/quest-wt/` + configured `worktree.rootDir`s)
    const defaultQuestWtRoot = path.join(guildRoot, ".runtime", "quest-wt");
    const questWtRoots = new Map(); // canon -> { dir, strictNaming }
    questWtRoots.set(canonicalizePath(defaultQuestWtRoot), {
      dir: defaultQuestWtRoot,
      strictNaming: false,
    });

    if (localConfig?.worktree?.rootDir) {
      const customRoot = path.resolve(guildRoot, localConfig.worktree.rootDir);
      const canon = canonicalizePath(customRoot);
      if (!questWtRoots.has(canon)) {
        questWtRoots.set(canon, { dir: customRoot, strictNaming: true });
      }
    }
    for (const repoCfg of Object.values(localConfig?.repos ?? {})) {
      if (repoCfg?.worktree?.rootDir) {
        const customRoot = path.resolve(guildRoot, repoCfg.worktree.rootDir);
        const canon = canonicalizePath(customRoot);
        if (!questWtRoots.has(canon)) {
          questWtRoots.set(canon, { dir: customRoot, strictNaming: true });
        }
      }
    }

    const seenWorktreePaths = new Set();
    for (const { dir: rootDir, strictNaming } of questWtRoots.values()) {
      if (!fs.existsSync(rootDir) || isSymlinkEntry(rootDir)) {
        continue;
      }
      let entries = [];
      try {
        entries = fs.readdirSync(rootDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const wtPath = path.join(rootDir, entry.name);
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          if (entry.isSymbolicLink()) {
            warnings.push(`Skipping symlinked worktree entry: ${wtPath}`);
          }
          continue;
        }
        if (!isStrictlyContainedNonSymlink(rootDir, wtPath)) {
          warnings.push(`Skipping non-contained worktree entry: ${wtPath}`);
          continue;
        }

        const canonWt = canonicalizePath(wtPath);
        if (seenWorktreePaths.has(canonWt)) continue;
        seenWorktreePaths.add(canonWt);

        const nameMatch = QUEST_WT_NAME_RE.exec(entry.name);
        if (strictNaming && !nameMatch) {
          continue;
        }
        const nameRepoSlug = nameMatch ? nameMatch[1] : null;
        const hash8 = nameMatch ? nameMatch[3].toLowerCase() : null;

        const ownerMeta =
          worktreePathToQuestMeta.get(canonWt) ??
          (hash8 ? hashToQuestMeta.get(hash8) : null) ??
          null;

        if (protectedWorktreePaths.has(canonWt) || (hash8 && protectedHashes.has(hash8))) {
          skipped.push({
            kind: "worktree",
            questId: ownerMeta?.questId ?? null,
            repoSlug: ownerMeta?.repoSlug ?? nameRepoSlug ?? null,
            path: wtPath,
            reason: "protected_quest",
          });
          continue;
        }

        if (repoSlug) {
          let confirmedOwner = ownerMeta?.repoSlug === repoSlug;
          if (!confirmedOwner && nameRepoSlug === repoSlug) {
            const expectedRepoPath = resolveRepoPathFromLocal(repoSlug);
            const resolvedFromGit = resolveMainRepoForWorktree(wtPath, null);
            if (
              expectedRepoPath &&
              resolvedFromGit &&
              canonicalizePath(expectedRepoPath) === canonicalizePath(resolvedFromGit)
            ) {
              confirmedOwner = true;
            }
          }
          if (!confirmedOwner) {
            continue;
          }
        }

        await removeOrphanWorktreeEntry({
          rootDir,
          wtPath,
          ownerMeta,
          inferredRepoSlug: ownerMeta?.repoSlug ?? nameRepoSlug,
          kind: "quest-worktree",
        });
      }
    }

    // 3b. Ephemeral wave / analyze worktrees (`.runtime/wt/*`)
    const ephemeralWtRoot = path.join(guildRoot, ".runtime", "wt");
    if (fs.existsSync(ephemeralWtRoot) && !isSymlinkEntry(ephemeralWtRoot)) {
      let entries = [];
      try {
        entries = fs.readdirSync(ephemeralWtRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }

      for (const entry of entries) {
        const wtPath = path.join(ephemeralWtRoot, entry.name);
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          if (entry.isSymbolicLink()) {
            warnings.push(`Skipping symlinked ephemeral worktree entry: ${wtPath}`);
          }
          continue;
        }
        if (!isStrictlyContainedNonSymlink(ephemeralWtRoot, wtPath)) {
          warnings.push(`Skipping non-contained ephemeral worktree entry: ${wtPath}`);
          continue;
        }

        const canonWt = canonicalizePath(wtPath);
        const prefixMatch = EPHEMERAL_WT_PREFIX_RE.exec(entry.name);
        const hash8 = prefixMatch ? prefixMatch[1].toLowerCase() : null;
        const ownerMeta = hash8 ? hashToQuestMeta.get(hash8) ?? null : null;

        if (protectedWorktreePaths.has(canonWt) || (hash8 && protectedHashes.has(hash8))) {
          skipped.push({
            kind: "ephemeral-worktree",
            questId: ownerMeta?.questId ?? null,
            repoSlug: ownerMeta?.repoSlug ?? null,
            path: wtPath,
            reason: "protected_quest",
          });
          continue;
        }

        if (repoSlug && ownerMeta?.repoSlug !== repoSlug) {
          continue;
        }

        await removeOrphanWorktreeEntry({
          rootDir: ephemeralWtRoot,
          wtPath,
          ownerMeta,
          inferredRepoSlug: ownerMeta?.repoSlug ?? null,
          kind: "ephemeral-worktree",
        });
      }
    }

    // 3c. Ephemeral Compose override dirs (`.runtime/compose/*`)
    const composeRoot = path.join(guildRoot, ".runtime", "compose");
    if (fs.existsSync(composeRoot) && !isSymlinkEntry(composeRoot)) {
      let entries = [];
      try {
        entries = fs.readdirSync(composeRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }

      for (const entry of entries) {
        const dirPath = path.join(composeRoot, entry.name);
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          if (entry.isSymbolicLink()) {
            warnings.push(`Skipping symlinked compose runtime entry: ${dirPath}`);
          }
          continue;
        }
        if (!isStrictlyContainedNonSymlink(composeRoot, dirPath)) {
          warnings.push(`Skipping non-contained compose runtime entry: ${dirPath}`);
          continue;
        }

        const hash8 = entry.name.toLowerCase();
        const ownerMeta = hashToQuestMeta.get(hash8) ?? null;

        if (protectedHashes.has(hash8)) {
          skipped.push({
            kind: "compose-dir",
            questId: ownerMeta?.questId ?? null,
            repoSlug: ownerMeta?.repoSlug ?? null,
            path: dirPath,
            reason: "protected_quest",
          });
          continue;
        }

        if (repoSlug && ownerMeta?.repoSlug !== repoSlug) {
          continue;
        }

        const bytes = computeEntryBytes(dirPath);
        let ok = true;
        if (!dryRun) {
          ok = removeEntryContained(composeRoot, dirPath, errors);
        }
        if (ok) {
          reclaimedBytes += bytes;
          prunedComposeDirs.push({
            questId: ownerMeta?.questId ?? null,
            repoSlug: ownerMeta?.repoSlug ?? null,
            path: dirPath,
            bytes,
          });
        }
      }
    }
  }

  // 4. Remove empty `quests/<repoSlug>/issue-<N>/` parent directories (never remove `quests/<repoSlug>/`)
  if (!dryRun && fs.existsSync(questsRoot)) {
    for (const [rSlug, issueSet] of repoIssueDirs.entries()) {
      if (repoSlug && rSlug !== repoSlug) {
        continue;
      }
      for (const issueDir of issueSet) {
        if (!fs.existsSync(issueDir) || !isStrictlyContainedNonSymlink(questsRoot, issueDir)) {
          continue;
        }
        try {
          const remaining = fs.readdirSync(issueDir);
          if (remaining.length === 0) {
            fs.rmdirSync(issueDir);
          }
        } catch {
          // Best-effort cleanup of empty issue directory
        }
      }
    }
  }

  return {
    dryRun: Boolean(dryRun),
    reclaimedBytes,
    prunedQuests,
    prunedArchives,
    prunedLogs,
    prunedWorktrees,
    prunedComposeDirs,
    skipped,
    warnings,
    errors,
  };
}
