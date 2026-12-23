import {
  PARTY_ROLES,
  formatChronicleText,
  formatGoldBreakdown,
  formatGoldCompact,
  formatGoldExact,
  normalizeArtifactRefs,
  normalizeEventUsage,
  projectReplayViewModel,
  resolveEventCommitSha,
  sanitizeHttpUrl,
} from "/assets/viewmodel.js";
import {
  createBattleArenaRenderer,
  renderEmptyTavernFrame,
} from "/assets/sprites.js";
import {
  isMarkdownArtifact,
  renderMarkdownToFragment,
} from "/assets/markdown.js";

const ACTIVE_FSM_STATES = new Set([
  "INIT",
  "ANALYZING",
  "DESIGNING",
  "IMPLEMENTING",
  "GAUNTLET",
  "PALADIN",
  "PR_PUBLISHING",
]);
const ATTENTION_FSM_STATES = new Set([
  "AWAITING_SPEC_APPROVAL",
  "AWAITING_PR_APPROVAL",
  "PAUSED_QUOTA",
  "BLOCKED_DM",
]);
const TERMINAL_FSM_STATES = new Set(["COMPLETED", "ABORTED", "FAILED"]);

const STAGE_GLYPHS = {
  done: "✓",
  active: "●",
  paused: "❚❚",
  blocked: "!",
  skipped: "—",
  pending: "○",
};

const ARTIFACT_CATEGORIES = [
  { id: "spec", title: "Specs & Design" },
  { id: "gauntlet", title: "Gauntlet Reports" },
  { id: "paladin", title: "Paladin Reviews" },
  { id: "patches", title: "Patches & Diffs" },
  { id: "bard", title: "Bard Ballads" },
  { id: "chronicle", title: "Chronicle" },
  { id: "logs", title: "Logs" },
  { id: "artifacts", title: "Other Artifacts" },
];

function readBoolPref(key, fallback) {
  try {
    const val = window.localStorage.getItem(key);
    if (val === "true") return true;
    if (val === "false") return false;
  } catch {
    // Ignore storage unavailability
  }
  return fallback;
}

function writeBoolPref(key, value) {
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage errors
  }
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatShortTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(11, 19) + "Z";
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// Application state
const prefersReducedMotion =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const urlParams = new URLSearchParams(window.location.search);
const initialUrlQuest = urlParams.get("quest") || null;
const initialUrlRepo = urlParams.get("repo") || null;

const state = {
  catalogLoaded: false,
  questsCatalog: [],
  selectedQuest: initialUrlQuest
    ? { questId: initialUrlQuest, repoSlug: initialUrlRepo || null }
    : null,
  pinnedFromUrl: Boolean(initialUrlQuest),
  liveSnapshot: {
    viewModel: null,
    artifacts: [],
    lastSeq: 0,
    removed: false,
  },
  eventsBySeq: new Map(),
  connectionStatus: "connecting",
  sseErrorCount: 0,
  replay: {
    active: false,
    index: 0,
    playing: false,
    speed: 1,
    timerId: null,
  },
  filters: {
    repo: "",
    status: "all",
    chronicle: "",
    followTail: true,
    autoFollow: readBoolPref("guild_observer_autofollow", true),
    reduceMotion: readBoolPref("guild_observer_reduce_motion", prefersReducedMotion),
    activeTab: "chronicle",
  },
  drawer: {
    relPath: null,
    absPath: null,
    data: null,
    mode: "raw", // "raw" | "structured" | "markdown"
    showRaw: false,
    requestSeq: 0,
    triggerEl: null,
  },
  expandedGoldPersonas: new Set(),
  lastAnnouncedScene: "",
};

let eventSource = null;
let battleRenderer = null;
let tavernFrameTimer = null;
let tavernFrame = 0;

// DOM references
const dom = {
  mobileRosterBtn: document.getElementById("mobile-roster-btn"),
  mobileQuestCount: document.getElementById("mobile-quest-count"),
  closeSidebarBtn: document.getElementById("close-sidebar-btn"),
  sidebar: document.getElementById("quest-roster"),
  sidebarBackdrop: document.getElementById("sidebar-backdrop"),
  connectionPill: document.getElementById("connection-pill"),
  connectionLabel: document.getElementById("connection-label"),
  retryConnectionBtn: document.getElementById("retry-connection-btn"),
  autoFollowBtn: document.getElementById("auto-follow-btn"),
  autoFollowState: document.getElementById("auto-follow-state"),
  reduceMotionBtn: document.getElementById("reduce-motion-btn"),
  reduceMotionState: document.getElementById("reduce-motion-state"),
  shortcutsBtn: document.getElementById("shortcuts-btn"),
  repoFilter: document.getElementById("repo-filter"),
  statusChips: [...document.querySelectorAll("[data-status-filter]")],
  rosterLoading: document.getElementById("roster-loading"),
  questList: document.getElementById("quest-list"),
  rosterEmptyFiltered: document.getElementById("roster-empty-filtered"),
  resetFiltersBtn: document.getElementById("reset-filters-btn"),
  workspaceErrorBanner: document.getElementById("workspace-error-banner"),
  workspaceErrorTitle: document.getElementById("workspace-error-title"),
  workspaceErrorDetail: document.getElementById("workspace-error-detail"),
  workspaceErrorActions: document.getElementById("workspace-error-actions"),
  emptyTavern: document.getElementById("empty-tavern"),
  tavernCanvas: document.getElementById("tavern-canvas"),
  copyEmptyCliBtn: document.getElementById("copy-empty-cli-btn"),
  activeQuestView: document.getElementById("active-quest-view"),
  encounterKindBadge: document.getElementById("encounter-kind-badge"),
  encounterIssueNum: document.getElementById("encounter-issue-num"),
  encounterTitle: document.getElementById("encounter-title"),
  issueLink: document.getElementById("issue-link"),
  prLink: document.getElementById("pr-link"),
  metaRepo: document.getElementById("meta-repo"),
  metaBranch: document.getElementById("meta-branch"),
  metaAdapter: document.getElementById("meta-adapter"),
  metaGold: document.getElementById("meta-gold"),
  badgeCliLive: document.getElementById("badge-cli-live"),
  badgeStaleLock: document.getElementById("badge-stale-lock"),
  badgeCheckoutLease: document.getElementById("badge-checkout-lease"),
  badgeBardDraft: document.getElementById("badge-bard-draft"),
  issueBriefDetails: document.getElementById("issue-brief-details"),
  issueBriefBody: document.getElementById("issue-brief-body"),
  statusBanner: document.getElementById("status-banner"),
  statusBannerTitle: document.getElementById("status-banner-title"),
  statusBannerDetail: document.getElementById("status-banner-detail"),
  checkpointCountPill: document.getElementById("checkpoint-count-pill"),
  bannerPreviewSpecBtn: document.getElementById("banner-preview-spec-btn"),
  bannerPreviewDesignBtn: document.getElementById("banner-preview-design-btn"),
  bannerCopyCliBtn: document.getElementById("banner-copy-cli-btn"),
  stagePipeline: document.getElementById("stage-pipeline"),
  stageSummaryLabel: document.getElementById("stage-summary-label"),
  replayTransport: document.getElementById("replay-transport"),
  replayStatusText: document.getElementById("replay-status-text"),
  replayExitBtn: document.getElementById("replay-exit-btn"),
  replayFirstBtn: document.getElementById("replay-first-btn"),
  replayPrevBtn: document.getElementById("replay-prev-btn"),
  replayPlayBtn: document.getElementById("replay-play-btn"),
  replayNextBtn: document.getElementById("replay-next-btn"),
  replayLastBtn: document.getElementById("replay-last-btn"),
  replayScrubber: document.getElementById("replay-scrubber"),
  speedBtns: [...document.querySelectorAll(".speed-btn")],
  arenaPanel: document.getElementById("arena-panel"),
  arenaModeLabel: document.getElementById("arena-mode-label"),
  hpLabel: document.getElementById("hp-label"),
  hpProgressbar: document.getElementById("hp-progressbar"),
  hpBarFill: document.getElementById("hp-bar-fill"),
  hpPercentText: document.getElementById("hp-percent-text"),
  battleCanvas: document.getElementById("battle-canvas"),
  arenaLiveAnnouncer: document.getElementById("arena-live-announcer"),
  activeActorLabel: document.getElementById("active-actor-label"),
  partyGrid: document.getElementById("party-grid"),
  retryMeters: document.getElementById("retry-meters"),
  goldLedgerPanel: document.getElementById("gold-ledger-panel"),
  goldTotalPill: document.getElementById("gold-total-pill"),
  goldCallsPill: document.getElementById("gold-calls-pill"),
  goldReplayBadge: document.getElementById("gold-replay-badge"),
  goldBreakdownStrip: document.getElementById("gold-breakdown-strip"),
  goldBottleneckCallout: document.getElementById("gold-bottleneck-callout"),
  goldLedgerEmpty: document.getElementById("gold-ledger-empty"),
  goldPersonaList: document.getElementById("gold-persona-list"),
  lowerSplit: document.querySelector(".lower-split"),
  tabBtnChronicle: document.getElementById("tab-btn-chronicle"),
  tabBtnArtifacts: document.getElementById("tab-btn-artifacts"),
  tabChronicleCount: document.getElementById("tab-chronicle-count"),
  tabArtifactsCount: document.getElementById("tab-artifacts-count"),
  chronicleCount: document.getElementById("chronicle-count"),
  chronicleFilter: document.getElementById("chronicle-filter"),
  followTailBtn: document.getElementById("follow-tail-btn"),
  replayToggleBtn: document.getElementById("replay-toggle-btn"),
  chronicleEmpty: document.getElementById("chronicle-empty"),
  chronicleList: document.getElementById("chronicle-list"),
  artifactsCount: document.getElementById("artifacts-count"),
  artifactsEmpty: document.getElementById("artifacts-empty"),
  artifactsGroups: document.getElementById("artifacts-groups"),
  artifactDrawer: document.getElementById("artifact-drawer"),
  drawerInner: document.querySelector("#artifact-drawer .drawer-inner"),
  drawerTitle: document.getElementById("drawer-title"),
  drawerSubtitle: document.getElementById("drawer-subtitle"),
  drawerCopyPathBtn: document.getElementById("drawer-copy-path-btn"),
  drawerCloseBtn: document.getElementById("drawer-close-btn"),
  drawerTruncatedBanner: document.getElementById("drawer-truncated-banner"),
  drawerTruncatedDetail: document.getElementById("drawer-truncated-detail"),
  drawerLoading: document.getElementById("drawer-loading"),
  drawerError: document.getElementById("drawer-error"),
  drawerErrorTitle: document.getElementById("drawer-error-title"),
  drawerErrorDetail: document.getElementById("drawer-error-detail"),
  drawerStructured: document.getElementById("drawer-structured"),
  drawerRawToggleRow: document.getElementById("drawer-raw-toggle-row"),
  drawerRawToggleBtn: document.getElementById("drawer-raw-toggle-btn"),
  drawerMarkdown: document.getElementById("drawer-markdown"),
  drawerCodeWrap: document.getElementById("drawer-code-wrap"),
  drawerCode: document.getElementById("drawer-code"),
  shortcutsModal: document.getElementById("shortcuts-modal"),
  shortcutsCloseBtn: document.getElementById("shortcuts-close-btn"),
  toastRegion: document.getElementById("toast-region"),
};

function showToast(message) {
  const toast = el("div", "toast", message);
  dom.toastRegion.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 2600);
}

async function copyText(text, successLabel = "Copied to clipboard") {
  if (!text) return;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      showToast(successLabel);
      return;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand("copy");
    showToast(successLabel);
  } catch {
    showToast("Clipboard unavailable — copy manually");
  } finally {
    area.remove();
  }
}

function getOrderedEvents() {
  return [...state.eventsBySeq.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

function getDisplayedViewModel() {
  const baseVm = state.liveSnapshot.viewModel;
  if (!baseVm) {
    return null;
  }
  if (!state.replay.active) {
    return baseVm;
  }
  const events = getOrderedEvents();
  return projectReplayViewModel({
    baseViewModel: baseVm,
    events,
    upToIndex: state.replay.index,
  });
}

function setConnectionStatus(status) {
  state.connectionStatus = status;
  dom.connectionPill.className = `status-pill status-${status}`;
  dom.connectionLabel.textContent =
    status === "live"
      ? "LIVE"
      : status === "reconnecting"
        ? "RECONNECTING..."
        : status === "offline"
          ? "OFFLINE"
          : "CONNECTING";
  dom.retryConnectionBtn.classList.toggle("hidden", status !== "offline");
}

function updateToggleButtons() {
  dom.autoFollowBtn.setAttribute("aria-pressed", String(state.filters.autoFollow));
  dom.autoFollowState.textContent = state.filters.autoFollow ? "ON" : "OFF";

  dom.reduceMotionBtn.setAttribute("aria-pressed", String(state.filters.reduceMotion));
  dom.reduceMotionState.textContent = state.filters.reduceMotion ? "REDUCED" : "ON";
  document.body.classList.toggle("reduce-motion", state.filters.reduceMotion);

  dom.followTailBtn.setAttribute("aria-pressed", String(state.filters.followTail));
  dom.followTailBtn.textContent = `Tail: ${state.filters.followTail ? "ON" : "OFF"}`;
}

function syncUrlWithSelectedQuest() {
  const params = new URLSearchParams();
  if (state.selectedQuest?.questId) {
    params.set("quest", state.selectedQuest.questId);
    if (state.selectedQuest.repoSlug) {
      params.set("repo", state.selectedQuest.repoSlug);
    }
  }
  const qs = params.toString();
  const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  try {
    window.history.replaceState(null, "", nextUrl);
  } catch {
    // Ignore history API restrictions
  }
}

function clearWorkspaceError() {
  dom.workspaceErrorBanner.classList.add("hidden");
  dom.workspaceErrorActions.replaceChildren();
}

function showWorkspaceError(title, detail, actions = []) {
  dom.workspaceErrorTitle.textContent = title;
  dom.workspaceErrorDetail.textContent = detail;
  dom.workspaceErrorActions.replaceChildren();
  for (const act of actions) {
    const btn = el("button", "btn btn-sm", act.label);
    btn.type = "button";
    btn.addEventListener("click", act.onClick);
    dom.workspaceErrorActions.appendChild(btn);
  }
  dom.workspaceErrorBanner.classList.remove("hidden");
}

function getFilteredQuests() {
  return state.questsCatalog.filter((q) => {
    if (state.filters.repo && q.repoSlug !== state.filters.repo) {
      return false;
    }
    if (state.filters.status === "active") {
      return ACTIVE_FSM_STATES.has(q.state);
    }
    if (state.filters.status === "attention") {
      return ATTENTION_FSM_STATES.has(q.state);
    }
    if (state.filters.status === "terminal") {
      return TERMINAL_FSM_STATES.has(q.state);
    }
    return true;
  });
}

function renderQuestRoster() {
  dom.rosterLoading.classList.toggle("hidden", state.catalogLoaded);
  dom.mobileQuestCount.textContent = String(state.questsCatalog.length);

  // Sync repo filter options
  const repos = [...new Set(state.questsCatalog.map((q) => q.repoSlug))].sort((a, b) =>
    a.localeCompare(b)
  );
  const currentRepo = state.filters.repo;
  dom.repoFilter.replaceChildren();
  const allOpt = el("option", "", `Repo: All Repos (${state.questsCatalog.length})`);
  allOpt.value = "";
  dom.repoFilter.appendChild(allOpt);
  for (const r of repos) {
    const opt = el("option", "", r);
    opt.value = r;
    if (r === currentRepo) opt.selected = true;
    dom.repoFilter.appendChild(opt);
  }

  const filtered = getFilteredQuests();
  dom.questList.replaceChildren();

  const showFilteredEmpty = state.catalogLoaded && state.questsCatalog.length > 0 && filtered.length === 0;
  dom.rosterEmptyFiltered.classList.toggle("hidden", !showFilteredEmpty);

  for (const q of filtered) {
    const li = document.createElement("li");
    const isSelected =
      state.selectedQuest?.questId === q.questId &&
      (!state.selectedQuest.repoSlug || state.selectedQuest.repoSlug === q.repoSlug);

    const btn = el("button", "quest-item-btn");
    btn.type = "button";
    if (isSelected) {
      btn.setAttribute("aria-current", "true");
    }
    btn.addEventListener("click", () => {
      state.pinnedFromUrl = false;
      selectQuest({ questId: q.questId, repoSlug: q.repoSlug });
      closeMobileSidebar();
    });

    const top = el("div", "quest-item-top");
    top.appendChild(
      el("span", "quest-item-repo", `${q.repoSlug}${q.issueNumber ? ` #${q.issueNumber}` : ""}`)
    );

    const badges = el("span", "quest-item-meta");
    if (q.isLive) {
      badges.appendChild(el("span", "badge badge-live", "● LIVE"));
    } else if (q.processLockStale) {
      badges.appendChild(el("span", "badge badge-stale", "STALE"));
    }
    badges.appendChild(
      el(
        "span",
        `badge ${q.encounterKind === "boss" ? "badge-boss" : "badge-monster"}`,
        q.encounterKind === "boss" ? "BOSS" : "MNSTR"
      )
    );
    top.appendChild(badges);

    const title = el("div", "quest-item-title", q.title || q.questId);
    title.title = q.title || q.questId;

    const bottom = el("div", "quest-item-meta");
    bottom.appendChild(el("span", "quest-item-state", q.state));
    const rightMeta = el("span", "quest-item-meta");
    if (q.hasBardDraft) {
      rightMeta.appendChild(el("span", "badge badge-bard", "♫"));
    }
    if (Number.isFinite(q.totalGold) && q.totalGold > 0) {
      const goldBadge = el(
        "span",
        "badge badge-gold",
        formatGoldCompact(q.totalGold, { estimated: Boolean(q.goldEstimated) })
      );
      goldBadge.title = `Total Gold: ${formatGoldExact(q.totalGold, { estimated: Boolean(q.goldEstimated) })}${q.goldEstimated ? " · estimated" : ""}`;
      rightMeta.appendChild(goldBadge);
    }
    rightMeta.appendChild(el("span", "quest-item-state", formatRelativeTime(q.updatedAt)));
    bottom.appendChild(rightMeta);

    btn.append(top, title, bottom);
    li.appendChild(btn);
    dom.questList.appendChild(li);
  }
}

function renderEmptyTavern(show) {
  dom.emptyTavern.classList.toggle("hidden", !show);
  if (show) {
    renderEmptyTavernFrame(dom.tavernCanvas, {
      reducedMotion: state.filters.reduceMotion,
      frame: tavernFrame,
    });
    if (!tavernFrameTimer && !state.filters.reduceMotion) {
      tavernFrameTimer = setInterval(() => {
        if (!document.hidden) {
          tavernFrame = (tavernFrame + 1) % 6;
          renderEmptyTavernFrame(dom.tavernCanvas, {
            reducedMotion: state.filters.reduceMotion,
            frame: tavernFrame,
          });
        }
      }, 220);
    }
  } else if (tavernFrameTimer) {
    clearInterval(tavernFrameTimer);
    tavernFrameTimer = null;
  }
}

function renderEncounterAndBanner(vm) {
  const enc = vm.encounter;
  dom.encounterKindBadge.textContent = enc.kind === "boss" ? "BOSS" : "MONSTER";
  dom.encounterKindBadge.className = `badge ${enc.kind === "boss" ? "badge-boss" : "badge-monster"}`;
  dom.encounterIssueNum.textContent = enc.issueNumber ? `#${enc.issueNumber}` : "";
  dom.encounterTitle.textContent = enc.title || vm.questId;

  const issueHref = sanitizeHttpUrl(enc.url);
  if (issueHref) {
    dom.issueLink.href = issueHref;
    dom.issueLink.textContent = enc.issueNumber ? `Issue #${enc.issueNumber} ↗` : "Issue ↗";
    dom.issueLink.classList.remove("hidden");
  } else {
    dom.issueLink.classList.add("hidden");
  }

  const prHref = sanitizeHttpUrl(vm.pr?.url);
  if (prHref) {
    dom.prLink.href = prHref;
    dom.prLink.textContent = vm.pr.number ? `PR #${vm.pr.number} ↗` : "PR ↗";
    dom.prLink.classList.remove("hidden");
  } else {
    dom.prLink.classList.add("hidden");
  }

  dom.metaRepo.textContent = `repo: ${vm.repoSlug}`;
  dom.metaBranch.textContent = vm.branchName ? `branch: ${vm.branchName}` : `quest: ${vm.questId}`;
  dom.metaBranch.title = vm.branchName || vm.questId;

  if (vm.adapter) {
    const modelStr = vm.model ? ` / ${vm.model}` : "";
    dom.metaAdapter.textContent = `adapter: ${vm.adapter}${modelStr}`;
    dom.metaAdapter.classList.remove("hidden");
  } else {
    dom.metaAdapter.classList.add("hidden");
  }

  const gold = vm.gold;
  if (gold && (gold.total > 0 || gold.calls > 0)) {
    const compact = formatGoldCompact(gold.total, { estimated: gold.estimated, suffix: "" });
    const callWord = gold.calls === 1 ? "call" : "calls";
    dom.metaGold.textContent = `gold: ${compact} (${gold.calls} ${callWord})`;
    const breakdown = formatGoldBreakdown(gold, { includeZero: true });
    const estSuffix = gold.estimated ? " · estimated" : "";
    const unmeasuredSuffix =
      gold.unmeasuredCalls > 0 ? ` · ${gold.unmeasuredCalls} unmeasured` : "";
    dom.metaGold.title = `${formatGoldExact(gold.total, { estimated: gold.estimated })} — ${breakdown}${estSuffix}${unmeasuredSuffix}`;
    dom.metaGold.classList.remove("hidden");
  } else {
    dom.metaGold.classList.add("hidden");
  }

  dom.badgeCliLive.classList.toggle("hidden", !vm.live?.isLive);
  dom.badgeStaleLock.classList.toggle("hidden", !vm.live?.processLockStale);
  dom.badgeCheckoutLease.classList.toggle("hidden", !vm.live?.hasCheckoutLease);
  dom.badgeBardDraft.classList.toggle("hidden", !vm.hasBardDraft);
  if (vm.hasBardDraft) {
    dom.badgeBardDraft.textContent = `♫ BARD (${vm.bardLanguages.join(", ")})`;
  }

  if (enc.bodyExcerpt) {
    dom.issueBriefBody.textContent = enc.bodyExcerpt;
    dom.issueBriefDetails.classList.remove("hidden");
  } else {
    dom.issueBriefDetails.classList.add("hidden");
  }

  // Contextual Status Banner
  const banner = vm.statusBanner ?? { level: "info", title: vm.state, detail: "", cliHint: "" };
  dom.statusBanner.className = `banner banner-${banner.level}`;
  dom.statusBannerTitle.textContent = state.liveSnapshot.removed
    ? "Quest Directory Removed"
    : banner.title;
  dom.statusBannerDetail.textContent = state.liveSnapshot.removed
    ? "This quest directory was removed from disk. Select another quest from the roster."
    : banner.detail;

  const openCp = vm.checkpoints?.unresolvedCount ?? 0;
  if (vm.state === "AWAITING_SPEC_APPROVAL" && openCp > 0) {
    dom.checkpointCountPill.textContent = `Open checkpoints: ${openCp}`;
    dom.checkpointCountPill.classList.remove("hidden");
  } else {
    dom.checkpointCountPill.classList.add("hidden");
  }

  const hasSpec = state.liveSnapshot.artifacts.some((a) => a.relPath === "spec.md");
  const hasDesign = state.liveSnapshot.artifacts.some((a) => a.relPath === "design.md");
  dom.bannerPreviewSpecBtn.classList.toggle(
    "hidden",
    !(vm.state === "AWAITING_SPEC_APPROVAL" && hasSpec)
  );
  dom.bannerPreviewDesignBtn.classList.toggle(
    "hidden",
    !(vm.state === "AWAITING_SPEC_APPROVAL" && hasDesign)
  );

  if (banner.cliHint && !state.liveSnapshot.removed) {
    dom.bannerCopyCliBtn.textContent = `Copy: ${banner.cliHint}`;
    dom.bannerCopyCliBtn.dataset.cliHint = banner.cliHint;
    dom.bannerCopyCliBtn.classList.remove("hidden");
  } else {
    dom.bannerCopyCliBtn.classList.add("hidden");
  }
}

function renderStagePipeline(vm) {
  const pipeline = vm.stagePipeline;
  dom.stagePipeline.replaceChildren();
  dom.stageSummaryLabel.textContent =
    vm.interruptedState && (vm.state === "PAUSED_QUOTA" || vm.state === "BLOCKED_DM")
      ? `${vm.state} @ ${vm.interruptedState}`
      : vm.state;

  for (const stage of pipeline.stages) {
    const li = el("li", `stage-node stage-${stage.status}`);
    if (stage.status === "active" || stage.status === "paused" || stage.status === "blocked") {
      li.setAttribute("aria-current", "step");
    }
    const glyph = el("span", "stage-glyph", STAGE_GLYPHS[stage.status] ?? "○");
    glyph.setAttribute("aria-hidden", "true");
    const name = el("span", "stage-name", stage.label);
    const label = el("span", "stage-state-label", stage.status);
    li.append(glyph, name, label);
    dom.stagePipeline.appendChild(li);
  }
}

function renderArenaAndHud(vm) {
  const enc = vm.encounter;
  const hp = Math.max(0, Math.min(100, Number(enc.hpPercent) || 0));

  dom.arenaPanel.classList.toggle("replay-active", state.replay.active);
  dom.arenaModeLabel.textContent = state.replay.active
    ? `REPLAY ARENA (EVENT #${(vm.replayMeta?.index ?? 0) + 1}/${vm.replayMeta?.totalEvents ?? 0})`
    : "GUILD HALL ARENA";

  dom.hpLabel.textContent = enc.kind === "boss" ? "BOSS HP" : "MONSTER HP";
  dom.hpProgressbar.classList.toggle("boss-track", enc.kind === "boss");
  dom.hpProgressbar.setAttribute("aria-valuenow", String(hp));
  dom.hpBarFill.style.width = `${hp}%`;
  dom.hpPercentText.textContent = `${hp}%`;

  const activeNames = PARTY_ROLES.filter((r) => {
    const st = vm.party?.[r]?.status;
    return st === "active" || st === "retrying";
  }).map((r) => vm.party[r].name);
  const actorDesc = activeNames.length > 0 ? `${activeNames.join(" & ")} active` : `State ${vm.state}`;
  const sceneLabel = `Guild Hall Battle Arena: ${actorDesc} in ${vm.effectiveStage} stage against ${enc.kind} #${enc.issueNumber ?? "?"} at ${hp}% HP`;
  dom.battleCanvas.setAttribute("aria-label", sceneLabel);

  if (sceneLabel !== state.lastAnnouncedScene) {
    state.lastAnnouncedScene = sceneLabel;
    dom.arenaLiveAnnouncer.textContent = sceneLabel;
  }

  battleRenderer.render(vm, {
    isReplay: state.replay.active,
    reducedMotion: state.filters.reduceMotion,
    isRemoved: state.liveSnapshot.removed,
  });
}

function renderPartyAndBudgets(vm) {
  dom.partyGrid.replaceChildren();
  const activeLabels = [];
  const personasWithSpend = (vm.gold?.personas ?? []).filter((p) => p.totalTokens > 0).length;

  for (const role of PARTY_ROLES) {
    const member = vm.party?.[role];
    if (!member) continue;
    if (member.status === "active" || member.status === "retrying") {
      activeLabels.push(member.name);
    }

    const memberGold = member.gold ?? {
      totalTokens: 0,
      sharePct: 0,
      calls: 0,
      isBottleneck: false,
      estimated: false,
    };
    const showBottleneck = Boolean(
      role !== "gauntlet" &&
        memberGold.isBottleneck &&
        memberGold.totalTokens > 0 &&
        personasWithSpend >= 2
    );

    const card = el("div", `party-card party-status-${member.status}`);
    if (showBottleneck) {
      card.classList.add("party-card-bottleneck");
    }
    const top = el("div", "party-card-top");
    top.appendChild(el("span", "party-name", member.name));
    top.appendChild(el("span", "party-status", member.badge || member.status));

    const detail = el("div", "party-detail", member.detail || member.title);
    detail.title = member.detail || member.title;

    let goldRow;
    if (role === "gauntlet") {
      goldRow = el("div", "party-gold party-gold-muted");
      goldRow.appendChild(el("span", "", "0g (host)"));
      goldRow.title = "Deterministic host QA gate (0 LLM tokens)";
    } else if (memberGold.totalTokens > 0) {
      goldRow = el("div", "party-gold");
      const compactGold = formatGoldCompact(memberGold.totalTokens, {
        estimated: memberGold.estimated,
      });
      const pctText = `${memberGold.sharePct.toFixed(1)}%`;
      goldRow.appendChild(el("span", "", `${compactGold} ${pctText}`));
      const callWord = memberGold.calls === 1 ? "call" : "calls";
      goldRow.title = `${formatGoldExact(memberGold.totalTokens, { estimated: memberGold.estimated })} (${pctText}, ${memberGold.calls} ${callWord})${memberGold.estimated ? " · estimated" : ""}`;
      if (showBottleneck) {
        goldRow.appendChild(el("span", "badge badge-bottleneck", "TOP"));
      }
    } else if (member.status === "benched") {
      goldRow = el("div", "party-gold party-gold-muted");
      goldRow.appendChild(el("span", "", "—"));
    } else {
      goldRow = el("div", "party-gold party-gold-muted");
      goldRow.appendChild(el("span", "", "0g"));
    }

    card.append(top, detail, goldRow);
    dom.partyGrid.appendChild(card);
  }

  dom.activeActorLabel.textContent =
    activeLabels.length > 0 ? `Acting: ${activeLabels.join(", ")}` : vm.state;

  // Retry Budget Meters
  dom.retryMeters.replaceChildren();
  const meterKeys = ["spec", "illusionist", "artificerAttempts", "gauntlet", "paladin", "prRework"];
  for (const key of meterKeys) {
    const m = vm.retries?.[key];
    if (!m) continue;

    const row = el("div", "retry-row");
    row.appendChild(el("span", "retry-label", m.label));

    const pips = el("div", "retry-pips");
    pips.setAttribute("role", "progressbar");
    pips.setAttribute("aria-label", `${m.label} retries`);
    pips.setAttribute("aria-valuemin", "0");
    pips.setAttribute("aria-valuemax", String(m.totalLimit));
    pips.setAttribute("aria-valuenow", String(m.used));

    const pipCount = Math.min(20, Math.max(m.totalLimit, m.used));
    const exhausted = m.totalLimit > 0 && m.used >= m.totalLimit;
    for (let i = 0; i < pipCount; i += 1) {
      const pip = el("span", "retry-pip");
      if (i < m.used) {
        pip.classList.add(exhausted ? "retry-pip-exhausted" : "retry-pip-used");
      }
      if (i >= m.baseLimit) {
        pip.classList.add("retry-pip-bonus");
      }
      pips.appendChild(pip);
    }

    const count = el("span", "retry-count", `${m.used}/${m.totalLimit}`);
    if (m.granted > 0) {
      count.appendChild(el("span", "retry-dm-pill", `+${m.granted} DM`));
    }

    row.append(pips, count);
    dom.retryMeters.appendChild(row);
  }
}

const KNOWN_GOLD_ACCENT_PERSONAS = new Set([
  "sage",
  "goldfish",
  "illusionist",
  "artificer",
  "paladin",
  "bard",
]);

function renderGoldLedger(vm) {
  let focusedPersonaId = null;
  const activeEl = document.activeElement;
  if (
    activeEl &&
    dom.goldPersonaList.contains(activeEl) &&
    activeEl.tagName?.toUpperCase() === "SUMMARY" &&
    activeEl.dataset?.personaId
  ) {
    focusedPersonaId = activeEl.dataset.personaId;
  }

  dom.goldLedgerPanel.classList.toggle("replay-active", state.replay.active);
  dom.goldReplayBadge.classList.toggle("hidden", !state.replay.active);

  const gold = vm.gold ?? {
    total: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    calls: 0,
    estimated: false,
    unmeasuredCalls: 0,
    bottleneckPersona: null,
    bottleneckTask: null,
    personas: [],
  };

  if (gold.total > 0 || gold.calls > 0) {
    dom.goldTotalPill.textContent = formatGoldExact(gold.total, { estimated: gold.estimated });
    dom.goldTotalPill.classList.remove("hidden");

    const callWord = gold.calls === 1 ? "call" : "calls";
    if (gold.unmeasuredCalls > 0) {
      dom.goldCallsPill.textContent = `${gold.calls} ${callWord} · ${gold.unmeasuredCalls} unmeasured`;
      dom.goldCallsPill.className = "count-pill count-pill-amber";
      dom.goldCallsPill.title = `Adapter did not emit token usage on ${gold.unmeasuredCalls} invocation${gold.unmeasuredCalls === 1 ? "" : "s"}`;
    } else {
      dom.goldCallsPill.textContent = `${gold.calls} ${callWord}`;
      dom.goldCallsPill.className = "count-pill";
      dom.goldCallsPill.title = "";
    }
    dom.goldCallsPill.classList.remove("hidden");

    if (gold.total > 0) {
      const breakdown = formatGoldBreakdown(gold, { includeZero: true });
      dom.goldBreakdownStrip.textContent = `Breakdown: ${breakdown}${gold.estimated ? " · estimated" : ""}`;
      dom.goldBreakdownStrip.classList.remove("hidden");
    } else {
      dom.goldBreakdownStrip.classList.add("hidden");
    }
  } else {
    dom.goldTotalPill.classList.add("hidden");
    dom.goldCallsPill.classList.add("hidden");
    dom.goldBreakdownStrip.classList.add("hidden");
  }

  if (gold.total === 0 && gold.personas.length === 0) {
    dom.goldBottleneckCallout.classList.add("hidden");
    dom.goldPersonaList.replaceChildren();

    let emptyMsg;
    if (state.replay.active) {
      const evNum = (vm.replayMeta?.index ?? 0) + 1;
      emptyMsg = `0 gold spent at Event #${evNum} — step forward to watch Gold accumulate.`;
    } else if (gold.calls > 0) {
      emptyMsg = `${gold.calls} invocation(s) recorded without adapter token metrics.`;
    } else if (vm.state === "INIT" || vm.eventCount === 0) {
      emptyMsg = "No Gold spent yet — awaiting first LLM invocation.";
    } else {
      emptyMsg = "No token usage recorded for this quest (legacy quest or unmeasured adapter).";
    }
    dom.goldLedgerEmpty.replaceChildren(el("p", "", emptyMsg));
    dom.goldLedgerEmpty.classList.remove("hidden");
    return;
  }

  if (gold.total === 0 && gold.calls > 0) {
    dom.goldLedgerEmpty.replaceChildren(
      el("p", "", `${gold.calls} invocation(s) recorded without adapter token metrics.`)
    );
    dom.goldLedgerEmpty.classList.remove("hidden");
  } else {
    dom.goldLedgerEmpty.classList.add("hidden");
  }

  // Bottleneck callout
  const topPersona = gold.bottleneckPersona
    ? gold.personas.find((p) => p.id === gold.bottleneckPersona)
    : null;
  if (topPersona && gold.total > 0) {
    dom.goldBottleneckCallout.replaceChildren();
    dom.goldBottleneckCallout.appendChild(el("span", "gold-callout-tag", "! TOP BOTTLENECK:"));
    dom.goldBottleneckCallout.appendChild(
      el("strong", "gold-callout-persona", `${topPersona.name} (${topPersona.sharePct.toFixed(1)}%)`)
    );
    if (gold.bottleneckTask) {
      dom.goldBottleneckCallout.appendChild(el("span", "gold-callout-sep", "→"));
      dom.goldBottleneckCallout.appendChild(
        el(
          "strong",
          "gold-callout-task",
          `${gold.bottleneckTask.task} (${formatGoldExact(gold.bottleneckTask.totalTokens, { estimated: gold.estimated, suffix: "g" })})`
        )
      );
    }
    dom.goldBottleneckCallout.classList.remove("hidden");
  } else {
    dom.goldBottleneckCallout.classList.add("hidden");
  }

  // Persona accordion rows
  dom.goldPersonaList.replaceChildren();
  for (const persona of gold.personas) {
    const accentClass = KNOWN_GOLD_ACCENT_PERSONAS.has(persona.id)
      ? ` gold-persona-${persona.id}`
      : "";
    const details = el("details", `gold-persona-row${accentClass}`);
    details.dataset.personaId = persona.id;
    details.open = state.expandedGoldPersonas.has(persona.id);
    details.addEventListener("toggle", () => {
      if (details.open) {
        state.expandedGoldPersonas.add(persona.id);
      } else {
        state.expandedGoldPersonas.delete(persona.id);
      }
    });

    const summary = el("summary", "gold-persona-summary");
    summary.dataset.personaId = persona.id;

    const identity = el("span", "gold-persona-identity");
    const caret = el("span", "gold-caret", "▶");
    caret.setAttribute("aria-hidden", "true");
    const swatch = el("span", "gold-swatch");
    swatch.setAttribute("aria-hidden", "true");
    identity.append(caret, swatch, el("span", "gold-persona-name", persona.name));
    if (persona.isBottleneck && persona.totalTokens > 0) {
      identity.appendChild(el("span", "badge badge-bottleneck", "TOP"));
    }

    const exactGoldLabel = formatGoldExact(persona.totalTokens, { estimated: persona.estimated });
    const pctVal = Math.max(0, Math.min(100, Number(persona.sharePct) || 0));
    const barTrack = el("div", "gold-bar-track");
    barTrack.setAttribute("role", "progressbar");
    barTrack.setAttribute("aria-label", `${persona.name} share of quest Gold`);
    barTrack.setAttribute("aria-valuemin", "0");
    barTrack.setAttribute("aria-valuemax", "100");
    barTrack.setAttribute("aria-valuenow", String(pctVal));
    barTrack.setAttribute("aria-valuetext", `${pctVal.toFixed(1)}% (${exactGoldLabel})`);
    const barFill = el(
      "div",
      persona.totalTokens > 0 ? "gold-bar-fill" : "gold-bar-fill gold-bar-fill-zero"
    );
    barFill.style.width = `${persona.totalTokens > 0 ? pctVal : 0}%`;
    barTrack.appendChild(barFill);

    const metrics = el("span", "gold-persona-metrics");
    metrics.appendChild(
      el("span", "gold-amount", formatGoldExact(persona.totalTokens, { estimated: persona.estimated, suffix: "g" }))
    );
    metrics.appendChild(el("span", "gold-share", `${pctVal.toFixed(1)}%`));
    const pCallWord = persona.calls === 1 ? "call" : "calls";
    metrics.appendChild(el("span", "gold-calls", `${persona.calls} ${pCallWord}`));

    summary.append(identity, barTrack, metrics);
    details.appendChild(summary);

    const taskPanel = el("div", "gold-task-panel");
    const compParts = [formatGoldBreakdown(persona, { includeZero: true })];
    if (persona.estimated) compParts.push("estimated");
    if (persona.unmeasuredCalls > 0) compParts.push(`${persona.unmeasuredCalls} unmeasured`);
    taskPanel.appendChild(el("div", "gold-task-components", compParts.filter(Boolean).join(" · ")));

    const taskList = el("div", "gold-task-list");
    for (const t of persona.tasks ?? []) {
      const taskRow = el("div", "gold-task-row");
      const taskNameEl = el("span", "gold-task-name", t.task);
      const taskBreakdown = formatGoldBreakdown(t, { includeZero: true });
      taskNameEl.title = `${t.task} — ${taskBreakdown}${t.estimated ? " · estimated" : ""}`;

      const tPct = Math.max(0, Math.min(100, Number(t.sharePct) || 0));
      const miniTrack = el("div", "gold-bar-track gold-bar-track-sm");
      miniTrack.setAttribute("aria-hidden", "true");
      const miniFill = el(
        "div",
        t.totalTokens > 0 ? "gold-bar-fill" : "gold-bar-fill gold-bar-fill-zero"
      );
      miniFill.style.width = `${t.totalTokens > 0 ? tPct : 0}%`;
      miniTrack.appendChild(miniFill);

      const tMetrics = el("span", "gold-task-metrics");
      tMetrics.appendChild(
        el("span", "gold-task-amount", formatGoldExact(t.totalTokens, { estimated: t.estimated, suffix: "g" }))
      );
      tMetrics.appendChild(el("span", "gold-task-share", `${tPct.toFixed(1)}%`));
      tMetrics.appendChild(el("span", "gold-task-calls", `${t.calls}c`));
      if (Number.isFinite(t.durationMs) && t.durationMs > 0) {
        tMetrics.appendChild(el("span", "gold-task-duration", formatDurationMs(t.durationMs)));
      }

      taskRow.append(taskNameEl, miniTrack, tMetrics);
      taskList.appendChild(taskRow);
    }

    taskPanel.appendChild(taskList);
    details.appendChild(taskPanel);
    dom.goldPersonaList.appendChild(details);
  }

  if (focusedPersonaId) {
    const summaries = dom.goldPersonaList.querySelectorAll("summary[data-persona-id]");
    for (const node of summaries) {
      if (node.dataset.personaId === focusedPersonaId && typeof node.focus === "function") {
        node.focus({ preventScroll: true });
        break;
      }
    }
  }
}

function matchesChronicleFilter(ev, filterVal) {
  if (!filterVal) return true;
  const actor = formatChronicleText(ev.actor).toLowerCase();
  const type = formatChronicleText(ev.eventType).toLowerCase();
  if (filterVal === "sage") return actor.includes("sage") || type.includes("spec");
  if (filterVal === "goldfish") return actor.includes("goldfish") || type.includes("goldfish");
  if (filterVal === "illusionist") return actor.includes("illusionist") || type.includes("illusionist");
  if (filterVal === "artificer") return actor.includes("artificer") || type.includes("attempt");
  if (filterVal === "gauntlet") return actor.includes("gauntlet") || type.includes("gauntlet");
  if (filterVal === "paladin") return actor.includes("paladin") || type.includes("paladin");
  if (filterVal === "bard") return actor.includes("bard") || type.includes("bard");
  if (filterVal === "pr") return type.startsWith("pr_") || type.startsWith("quest_");
  return true;
}

function renderChronicle() {
  const allEvents = getOrderedEvents();
  dom.chronicleCount.textContent = String(allEvents.length);
  dom.tabChronicleCount.textContent = String(allEvents.length);
  dom.replayToggleBtn.disabled = allEvents.length === 0;

  const filtered = allEvents.filter((ev) => matchesChronicleFilter(ev, state.filters.chronicle));
  dom.chronicleEmpty.classList.toggle("hidden", filtered.length > 0);
  dom.chronicleList.replaceChildren();

  const replaySeq =
    state.replay.active && allEvents[state.replay.index]
      ? allEvents[state.replay.index].seq
      : null;

  for (let i = 0; i < filtered.length; i += 1) {
    const ev = filtered[i];
    const allIdx = allEvents.findIndex((item) => item.seq === ev.seq);
    const li = el("li", "chronicle-row");
    if (replaySeq !== null && ev.seq === replaySeq) {
      li.classList.add("replay-current");
    }

    const top = el("div", "chronicle-row-top");
    const left = el("div", "chronicle-row-left");
    left.appendChild(el("span", "event-seq", `#${ev.seq ?? i + 1}`));
    left.appendChild(el("span", "muted-mono", formatShortTime(ev.ts)));
    const eventTypeText = formatChronicleText(ev.eventType) || "event";
    const typePillClass =
      eventTypeText === "invocation_failed"
        ? "event-type-pill event-type-pill-fail"
        : "event-type-pill";
    left.appendChild(el("span", typePillClass, eventTypeText));
    const actorText = formatChronicleText(ev.actor);
    if (actorText) {
      left.appendChild(el("span", "muted-mono", actorText));
    }
    if (Number.isFinite(ev.durationMs)) {
      left.appendChild(el("span", "muted-mono", formatDurationMs(ev.durationMs)));
    }
    const evUsage = normalizeEventUsage(ev.usage);
    if (evUsage && evUsage.totalTokens > 0) {
      const goldPill = el(
        "span",
        "event-gold-pill",
        formatGoldExact(evUsage.totalTokens, { estimated: evUsage.estimated, suffix: "g" })
      );
      const breakdown = formatGoldBreakdown(evUsage, { includeZero: true });
      goldPill.title = `${formatGoldExact(evUsage.totalTokens, { estimated: evUsage.estimated })} — ${breakdown}${evUsage.estimated ? " · estimated" : ""}`;
      left.appendChild(goldPill);
    }
    const commitSha = resolveEventCommitSha(ev);
    if (commitSha) {
      left.appendChild(el("span", "muted-mono", `sha ${commitSha.slice(0, 7)}`));
    }

    const replayAtBtn = el("button", "btn btn-sm btn-ghost", "Replay here");
    replayAtBtn.type = "button";
    replayAtBtn.addEventListener("click", () => {
      enterReplayMode(allIdx >= 0 ? allIdx : 0);
    });

    top.append(left, replayAtBtn);
    li.appendChild(top);

    const summaryText = formatChronicleText(ev.summary);
    if (summaryText) {
      li.appendChild(el("p", "event-summary", summaryText));
    }

    const normalizedRefs = normalizeArtifactRefs(ev.artifactRefs);
    if (normalizedRefs.length > 0) {
      const refsRow = el("div", "event-refs");
      for (const ref of normalizedRefs) {
        if (ref.previewable && ref.path) {
          const refBtn = el("button", "ref-chip", ref.label);
          refBtn.type = "button";
          refBtn.title = ref.tooltip;
          refBtn.setAttribute("aria-label", `Preview ${ref.label}`);
          refBtn.addEventListener("click", (e) =>
            openArtifactPreview(ref.path, null, e.currentTarget)
          );
          refsRow.appendChild(refBtn);
        } else {
          const inert = el("span", "ref-chip-inert", ref.label);
          inert.title = ref.tooltip;
          refsRow.appendChild(inert);
        }
      }
      li.appendChild(refsRow);
    }

    dom.chronicleList.appendChild(li);
  }

  if (state.filters.followTail && !state.replay.active) {
    dom.chronicleList.scrollTop = dom.chronicleList.scrollHeight;
  }
}

function renderArtifacts() {
  const artifacts = state.liveSnapshot.artifacts ?? [];
  dom.artifactsCount.textContent = String(artifacts.length);
  dom.tabArtifactsCount.textContent = String(artifacts.length);
  dom.artifactsEmpty.classList.toggle("hidden", artifacts.length > 0);
  dom.artifactsGroups.replaceChildren();

  for (const cat of ARTIFACT_CATEGORIES) {
    const groupItems = artifacts.filter((a) => a.category === cat.id);
    if (groupItems.length === 0) continue;

    const section = el("div", "artifact-group");
    section.appendChild(el("h3", "artifact-group-title", cat.title));
    const list = el("div", "artifact-group-list");

    for (const item of groupItems) {
      const card = el("div", "artifact-card");
      const info = el("div", "artifact-card-info");
      info.appendChild(el("div", "artifact-card-label", item.label || item.relPath));

      const metaRow = el("div", "artifact-card-meta");
      metaRow.appendChild(el("span", "", item.relPath));
      if (Number.isFinite(item.sizeBytes)) {
        metaRow.appendChild(el("span", "", formatBytes(item.sizeBytes)));
      }
      if (item.category === "gauntlet" && item.meta?.verdict) {
        const passedCount = (item.meta.commands ?? []).filter((c) => c.passed).length;
        const totalCount = (item.meta.commands ?? []).length;
        const pill = el(
          "span",
          `badge ${item.meta.verdict === "PASS" ? "badge-pass" : "badge-fail"}`,
          `${item.meta.verdict}${totalCount > 0 ? ` ${passedCount}/${totalCount}` : ""}`
        );
        metaRow.appendChild(pill);
      } else if (item.category === "paladin" && item.meta?.verdict) {
        const pill = el(
          "span",
          `badge ${item.meta.verdict === "APPROVE" ? "badge-pass" : "badge-fail"}`,
          `Attempt #${item.meta.attempt} · ${item.meta.verdict}`
        );
        metaRow.appendChild(pill);
      } else if (
        (item.relPath === "spec.md" || item.relPath === "design.md") &&
        Array.isArray(item.meta?.unresolvedCheckpoints) &&
        item.meta.unresolvedCheckpoints.length > 0
      ) {
        metaRow.appendChild(
          el("span", "badge badge-amber", `${item.meta.unresolvedCheckpoints.length} open`)
        );
      }
      info.appendChild(metaRow);

      const actions = el("div", "artifact-card-actions");
      const previewBtn = el("button", "btn btn-sm", "Preview");
      previewBtn.type = "button";
      previewBtn.addEventListener("click", (e) =>
        openArtifactPreview(item.relPath, item.absPath, e.currentTarget)
      );

      const copyBtn = el("button", "btn btn-sm btn-ghost", "Copy Path");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () =>
        copyText(item.absPath || item.relPath, `Copied path: ${item.relPath}`)
      );

      actions.append(previewBtn, copyBtn);
      card.append(info, actions);
      list.appendChild(card);
    }

    section.appendChild(list);
    dom.artifactsGroups.appendChild(section);
  }
}

function renderReplayTransport() {
  const active = state.replay.active;
  dom.replayTransport.classList.toggle("hidden", !active);
  dom.replayToggleBtn.textContent = active ? "✕ Exit Replay" : "▶ Replay Battle";

  if (!active) return;

  const events = getOrderedEvents();
  const total = events.length;
  const idx = Math.max(0, Math.min(state.replay.index, Math.max(0, total - 1)));
  const current = events[idx];

  dom.replayStatusText.textContent = current
    ? `Event #${idx + 1} / ${total} · ${formatChronicleText(current.eventType) || "event"} (${formatShortTime(current.ts)})`
    : `Event 0 / 0`;

  dom.replayScrubber.min = "0";
  dom.replayScrubber.max = String(Math.max(0, total - 1));
  dom.replayScrubber.value = String(idx);
  dom.replayPlayBtn.textContent = state.replay.playing ? "❚❚ Pause" : "▶ Play";
  dom.replayFirstBtn.disabled = idx <= 0;
  dom.replayPrevBtn.disabled = idx <= 0;
  dom.replayNextBtn.disabled = idx >= total - 1;
  dom.replayLastBtn.disabled = idx >= total - 1;

  for (const btn of dom.speedBtns) {
    const spd = Number(btn.dataset.speed);
    btn.classList.toggle("speed-active", spd === state.replay.speed);
  }
}

function renderWorkspace() {
  const vm = getDisplayedViewModel();
  if (!vm) {
    dom.activeQuestView.classList.add("hidden");
    renderEmptyTavern(state.catalogLoaded && state.questsCatalog.length === 0);
    return;
  }

  renderEmptyTavern(false);
  dom.activeQuestView.classList.remove("hidden");
  renderEncounterAndBanner(vm);
  renderStagePipeline(vm);
  renderReplayTransport();
  renderArenaAndHud(vm);
  renderPartyAndBudgets(vm);
  renderGoldLedger(vm);
  renderChronicle();
  renderArtifacts();
}

// Replay Mode controllers
function stopReplayTimer() {
  if (state.replay.timerId) {
    clearInterval(state.replay.timerId);
    state.replay.timerId = null;
  }
  state.replay.playing = false;
}

function startReplayTimer() {
  stopReplayTimer();
  const events = getOrderedEvents();
  if (events.length === 0) return;
  if (state.replay.index >= events.length - 1) {
    state.replay.index = 0;
  }
  state.replay.playing = true;
  const intervalMs = Math.max(180, Math.round(900 / state.replay.speed));
  state.replay.timerId = setInterval(() => {
    const currentEvents = getOrderedEvents();
    if (state.replay.index >= currentEvents.length - 1) {
      stopReplayTimer();
      renderWorkspace();
      return;
    }
    state.replay.index += 1;
    renderWorkspace();
  }, intervalMs);
  renderWorkspace();
}

function enterReplayMode(startIndex = 0) {
  const events = getOrderedEvents();
  if (events.length === 0) return;
  stopReplayTimer();
  state.replay.active = true;
  state.replay.index = Math.max(0, Math.min(startIndex, events.length - 1));
  renderWorkspace();
}

function exitReplayMode() {
  if (!state.replay.active) return;
  stopReplayTimer();
  state.replay.active = false;
  renderWorkspace();
}

function setReplaySpeed(speed) {
  state.replay.speed = speed;
  if (state.replay.active && state.replay.playing) {
    startReplayTimer();
  } else {
    renderReplayTransport();
  }
}

// Artifact Preview Drawer
function renderStructuredReport(relPath, parsedJson) {
  dom.drawerStructured.replaceChildren();
  if (!parsedJson || typeof parsedJson !== "object") {
    return false;
  }

  // Gauntlet report table
  if (/^artifacts\/gauntlet-report-(\d+)\.json$/i.test(relPath)) {
    const summaryRow = el("div", "encounter-meta-row");
    summaryRow.appendChild(
      el(
        "span",
        `badge ${parsedJson.verdict === "PASS" ? "badge-pass" : "badge-fail"}`,
        `Verdict: ${parsedJson.verdict ?? "UNKNOWN"}`
      )
    );
    summaryRow.appendChild(el("span", "meta-chip", `Attempt #${parsedJson.attempt ?? "?"}`));
    if (parsedJson.preflightOk !== undefined) {
      summaryRow.appendChild(
        el("span", "meta-chip", `Preflight: ${parsedJson.preflightOk ? "OK" : "FAIL"}`)
      );
    }
    dom.drawerStructured.appendChild(summaryRow);

    if (Array.isArray(parsedJson.commands) && parsedJson.commands.length > 0) {
      const table = el("table", "report-table");
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      for (const h of ["Command", "Req", "Result", "Exit", "Duration"]) {
        headRow.appendChild(el("th", "", h));
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const cmd of parsedJson.commands) {
        const tr = document.createElement("tr");
        tr.appendChild(el("td", "", cmd.name ?? ""));
        tr.appendChild(el("td", "", cmd.required ? "Yes" : "Opt"));
        const resTd = document.createElement("td");
        resTd.appendChild(
          el("span", `badge ${cmd.passed ? "badge-pass" : "badge-fail"}`, cmd.passed ? "PASS" : "FAIL")
        );
        tr.appendChild(resTd);
        tr.appendChild(el("td", "", cmd.exitCode ?? "—"));
        tr.appendChild(el("td", "", formatDurationMs(cmd.durationMs)));
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      dom.drawerStructured.appendChild(table);
    }

    return true;
  }

  // Paladin review report
  const revMatch = relPath.match(/^artifacts\/review-report-(\d+)\.json$/i);
  if (revMatch) {
    const attemptNum = Number(revMatch[1]);
    const findings = Array.isArray(parsedJson.findings) ? parsedJson.findings : [];
    const counts = { blocker: 0, major: 0, nit: 0 };
    for (const f of findings) {
      if (f?.severity === "blocker") counts.blocker += 1;
      else if (f?.severity === "major") counts.major += 1;
      else if (f?.severity === "nit") counts.nit += 1;
    }

    const summaryRow = el("div", "encounter-meta-row");
    summaryRow.appendChild(
      el(
        "span",
        `badge ${parsedJson.verdict === "APPROVE" ? "badge-pass" : "badge-fail"}`,
        parsedJson.verdict ?? "REVIEW"
      )
    );
    summaryRow.appendChild(el("span", "meta-chip", `Attempt #${attemptNum}`));
    summaryRow.appendChild(
      el(
        "span",
        "meta-chip",
        `${counts.blocker} blocker · ${counts.major} major · ${counts.nit} nit`
      )
    );
    dom.drawerStructured.appendChild(summaryRow);

    if (parsedJson.summary) {
      dom.drawerStructured.appendChild(el("p", "event-summary", parsedJson.summary));
    }

    if (findings.length > 0) {
      dom.drawerStructured.appendChild(el("h3", "artifact-group-title", `Findings (${findings.length})`));
      for (const f of findings) {
        const card = el("div", "finding-card");
        const header = el("div", "chronicle-row-left");
        header.appendChild(
          el(
            "span",
            `badge ${f.severity === "blocker" ? "badge-fail" : f.severity === "major" ? "badge-amber" : "badge-monster"}`,
            String(f.severity || "nit").toUpperCase()
          )
        );
        const loc = f.line ? `${f.file}:${f.line}` : f.file || "";
        header.appendChild(el("span", "mono-text", loc));
        card.appendChild(header);
        if (f.issue) card.appendChild(el("p", "event-summary", `Issue: ${f.issue}`));
        if (f.fix) card.appendChild(el("p", "banner-detail", `Fix: ${f.fix}`));
        dom.drawerStructured.appendChild(card);
      }
    }

    return true;
  }

  return false;
}

function syncDrawerViewMode() {
  if (state.drawer.mode === "markdown") {
    dom.artifactDrawer.classList.add("drawer-wide");
    dom.drawerStructured.classList.add("hidden");
    dom.drawerRawToggleRow.classList.remove("hidden");
    dom.drawerMarkdown.classList.toggle("hidden", state.drawer.showRaw);
    dom.drawerCodeWrap.classList.toggle("hidden", !state.drawer.showRaw);
    dom.drawerRawToggleBtn.textContent = state.drawer.showRaw
      ? "Show Rendered Markdown"
      : "Show Raw Markdown";
    dom.drawerRawToggleBtn.setAttribute("aria-pressed", String(state.drawer.showRaw));
    return;
  }

  if (state.drawer.mode === "structured") {
    dom.artifactDrawer.classList.remove("drawer-wide");
    dom.drawerStructured.classList.remove("hidden");
    dom.drawerRawToggleRow.classList.remove("hidden");
    dom.drawerMarkdown.classList.add("hidden");
    dom.drawerCodeWrap.classList.toggle("hidden", !state.drawer.showRaw);
    dom.drawerRawToggleBtn.textContent = state.drawer.showRaw
      ? "Hide Raw Redacted JSON"
      : "Show Raw Redacted JSON";
    dom.drawerRawToggleBtn.setAttribute("aria-pressed", String(state.drawer.showRaw));
    return;
  }

  dom.artifactDrawer.classList.remove("drawer-wide");
  dom.drawerStructured.classList.add("hidden");
  dom.drawerRawToggleRow.classList.add("hidden");
  dom.drawerMarkdown.classList.add("hidden");
  dom.drawerCodeWrap.classList.remove("hidden");
}

async function openArtifactPreview(relPath, absPath = null, triggerEl = null) {
  if (!state.selectedQuest?.questId) return;

  const reqId = ++state.drawer.requestSeq;
  state.drawer.relPath = relPath;
  state.drawer.absPath =
    absPath ||
    state.liveSnapshot.artifacts.find((a) => a.relPath === relPath)?.absPath ||
    relPath;
  state.drawer.data = null;
  state.drawer.mode = "raw";
  state.drawer.showRaw = false;
  state.drawer.triggerEl = triggerEl || document.activeElement;

  dom.drawerTitle.textContent = relPath;
  dom.drawerSubtitle.textContent = state.drawer.absPath;
  dom.drawerTruncatedBanner.classList.add("hidden");
  dom.drawerError.classList.add("hidden");
  dom.drawerStructured.replaceChildren();
  dom.drawerMarkdown.replaceChildren();
  dom.drawerStructured.classList.add("hidden");
  dom.drawerMarkdown.classList.add("hidden");
  dom.drawerRawToggleRow.classList.add("hidden");
  dom.drawerCodeWrap.classList.add("hidden");
  dom.artifactDrawer.classList.remove("drawer-wide");
  dom.drawerLoading.classList.remove("hidden");

  if (!dom.artifactDrawer.open) {
    dom.artifactDrawer.showModal();
  }
  if (dom.drawerInner) {
    dom.drawerInner.scrollTop = 0;
  }

  const params = new URLSearchParams({ path: relPath });
  if (state.selectedQuest.repoSlug) {
    params.set("repo", state.selectedQuest.repoSlug);
  }
  const url = `/api/quests/${encodeURIComponent(state.selectedQuest.questId)}/artifact?${params.toString()}`;

  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    const body = await res.json().catch(() => ({}));
    if (reqId !== state.drawer.requestSeq || !dom.artifactDrawer.open) {
      return;
    }

    dom.drawerLoading.classList.add("hidden");

    if (!res.ok) {
      dom.drawerErrorTitle.textContent =
        res.status === 403
          ? "Access Denied (HTTP 403)"
          : res.status === 404
            ? "Artifact Not Found (HTTP 404)"
            : `Preview Error (HTTP ${res.status})`;
      dom.drawerErrorDetail.textContent =
        res.status === 403
          ? "Access denied: this path is outside the read-only artifact allowlist."
          : body.error || "Unable to load artifact preview.";
      dom.drawerError.classList.remove("hidden");
      return;
    }

    state.drawer.data = body;
    dom.drawerSubtitle.textContent = `${state.drawer.absPath} · ${formatBytes(body.totalBytes)}`;

    if (body.truncated) {
      dom.drawerTruncatedDetail.textContent = `Showing first 256 KB of ${formatBytes(body.totalBytes)}. Use Copy Local Path to inspect the full file locally.`;
      dom.drawerTruncatedBanner.classList.remove("hidden");
    }

    const content = body.content ?? "";
    dom.drawerCode.textContent = content;

    if (renderStructuredReport(relPath, body.parsedJson)) {
      state.drawer.mode = "structured";
    } else if (isMarkdownArtifact(relPath, body.contentType)) {
      const frag = renderMarkdownToFragment(content, document);
      if (frag.childNodes.length === 0) {
        dom.drawerMarkdown.appendChild(el("p", "md-empty", "Empty Markdown file."));
      } else {
        dom.drawerMarkdown.appendChild(frag);
      }
      state.drawer.mode = "markdown";
    } else {
      state.drawer.mode = "raw";
    }

    syncDrawerViewMode();
  } catch (err) {
    if (reqId !== state.drawer.requestSeq || !dom.artifactDrawer.open) {
      return;
    }
    dom.drawerLoading.classList.add("hidden");
    dom.drawerErrorTitle.textContent = "Network Error";
    dom.drawerErrorDetail.textContent = err?.message || "Failed to fetch artifact preview.";
    dom.drawerError.classList.remove("hidden");
  }
}

function closeArtifactDrawer() {
  state.drawer.requestSeq += 1;
  dom.artifactDrawer.classList.remove("drawer-wide");
  if (dom.artifactDrawer.open) {
    dom.artifactDrawer.close();
  }
  if (state.drawer.triggerEl && typeof state.drawer.triggerEl.focus === "function") {
    state.drawer.triggerEl.focus();
  }
}

// Mobile sidebar drawer
function openMobileSidebar() {
  dom.sidebar.classList.add("sidebar-open");
  dom.sidebarBackdrop.classList.remove("hidden");
  dom.mobileRosterBtn.setAttribute("aria-expanded", "true");
}

function closeMobileSidebar() {
  dom.sidebar.classList.remove("sidebar-open");
  dom.sidebarBackdrop.classList.add("hidden");
  dom.mobileRosterBtn.setAttribute("aria-expanded", "false");
}

function setActiveTab(tab) {
  state.filters.activeTab = tab;
  dom.lowerSplit.dataset.activeTab = tab;
  const isChronicle = tab === "chronicle";
  dom.tabBtnChronicle.classList.toggle("tab-active", isChronicle);
  dom.tabBtnChronicle.setAttribute("aria-selected", String(isChronicle));
  dom.tabBtnArtifacts.classList.toggle("tab-active", !isChronicle);
  dom.tabBtnArtifacts.setAttribute("aria-selected", String(!isChronicle));
}

// SSE Stream & Quest Selection
function closeEventSource() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

function selectQuest(next) {
  exitReplayMode();
  clearWorkspaceError();
  state.selectedQuest = next ? { questId: next.questId, repoSlug: next.repoSlug || null } : null;
  state.liveSnapshot = { viewModel: null, artifacts: [], lastSeq: 0, removed: false };
  state.eventsBySeq.clear();
  state.expandedGoldPersonas.clear();
  syncUrlWithSelectedQuest();
  renderQuestRoster();
  connectStream();
}

function chooseDefaultQuest(quests) {
  if (!quests || quests.length === 0) return null;
  const live = quests.find((q) => q.isLive);
  const chosen = live || quests[0];
  return { questId: chosen.questId, repoSlug: chosen.repoSlug };
}

async function probeSelectedQuestError(questId, repoSlug) {
  const params = new URLSearchParams();
  if (repoSlug) params.set("repo", repoSlug);
  const qs = params.toString() ? `?${params.toString()}` : "";
  try {
    const res = await fetch(`/api/quests/${encodeURIComponent(questId)}${qs}`);
    if (res.ok) return false;
    const body = await res.json().catch(() => ({}));

    if (res.status === 409 && Array.isArray(body.matches)) {
      showWorkspaceError(
        `Ambiguous Quest ID "${questId}" (HTTP 409)`,
        "This quest ID exists in multiple repositories. Choose the target repository:",
        body.matches.map((repo) => ({
          label: `Open ${repo}`,
          onClick: () => selectQuest({ questId, repoSlug: repo }),
        }))
      );
      return true;
    }

    if (res.status === 400 || res.status === 404) {
      showWorkspaceError(
        res.status === 400 ? "Invalid Quest Identifier (HTTP 400)" : "Quest Not Found (HTTP 404)",
        body.error || "The requested quest could not be loaded.",
        [
          {
            label: "Return to Latest Quest",
            onClick: () => {
              state.pinnedFromUrl = false;
              const fallback = chooseDefaultQuest(state.questsCatalog);
              selectQuest(fallback);
            },
          },
        ]
      );
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function connectStream() {
  closeEventSource();
  state.sseErrorCount = 0;
  setConnectionStatus("connecting");

  const params = new URLSearchParams();
  if (state.selectedQuest?.questId) {
    params.set("questId", state.selectedQuest.questId);
    if (state.selectedQuest.repoSlug) {
      params.set("repo", state.selectedQuest.repoSlug);
    }
  }

  const streamUrl = params.toString() ? `/api/stream?${params.toString()}` : "/api/stream";
  const es = new EventSource(streamUrl);
  eventSource = es;

  es.onopen = () => {
    state.sseErrorCount = 0;
    setConnectionStatus("live");
  };

  es.onerror = async () => {
    state.sseErrorCount += 1;
    if (state.selectedQuest?.questId && state.sseErrorCount === 1 && !state.liveSnapshot.viewModel) {
      const handledHttpError = await probeSelectedQuestError(
        state.selectedQuest.questId,
        state.selectedQuest.repoSlug
      );
      if (handledHttpError) {
        closeEventSource();
        // Reconnect global catalog stream so sidebar stays live
        state.selectedQuest = null;
        connectStream();
        return;
      }
    }

    if (es.readyState === EventSource.CLOSED || state.sseErrorCount >= 4) {
      setConnectionStatus("offline");
    } else {
      setConnectionStatus("reconnecting");
    }
  };

  es.addEventListener("quest_list", (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    const quests = Array.isArray(payload?.quests) ? payload.quests : [];
    state.catalogLoaded = true;
    state.questsCatalog = quests;
    renderQuestRoster();

    if (!state.selectedQuest && quests.length > 0) {
      const def = chooseDefaultQuest(quests);
      if (def) {
        selectQuest(def);
        return;
      }
    }

    if (
      state.filters.autoFollow &&
      !state.replay.active &&
      !state.pinnedFromUrl &&
      quests.length > 0
    ) {
      const liveQuest = quests.find((q) => q.isLive);
      if (
        liveQuest &&
        (liveQuest.questId !== state.selectedQuest?.questId ||
          liveQuest.repoSlug !== state.selectedQuest?.repoSlug)
      ) {
        showToast(`Auto-following live quest: ${liveQuest.repoSlug} #${liveQuest.issueNumber ?? ""}`);
        selectQuest({ questId: liveQuest.questId, repoSlug: liveQuest.repoSlug });
        return;
      }
    }

    if (quests.length === 0 && !state.selectedQuest) {
      renderWorkspace();
    }
  });

  es.addEventListener("snapshot", (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    clearWorkspaceError();
    state.liveSnapshot.viewModel = payload.viewModel ?? null;
    state.liveSnapshot.artifacts = Array.isArray(payload.artifacts) ? payload.artifacts : [];
    state.liveSnapshot.lastSeq = payload.lastSeq ?? 0;
    state.liveSnapshot.removed = false;

    if (!payload.incremental && Array.isArray(payload.events)) {
      state.eventsBySeq.clear();
      for (const ev of payload.events) {
        if (Number.isInteger(ev?.seq)) {
          state.eventsBySeq.set(ev.seq, ev);
        }
      }
    }
    renderWorkspace();
  });

  es.addEventListener("state", (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload?.viewModel) {
      state.liveSnapshot.viewModel = payload.viewModel;
      renderWorkspace();
    }
  });

  es.addEventListener("chronicle", (event) => {
    let ev;
    try {
      ev = JSON.parse(event.data);
    } catch {
      return;
    }
    if (ev && Number.isInteger(ev.seq)) {
      // Idempotent deduplication across reconnects
      state.eventsBySeq.set(ev.seq, ev);
      if (ev.seq > state.liveSnapshot.lastSeq) {
        state.liveSnapshot.lastSeq = ev.seq;
      }
      renderWorkspace();
    }
  });

  es.addEventListener("artifacts", (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (Array.isArray(payload?.artifacts)) {
      state.liveSnapshot.artifacts = payload.artifacts;
      renderWorkspace();
    }
  });

  es.addEventListener("reset", (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    state.eventsBySeq.clear();
    if (Array.isArray(payload?.events)) {
      for (const ev of payload.events) {
        if (Number.isInteger(ev?.seq)) {
          state.eventsBySeq.set(ev.seq, ev);
        }
      }
    }
    state.liveSnapshot.viewModel = payload?.viewModel ?? state.liveSnapshot.viewModel;
    state.liveSnapshot.artifacts = Array.isArray(payload?.artifacts)
      ? payload.artifacts
      : state.liveSnapshot.artifacts;
    state.liveSnapshot.lastSeq = payload?.lastSeq ?? 0;
    showToast("Chronicle refreshed after truncation");
    renderWorkspace();
  });

  es.addEventListener("removed", () => {
    state.liveSnapshot.removed = true;
    showToast("Active quest directory was removed from disk");
    renderWorkspace();
  });
}

// Event Listeners & Keyboard Shortcuts
function bindControls() {
  dom.mobileRosterBtn.addEventListener("click", openMobileSidebar);
  dom.closeSidebarBtn.addEventListener("click", closeMobileSidebar);
  dom.sidebarBackdrop.addEventListener("click", closeMobileSidebar);

  dom.retryConnectionBtn.addEventListener("click", () => connectStream());

  dom.autoFollowBtn.addEventListener("click", () => {
    state.filters.autoFollow = !state.filters.autoFollow;
    writeBoolPref("guild_observer_autofollow", state.filters.autoFollow);
    updateToggleButtons();
  });

  dom.reduceMotionBtn.addEventListener("click", () => {
    state.filters.reduceMotion = !state.filters.reduceMotion;
    writeBoolPref("guild_observer_reduce_motion", state.filters.reduceMotion);
    updateToggleButtons();
    renderWorkspace();
  });

  dom.shortcutsBtn.addEventListener("click", () => {
    if (dom.shortcutsModal.open) {
      dom.shortcutsModal.close();
    } else {
      dom.shortcutsModal.showModal();
    }
  });
  dom.shortcutsCloseBtn.addEventListener("click", () => dom.shortcutsModal.close());

  dom.repoFilter.addEventListener("change", () => {
    state.filters.repo = dom.repoFilter.value;
    renderQuestRoster();
  });

  for (const chip of dom.statusChips) {
    chip.addEventListener("click", () => {
      state.filters.status = chip.dataset.statusFilter || "all";
      for (const c of dom.statusChips) {
        const active = c === chip;
        c.classList.toggle("chip-active", active);
        c.setAttribute("aria-pressed", String(active));
      }
      renderQuestRoster();
    });
  }

  dom.resetFiltersBtn.addEventListener("click", () => {
    state.filters.repo = "";
    state.filters.status = "all";
    dom.repoFilter.value = "";
    for (const c of dom.statusChips) {
      const active = c.dataset.statusFilter === "all";
      c.classList.toggle("chip-active", active);
      c.setAttribute("aria-pressed", String(active));
    }
    renderQuestRoster();
  });

  dom.copyEmptyCliBtn.addEventListener("click", () =>
    copyText("guild quest start", "Copied: guild quest start")
  );

  dom.bannerPreviewSpecBtn.addEventListener("click", (e) =>
    openArtifactPreview("spec.md", null, e.currentTarget)
  );
  dom.bannerPreviewDesignBtn.addEventListener("click", (e) =>
    openArtifactPreview("design.md", null, e.currentTarget)
  );
  dom.bannerCopyCliBtn.addEventListener("click", () => {
    const cmd = dom.bannerCopyCliBtn.dataset.cliHint || "";
    copyText(cmd, `Copied: ${cmd}`);
  });

  dom.chronicleFilter.addEventListener("change", () => {
    state.filters.chronicle = dom.chronicleFilter.value;
    renderChronicle();
  });

  dom.followTailBtn.addEventListener("click", () => {
    state.filters.followTail = !state.filters.followTail;
    updateToggleButtons();
    if (state.filters.followTail) {
      dom.chronicleList.scrollTop = dom.chronicleList.scrollHeight;
    }
  });

  dom.replayToggleBtn.addEventListener("click", () => {
    if (state.replay.active) {
      exitReplayMode();
    } else {
      enterReplayMode(0);
    }
  });
  dom.replayExitBtn.addEventListener("click", exitReplayMode);
  dom.replayFirstBtn.addEventListener("click", () => {
    stopReplayTimer();
    state.replay.index = 0;
    renderWorkspace();
  });
  dom.replayPrevBtn.addEventListener("click", () => {
    stopReplayTimer();
    state.replay.index = Math.max(0, state.replay.index - 1);
    renderWorkspace();
  });
  dom.replayNextBtn.addEventListener("click", () => {
    stopReplayTimer();
    const maxIdx = Math.max(0, getOrderedEvents().length - 1);
    state.replay.index = Math.min(maxIdx, state.replay.index + 1);
    renderWorkspace();
  });
  dom.replayLastBtn.addEventListener("click", () => {
    stopReplayTimer();
    state.replay.index = Math.max(0, getOrderedEvents().length - 1);
    renderWorkspace();
  });
  dom.replayPlayBtn.addEventListener("click", () => {
    if (state.replay.playing) {
      stopReplayTimer();
      renderWorkspace();
    } else {
      startReplayTimer();
    }
  });
  dom.replayScrubber.addEventListener("input", () => {
    stopReplayTimer();
    state.replay.index = Number(dom.replayScrubber.value) || 0;
    renderWorkspace();
  });
  for (const btn of dom.speedBtns) {
    btn.addEventListener("click", () => setReplaySpeed(Number(btn.dataset.speed) || 1));
  }

  // Mobile/split-screen tabs + WAI-ARIA Left/Right arrow switching
  dom.tabBtnChronicle.addEventListener("click", () => setActiveTab("chronicle"));
  dom.tabBtnArtifacts.addEventListener("click", () => setActiveTab("artifacts"));
  for (const tabBtn of [dom.tabBtnChronicle, dom.tabBtnArtifacts]) {
    tabBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const next = state.filters.activeTab === "chronicle" ? "artifacts" : "chronicle";
        setActiveTab(next);
        (next === "chronicle" ? dom.tabBtnChronicle : dom.tabBtnArtifacts).focus();
      }
    });
  }

  // Artifact Drawer controls
  dom.drawerCloseBtn.addEventListener("click", closeArtifactDrawer);
  dom.artifactDrawer.addEventListener("close", () => {
    state.drawer.requestSeq += 1;
    dom.artifactDrawer.classList.remove("drawer-wide");
  });
  dom.drawerCopyPathBtn.addEventListener("click", () =>
    copyText(state.drawer.absPath || state.drawer.relPath || "", "Copied local file path")
  );
  dom.drawerRawToggleBtn.addEventListener("click", () => {
    state.drawer.showRaw = !state.drawer.showRaw;
    syncDrawerViewMode();
  });

  // Global keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = e.target?.tagName?.toUpperCase() || "";
    const inField = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";

    if (e.key === "Escape") {
      if (dom.artifactDrawer.open) {
        e.preventDefault();
        closeArtifactDrawer();
      } else if (dom.shortcutsModal.open) {
        e.preventDefault();
        dom.shortcutsModal.close();
      } else if (dom.sidebar.classList.contains("sidebar-open")) {
        e.preventDefault();
        closeMobileSidebar();
      } else if (state.replay.active) {
        e.preventDefault();
        exitReplayMode();
      }
      return;
    }

    if (inField) return;

    if (e.key === "?") {
      e.preventDefault();
      if (dom.shortcutsModal.open) {
        dom.shortcutsModal.close();
      } else {
        dom.shortcutsModal.showModal();
      }
      return;
    }

    if (dom.artifactDrawer.open || dom.shortcutsModal.open) return;

    const lower = e.key.toLowerCase();
    if (lower === "m") {
      e.preventDefault();
      state.filters.reduceMotion = !state.filters.reduceMotion;
      writeBoolPref("guild_observer_reduce_motion", state.filters.reduceMotion);
      updateToggleButtons();
      renderWorkspace();
      return;
    }

    if (lower === "j" || lower === "k") {
      const list = getFilteredQuests();
      if (list.length === 0) return;
      e.preventDefault();
      const curIdx = list.findIndex(
        (q) =>
          q.questId === state.selectedQuest?.questId &&
          (!state.selectedQuest.repoSlug || q.repoSlug === state.selectedQuest.repoSlug)
      );
      const nextIdx =
        lower === "j"
          ? (curIdx + 1) % list.length
          : (curIdx <= 0 ? list.length - 1 : curIdx - 1);
      state.pinnedFromUrl = false;
      selectQuest({ questId: list[nextIdx].questId, repoSlug: list[nextIdx].repoSlug });
      return;
    }

    if (lower === "r" && state.liveSnapshot.viewModel) {
      e.preventDefault();
      if (state.replay.active) {
        exitReplayMode();
      } else {
        enterReplayMode(0);
      }
      return;
    }

    if (state.replay.active) {
      if (e.key === " ") {
        if (
          tag === "SUMMARY" ||
          tag === "BUTTON" ||
          Boolean(e.target?.closest?.("summary, button"))
        ) {
          return;
        }
        e.preventDefault();
        if (state.replay.playing) {
          stopReplayTimer();
          renderWorkspace();
        } else {
          startReplayTimer();
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stopReplayTimer();
        state.replay.index = Math.max(0, state.replay.index - 1);
        renderWorkspace();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stopReplayTimer();
        const maxIdx = Math.max(0, getOrderedEvents().length - 1);
        state.replay.index = Math.min(maxIdx, state.replay.index + 1);
        renderWorkspace();
      } else if (e.key === "1" || e.key === "2" || e.key === "4") {
        e.preventDefault();
        setReplaySpeed(Number(e.key));
      }
    }
  });
}

// Bootstrap
battleRenderer = createBattleArenaRenderer(dom.battleCanvas);
updateToggleButtons();
setActiveTab("chronicle");
bindControls();
connectStream();
