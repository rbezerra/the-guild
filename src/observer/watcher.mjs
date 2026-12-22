import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { buildQuestViewModel } from "./public/viewmodel.js";
import {
  createEventTailer,
  discoverQuestArtifacts,
  listQuestsEnriched,
  loadObserverSecrets,
  loadRepoRetryLimits,
  readQuestStateSafe,
  readRepoLockInfo,
  redactValueDeep,
  resolveQuestDirectory,
} from "./reader.mjs";

const DEFAULT_POLL_INTERVAL_MS = 1000;

/**
 * Hybrid `fs.watch` + bounded polling watcher over `<guildRoot>/quests/`.
 * Strictly read-only: never creates, locks, modifies, or repairs any quest files.
 */
export function createQuestWatcher({
  guildRoot,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  secretValues = null,
  lockOptions = {},
} = {}) {
  const emitter = new EventEmitter();
  const questsRoot = path.join(guildRoot, "quests");
  const resolvedPollMs = Math.max(50, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
  const debounceMs = Math.min(100, Math.max(20, Math.floor(resolvedPollMs / 2)));

  let closed = false;
  let fsWatcher = null;
  let pollTimer = null;
  let debounceTimer = null;
  let scanning = false;
  let pendingScan = false;

  const catalogCache = new Map();
  let lastCatalog = [];
  let lastCatalogFingerprint = "";

  // Map<subKey, { questId, repoSlugFilter, repoSlug, questDir, statePath, eventsPath, tailer, lastStateObj, lastStateMtimeMs, lastStateSize, lastViewModelFp, lastArtifactsFp, listeners: Set<Function> }>
  const subscriptions = new Map();

  function getSecrets() {
    return secretValues ?? loadObserverSecrets(guildRoot);
  }

  function detachFsWatcher() {
    if (fsWatcher) {
      try {
        fsWatcher.close();
      } catch {
        // Ignore close errors on already-closed watchers
      }
      fsWatcher = null;
    }
  }

  function tryAttachFsWatcher() {
    if (closed || fsWatcher) {
      return;
    }
    try {
      const st = fs.statSync(questsRoot);
      if (!st.isDirectory()) {
        return;
      }
    } catch {
      return;
    }

    try {
      const watcher = fs.watch(questsRoot, { recursive: true }, () => {
        scheduleDebouncedTick();
      });
      watcher.on("error", () => {
        detachFsWatcher();
      });
      fsWatcher = watcher;
    } catch {
      // Fall back gracefully to bounded polling (e.g., platforms without recursive fs.watch)
      fsWatcher = null;
    }
  }

  function scheduleDebouncedTick() {
    if (closed) {
      return;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runTick();
    }, debounceMs);
    if (typeof debounceTimer.unref === "function") {
      debounceTimer.unref();
    }
  }

  function dispatchSubDelta(sub, delta) {
    for (const listener of [...sub.listeners]) {
      try {
        listener(delta);
      } catch {
        // Isolate listener exceptions so one subscriber cannot break others
      }
    }
    emitter.emit(`quest:${sub.questId}`, delta);
  }

  async function pollSubscription(subKey, sub, secrets) {
    let stateStat;
    try {
      stateStat = fs.statSync(sub.statePath);
      if (!stateStat.isFile()) {
        throw Object.assign(new Error("state.json is not a file"), { code: "ENOENT" });
      }
    } catch {
      // Quest directory or state.json was removed
      dispatchSubDelta(sub, {
        type: "removed",
        payload: { questId: sub.questId, repoSlug: sub.repoSlug },
      });
      subscriptions.delete(subKey);
      return;
    }

    let polled;
    try {
      polled = sub.tailer.poll();
    } catch {
      polled = {
        reset: false,
        added: [],
        allEvents: sub.tailer.getSnapshot().events,
        lastSeq: sub.tailer.getSnapshot().lastSeq,
        skippedLines: sub.tailer.getSnapshot().skippedLines,
      };
    }

    let stateObj = sub.lastStateObj;
    const stateChangedOnDisk =
      !stateObj ||
      stateStat.mtimeMs !== sub.lastStateMtimeMs ||
      stateStat.size !== sub.lastStateSize;

    if (stateChangedOnDisk) {
      const readRes = await readQuestStateSafe(sub.questDir);
      if (readRes.ok) {
        stateObj = readRes.state;
        sub.lastStateObj = stateObj;
        sub.lastStateMtimeMs = readRes.mtimeMs;
        sub.lastStateSize = readRes.size;
      } else if (readRes.code === "ENOENT") {
        dispatchSubDelta(sub, {
          type: "removed",
          payload: { questId: sub.questId, repoSlug: sub.repoSlug },
        });
        subscriptions.delete(subKey);
        return;
      }
    }

    if (!stateObj) {
      return;
    }

    const artifacts = discoverQuestArtifacts(sub.questDir, stateObj, secrets);
    const artifactsFp = JSON.stringify(artifacts);
    const retryLimits = loadRepoRetryLimits(guildRoot, sub.repoSlug);
    const lockInfo = readRepoLockInfo(guildRoot, sub.repoSlug, sub.questId, {
      ...lockOptions,
      questDir: sub.questDir,
    });
    const viewModel = redactValueDeep(
      buildQuestViewModel({
        state: stateObj,
        events: polled.allEvents,
        artifacts,
        lockInfo,
        retryLimits,
      }),
      secrets
    );
    const viewModelFp = JSON.stringify(viewModel);

    if (polled.reset) {
      sub.lastArtifactsFp = artifactsFp;
      sub.lastViewModelFp = viewModelFp;
      dispatchSubDelta(sub, {
        type: "reset",
        payload: {
          viewModel,
          events: polled.allEvents,
          artifacts,
          lastSeq: polled.lastSeq,
        },
      });
      return;
    }

    if (polled.added.length > 0) {
      for (const ev of polled.added) {
        dispatchSubDelta(sub, {
          type: "event",
          payload: ev,
        });
      }
    }

    if (artifactsFp !== sub.lastArtifactsFp) {
      sub.lastArtifactsFp = artifactsFp;
      dispatchSubDelta(sub, {
        type: "artifacts",
        payload: { artifacts },
      });
    }

    if (viewModelFp !== sub.lastViewModelFp) {
      sub.lastViewModelFp = viewModelFp;
      dispatchSubDelta(sub, {
        type: "state",
        payload: { viewModel },
      });
    }
  }

  async function runTick() {
    if (closed) {
      return;
    }
    if (scanning) {
      pendingScan = true;
      return;
    }
    scanning = true;

    try {
      // Lazily attach fs.watch once quests/ appears on disk
      tryAttachFsWatcher();

      const secrets = getSecrets();
      const catalog = await listQuestsEnriched(guildRoot, {
        secretValues: secrets,
        cache: catalogCache,
        lockOptions,
      });

      const fp = JSON.stringify(catalog);
      if (fp !== lastCatalogFingerprint) {
        lastCatalog = catalog;
        lastCatalogFingerprint = fp;
        emitter.emit("quests", catalog);
      }

      for (const [subKey, sub] of [...subscriptions.entries()]) {
        if (closed) {
          break;
        }
        await pollSubscription(subKey, sub, secrets);
      }
    } finally {
      scanning = false;
      if (pendingScan && !closed) {
        pendingScan = false;
        void runTick();
      }
    }
  }

  async function start() {
    if (closed) {
      return;
    }
    tryAttachFsWatcher();
    await runTick();
    if (!closed && !pollTimer) {
      pollTimer = setInterval(() => {
        void runTick();
      }, resolvedPollMs);
      if (typeof pollTimer.unref === "function") {
        pollTimer.unref();
      }
    }
  }

  /**
   * Reference-counted subscription for a specific quest directory.
   * Returns `{ ok: true, initial, unsubscribe }` or `{ ok: false, status, code, error, matches? }`.
   */
  async function subscribeQuest(questId, listener, { repoSlugFilter = null } = {}) {
    if (closed) {
      return { ok: false, status: 503, code: "WATCHER_CLOSED", error: "Watcher is closed." };
    }

    const resolved = resolveQuestDirectory(guildRoot, questId, repoSlugFilter || null);
    if (resolved.status === "invalid") {
      return { ok: false, status: 400, code: "INVALID_QUEST_ID", error: resolved.error };
    }
    if (resolved.status === "not_found") {
      return { ok: false, status: 404, code: "NOT_FOUND", error: `Quest not found: ${questId}` };
    }
    if (resolved.status === "ambiguous") {
      return {
        ok: false,
        status: 409,
        code: "AMBIGUOUS_QUEST_ID",
        error: `Quest "${questId}" exists in multiple repositories.`,
        matches: resolved.matches.map((m) => m.repoSlug),
      };
    }

    const subKey = `${resolved.repoSlug}::${questId}`;
    let sub = subscriptions.get(subKey);

    if (!sub) {
      const secrets = getSecrets();
      const stateRes = await readQuestStateSafe(resolved.questDir);
      if (!stateRes.ok) {
        return {
          ok: false,
          status: stateRes.code === "ENOENT" ? 404 : 503,
          code: stateRes.code,
          error: stateRes.error,
        };
      }

      const tailer = createEventTailer(resolved.eventsPath, { secretValues: secrets });
      const polled = tailer.poll();
      const artifacts = discoverQuestArtifacts(resolved.questDir, stateRes.state, secrets);
      const retryLimits = loadRepoRetryLimits(guildRoot, resolved.repoSlug);
      const lockInfo = readRepoLockInfo(guildRoot, resolved.repoSlug, questId, {
        ...lockOptions,
        questDir: resolved.questDir,
      });
      const viewModel = redactValueDeep(
        buildQuestViewModel({
          state: stateRes.state,
          events: polled.allEvents,
          artifacts,
          lockInfo,
          retryLimits,
        }),
        secrets
      );

      sub = {
        questId,
        repoSlugFilter: repoSlugFilter || null,
        repoSlug: resolved.repoSlug,
        questDir: resolved.questDir,
        statePath: resolved.statePath,
        eventsPath: resolved.eventsPath,
        tailer,
        lastStateObj: stateRes.state,
        lastStateMtimeMs: stateRes.mtimeMs,
        lastStateSize: stateRes.size,
        lastArtifactsFp: JSON.stringify(artifacts),
        lastViewModelFp: JSON.stringify(viewModel),
        lastArtifacts: artifacts,
        lastViewModel: viewModel,
        listeners: new Set(),
      };
      subscriptions.set(subKey, sub);
    }

    sub.listeners.add(listener);

    // Build a fresh initial snapshot for this newly connected subscriber
    const secrets = getSecrets();
    const snap = sub.tailer.getSnapshot();
    const artifacts = discoverQuestArtifacts(sub.questDir, sub.lastStateObj, secrets);
    const retryLimits = loadRepoRetryLimits(guildRoot, sub.repoSlug);
    const lockInfo = readRepoLockInfo(guildRoot, sub.repoSlug, sub.questId, {
      ...lockOptions,
      questDir: sub.questDir,
    });
    const viewModel = redactValueDeep(
      buildQuestViewModel({
        state: sub.lastStateObj,
        events: snap.events,
        artifacts,
        lockInfo,
        retryLimits,
      }),
      secrets
    );

    const unsubscribe = () => {
      const current = subscriptions.get(subKey);
      if (!current) {
        return;
      }
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        subscriptions.delete(subKey);
      }
    };

    return {
      ok: true,
      repoSlug: sub.repoSlug,
      initial: {
        viewModel,
        events: snap.events,
        artifacts,
        lastSeq: snap.lastSeq,
      },
      unsubscribe,
    };
  }

  function getCachedQuests() {
    return lastCatalog;
  }

  function close() {
    closed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    detachFsWatcher();
    subscriptions.clear();
    catalogCache.clear();
    emitter.removeAllListeners();
  }

  return {
    emitter,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    start,
    close,
    runTick,
    subscribeQuest,
    getCachedQuests,
    getActiveSubscriptionCount: () => subscriptions.size,
  };
}
