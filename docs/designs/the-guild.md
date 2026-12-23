# The Guild — Agent-Agnostic Software Factory

* **Author:** Ramon Bezerra
* **Status:** Implemented (living design; see repository code for latest post-MVP details)
* **Date:** 2026-12-02
* **Last Updated:** 2026-12-23

---

## Overview

**The Guild** (`guild` CLI) is a standalone, reusable Node.js CLI tool (stored in its own repository, `the-guild`) with zero third-party npm runtime dependencies. It converts a selected GitHub Issue (**Monster** for standard tasks, **Boss** for multi-step phases) from any target repository into a tested Pull Request and a redacted chronicle for offline technical writing. It runs on demand on the developer's local workstation (no inbound webhooks, no tunnels, no background daemon) and delegates AI work to pluggable coding-agent CLIs while keeping Source Control Management (SCM), automated verification gates, state persistence, artifact writing, and secret redaction inside a deterministic host orchestrator.

Every actor uses an RPG party identity paired with an explicit engineering contract. The analysis stage uses the **Elephant-Goldfish Model (EGM)**, in which a persistent drafting context (**Sage**) is audited by isolated, fresh-context reviewer subprocesses (**Goldfish**) spawned by The Guild with zero conversation history:

| Guild Term | Engineering Role | Execution Type & Mutability |
| :--- | :--- | :--- |
| **The Guild** (`guild`) | Deterministic Host Orchestrator | Non-LLM Node.js CLI; exclusive owner of Git, branches, PRs, QA commands, Goldfish subprocess dispatch, quest-store writes, redaction, and the execution chronicle |
| **Dungeon Master (DM)** | Human Owner | Sole approval authority at Checkpoints 1 & 2 and escalation resolver |
| **Monster / Boss** | GitHub Issue | Unit of work to defeat (thin pointer to repo plan/requirements); each run is a **Quest** |
| **Sage** | Analyst (EGM Drafter/Synthesizer) | Read-only LLM role; audits repository code and the issue, drafts the initial spec, and synthesizes Goldfish findings or DM revision diffs into spec Markdown |
| **Goldfish** | Fresh-Context Spec Reviewer | Read-only LLM role spawned by The Guild in isolated OS subprocesses per critique lens; returns structured review Markdown with no prior chat history |
| **Illusionist** | UI/UX & Visual Spec Designer (opt-in) | Read-only LLM role (disabled by default; enabled via `--with-illusionist` on `quest start` or manifest `illusionistEnabled`); produces validated ASCII wireframes, component hierarchy, states, design tokens, and accessibility spec in `design.md` before Checkpoint 1 |
| **Artificer** | Developer | Sandboxed workspace-edit LLM role; implements code and tests from the approved spec on the feature branch |
| **Gauntlet** | Automated QA Gate | Deterministic non-LLM host runner executing target-repo compile, format, and test commands (zero LLM tokens) |
| **Paladin** | Pre-PR Reviewer (opt-in) | Read-only 1-shot LLM role (disabled by default; enabled via `--with-paladin` or manifest); audits spec, branch diff, and Gauntlet results into a structured review verdict |
| **Bard** | Offline Technical Writer | Read-only on-demand LLM role; turns the redacted chronicle and curated milestone artifacts into technical articles or course drafts |

The **Dungeon Master** remains the sole approval authority at two mandatory gates:

1. **Checkpoint 1 (Battle Plan / Spec Approval):** Reviewed and revised locally in the DM's editor before the Artificer edits any repository code.
2. **Checkpoint 2 (Pull Request Approval):** Reviewed and merged manually in the GitHub Pull Request UI after the Gauntlet passes.

## The Problem

Driving multi-phase software projects (such as `ticket-rush`, an Elixir/OTP ticketing platform used as the first target repository) manually through interactive coding-agent chats creates four recurring bottlenecks:

1. **Vendor and quota lock-in:** Relying on a single coding agent ties the workflow to one vendor's plugin system, session state, and rolling quota caps. When a provider hits a rate or quota limit mid-quest, switching tools requires manual context reconstruction.
2. **High human babysitting overhead:** Even when an implementation plan exists, the developer must repeatedly prompt the agent through spec review, coding, test runs, error retries, commit hygiene, and PR creation instead of focusing on architectural approvals and code review.
3. **Unreliable agent-owned side effects:** Letting LLM agents directly manage Git branches, pushes, PR creation, or self-reported test results risks skipped tests, dirty working trees, secret leakage, and broken commits.
4. **Lost engineering history:** Design pivots, rejected alternatives, and bug-fix diagnostics disappear into transient chat logs rather than producing reusable structured artifacts for technical articles or course material.

**Proposed Solution:** Separate a deterministic control plane (**The Guild**) from a vendor-agnostic data plane. The Guild is a Node.js CLI with zero third-party npm runtime dependencies that owns Git, GitHub Issues/PRs, Gauntlet verification, quest-store persistence, and redacted chronicle logging. Ephemeral, stateless coding-agent CLI subprocesses play the **Sage**, **Goldfish**, **Artificer**, opt-in **Paladin**, and **Bard** roles via plain Markdown prompts and normalized adapter outputs.

## Goals

* **Reusable across repositories:** Operate against any GitHub-hosted target repository via a portable per-repo manifest stored in The Guild paired with separate workstation-local settings, storing all Guild state and artifacts outside target repositories without writing Guild files or custom Git refs.
* **Vendor-agnostic:** Wrap coding-agent CLIs behind a narrow adapter interface with normalized text/JSON outputs and own the EGM templates inside The Guild so the same prompt pipeline runs with OS process-level isolation across all 5 implemented adapters (`agy`, `claude`, `codex`, `gemini`, and `mock` in `SUPPORTED_ADAPTERS` / `ADAPTER_FACTORIES`, sharing `src/adapters/shared.mjs`).
* **Deterministic quality and SCM guarantees:** Run compilation, formatting, and test checks directly via The Guild's Gauntlet using the target repo's declared commands; restrict all Git branch, checkpoint/rollback, push, and PR actions to The Guild.
* **Low-friction Dungeon Master checkpoints:** Support editor-native local spec review and revision (exact diff feedback) for Checkpoint 1, and native GitHub PR review for Checkpoint 2 (never auto-merging into `main`).
* **Crash- and quota-resilient quests:** Persist quest and sub-step state atomically outside the target repo so interrupted or quota-exhausted quests resume at the exact unfinished sub-step without discarding prior work, optionally on a different CLI adapter.
* **Zero-token execution chronicle for the Bard:** Deterministically record redacted state transitions, decisions, and artifact pointers in an append-only chronicle, enabling an on-demand offline Bard pass to draft technical articles or course material.
* **MVP validation (First Boss):** Defeat `ticket-rush` Phase 4 (Strategy A — OTP `EventArbiter`) end-to-end from a thin GitHub Issue to a passing, DM-reviewed Pull Request plus a Bard documentation draft.
* **Zero third-party npm runtime dependencies:** Build the runtime exclusively on Node.js built-ins and host CLIs (`git`, `gh`, `docker`, coding-agent CLIs) so the orchestrator stays auditable with no build step or runtime dependency tree. Minimal offline `devDependencies` (`@types/node`, `oxlint`, `typescript`) are permitted solely for fast fail-fast static checks via `tools/check.mjs`.

## Non-Goals

* Inbound GitHub webhooks, `ngrok` tunnels, or always-on background daemons.
* LLM-API orchestration frameworks (LangChain, AutoGen) or custom tool-calling harnesses that re-implement file editing and terminal execution.
* A custom local web UI for editing specs or code diffs (the optional, strictly read-only 16-bit RPG Guild Hall Visual Observer via `guild ui` / `npm run ui` only observes `events.jsonl` and allowlisted artifacts; Checkpoint 1 spec editing remains editor-native).
* An autonomous LLM QA agent (MVP relies solely on the deterministic Gauntlet).
* Always-on background PR-comment polling daemons or inbound GitHub webhooks (on-demand Checkpoint 2 PR-comment rework polling via `guild quest resume <quest-id>` with `remoteHeadSha` drift detection is implemented in Issue #2).
* Hardcoded or LLM-generated repo-specific handoff-log rewriting inside the generic orchestrator (repositories may opt into portable, deterministic declarative `handoffHooks` templates via `repos/<repo-slug>.json`, implemented in Issue #3, without coupling repo-specific logic into The Guild).
* Unbounded parallel Goldfish lens bursts or default-on `git worktree` checkouts (both remain sequential/in-place by default; opt-in bounded Goldfish concurrency `1..4` via `goldfishConcurrency`, opt-in `git worktree` + Docker Compose overrides + `guild gc`, and opt-in wave-based parallel Artificer execution via `artificerParallel` are now implemented).
* Default-on multi-vendor session multiplexing (5 standalone CLI adapters — `agy`, `claude`, `codex`, `gemini`, and `mock` — are now implemented behind the stateless `AgentAdapter` contract).
* Image generation, binary diagram rendering (PNG/SVG), or external Figma/Stitch API integrations inside the Illusionist role (Illusionist emits validated text-based Markdown visual specs and ASCII wireframes).
* Auto-merging Pull Requests into `main`.

## Open Questions

None.

## Critical User Journeys (CUJs)

### CUJ 1: Selecting a Monster/Boss and Approving the Battle Plan (Checkpoint 1)

* **Given:** A target repository synced cleanly with its base branch, authenticated GitHub CLI access, a configured repository manifest, and an open GitHub Issue pointing to a planned work item.
* **When:** The DM starts a quest by selecting an open issue (interactively or by issue number). The Guild runs environment preflight checks, snapshots the issue, builds a bounded repository context pack, runs the **Sage** and **Goldfish** critique lenses (sequential by default via `goldfishConcurrency: 1`, or bounded parallel `1..4` when opted in) in isolated read-only subprocesses, saves the synthesized spec outside the target repository, and pauses for Checkpoint 1. The DM reviews the spec in their preferred editor, optionally makes inline edits or review notes and requests a revision pass (or approves an edited spec directly), and then approves the spec.
* **Then:** Each revision feeds the DM's exact spec diff alongside the prior spec, issue snapshot, and fresh context pack to the Sage, archives the pre-revision spec, displays a concise diff of what changed, and updates the spec. On approval, The Guild verifies no unresolved human-decision checkpoints (`🛑`) remain, locks the approved spec digest, prepares the feature branch, and starts implementation without having touched the target repository during analysis.

### CUJ 2: Implementation, Deterministic Gauntlet, and GitHub PR (Checkpoint 2)

* **Given:** A quest with an approved spec and a feature branch created from the target repository's base branch.
* **When:** The Guild invokes the sandboxed **Artificer** to edit code and tests, audits for protected-file edits, newly created secret files, or unauthorized commits, records a local checkpoint of the attempt (plus a per-attempt diff artifact), and runs the **Gauntlet** verification commands declared by the repository. If verification fails, The Guild distills output across failing gates and re-invokes the Artificer incrementally on top of the prior checkpoint up to the retry ceiling. Once the Gauntlet passes (and the opt-in **Paladin** approves if enabled), The Guild squashes ephemeral checkpoints into a single Conventional Commit, pushes the branch, and opens a GitHub Pull Request containing the Gauntlet verification summary and a list of any modified pre-existing test files.
* **Then:** The quest pauses awaiting GitHub PR approval, prints the PR URL, and exits. The DM reviews the diff and verification summary on GitHub, updates any repo-specific handoff notes if desired, and merges manually. If retry limits are exceeded, The Guild persists escalation diagnostics and exits non-zero for DM intervention.

### CUJ 3: Quota Exhaustion or Crash Recovery with Adapter Switching

* **Given:** An active quest where the configured CLI adapter hits a rate/quota limit, times out, or crashes mid-stage (during a Sage/Goldfish sub-step, Artificer attempt, Paladin review, or PR publish).
* **When:** For transient rate limits, The Guild performs bounded retries (up to 3 attempts, <= 60s total backoff) before pausing. On sustained quota exhaustion, timeout, or crash, The Guild terminates the stalled subprocess tree (and any labeled Docker test containers), archives partial uncommitted edits into the external quest store before restoring the last safe checkpoint, persists the paused/blocked state and diagnostics, and exits non-zero. Later, the DM resumes the quest, optionally selecting an alternative CLI adapter or granting additional retries.
* **Then:** Execution resumes at the exact unfinished sub-step or attempt without discarding completed Sage/Goldfish lenses, prior Artificer checkpoints, or earlier approval digests.

### CUJ 4: Offline Chronicle Generation by the Bard

* **Given:** A quest with an open or merged PR, a redacted execution chronicle, the approved spec, Goldfish critique summaries, Gauntlet results, and saved attempt-to-attempt diff artifacts.
* **When:** The DM invokes the offline **Bard** command specifying the desired output language (`pt-BR` or `en`).
* **Then:** The Guild runs the read-only Bard against the curated milestone artifacts and writes a structured technical article or course draft into The Guild's local drafts folder without touching the target repository.

---

## Technical Plan (Architecture)

### 1. High-Level System Architecture

The Guild splits host control from LLM execution across two explicit boundaries: the **Deterministic Control Plane** owns Git, GitHub, Gauntlet verification, quest-store writes, checkout locking, and redaction; the **Vendor-Agnostic Data Plane** consists of stateless coding-agent CLI subprocesses that never write quest-store files or execute host SCM commands.

All quest state, specs, logs, archived partial work, attempt diffs, lock/lease files, and Bard drafts live outside target repositories under `the-guild/quests/<repo-slug>/` (`issue-<N>/<quest-id>/` per quest).

```text
+-------------------------------------------------------------------------+
|                    DUNGEON MASTER (Human Owner)                         |
|  1. Selects Issue (CLI)  2. Reviews spec.md (IDE)  3. Merges PR (GitHub)|
+---------+--------------------------+----------------------------+-------+
          | guild quest ...          | edits spec.md              | PR UI
          v                          v                            v
+-------------------------------------------------------------------------+
|             THE GUILD — DETERMINISTIC CONTROL PLANE (Node CLI)          |
|  - CLI Router & Preflight (`guild doctor`)                              |
|  - Quest FSM Engine (single-source state + append-only JSONL chronicle) |
|  - Context Pack Builder & Stateful Secret Redactor (owns stream sinks)  |
|  - SCM Owner (branch, lease, checkpoints, rollback, squash, push, PR)   |
|  - Gauntlet Runner (target repo manifest verification commands)         |
|  - Boundary Guards (base..HEAD, working tree, ignored secrets, globs)   |
+---+-----------------------------+-----------------------------------+---+
    | prompt + allowlisted env    | reads/writes feature branch       | gh CLI
    |                             |     |                             v
    v                             v     | writes state/logs/specs  +--------+
+-----------------------------+  +------+----------------------+   | GitHub |
| AGENT ADAPTER LAYER         |  | TARGET REPO (in-place/wt) |   | Issues |
| - `agy` / `claude` /        |  | - clean feature branch      |   | & PRs  |
|   `codex` / `gemini`        |  | - containerized/local tests |   +--------+
| - `mock` adapter (tests)    |  +-----------------------------+
|           gemini            |         |
|                             |         v
| Stateless OS subprocesses   |  +-----------------------------+
| returning normalized output:|  | QUEST STORE (in the-guild)  |
| - Sage / Goldfish (stdout)  |  | quests/<repo>/              |
| - Artificer (sandboxed edit)|  | - .proc.lock, active-checkout|
| - Paladin (opt-in read-only)|  | - issue-N/<quest-id>/       |
| - Bard (offline read-only)  |  |   state.json, events.jsonl, |
+-----------------------------+  |   spec.md, artifacts/, logs/|
                                 +-----------------------------+
```

### 2. CLI Command Surface

Repository-scoped commands accept `--repo <path-or-name>` (either a filesystem path resolved via `guild.local.json` reverse lookup or directory basename, or a bare `<repo-name>` slug) or `--config <path>` (plus optional `--verbose` to stream redacted live diagnostics to `stderr`). Quest-scoped commands accept `<quest-id>` (`<repo-slug>-issue-<N>-<YYYYMMDD-HHMMSS>-<4hex>`, unique across repositories and located by scanning `the-guild/quests/`).

* `guild doctor [--repo <path-or-name> | --config <path>] [--adapter <name>] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--no-anim] [--verbose]` — Environment preflight (<5s target) verifying runtime versions (`node >= 22`, `git >= 2.24`), clean repository working tree, base-branch sync, GitHub CLI authentication, required Gauntlet readiness (running `gauntlet.preflightCmd` and verifying Docker whenever any Gauntlet command invokes `docker`), optional containerized Artificer sandbox prerequisites (`--sandbox` / `--no-sandbox` / `--sandbox-image`), and configured adapter probe (`--adapter <name>`).
* `guild quest start [--repo <path-or-name> | --config <path>] [--issue <N>] [--lenses <list>] [--goldfish-concurrency <N>] [--branch <name>] [--with-illusionist] [--with-paladin] [--worktree | --no-worktree] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--no-comments] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]` — Lists open GitHub Issues (or selects `--issue <N>`), snapshots the issue, selects lenses (`defaultLenses` when labeled `boss`, `["combined"]` otherwise, unless comma-separated `--lenses` overrides), runs the **Sage** and **Goldfish** sub-steps (sequential by default or bounded parallel `1..4` via `--goldfish-concurrency`), optionally runs the read-only **Illusionist** stage (`DESIGNING`) to generate `design.md` when `--with-illusionist` or manifest `illusionistEnabled` is active, optionally isolates the quest via `--worktree`/`--no-worktree`, configures `--sandbox`/`--no-sandbox`/`--sandbox-image` and wave parallelism flags (`--parallel`/`--no-parallel`/`--max-workers`/`--worker-model`/`--worker-effort`), disables GitHub comments via `--no-comments`, writes artifacts outside the target repo, and pauses for Checkpoint 1.
* `guild quest revise <quest-id> [--re-audit] [--goldfish-concurrency <N>] [--no-comments] [--no-anim] [--verbose]` — Rejects zero-diff calls; otherwise archives the DM-edited spec, computes and saves the LF-normalized diff against `spec.baseline.md`, passes that diff alongside the prior spec, issue snapshot, and fresh context pack to `sage-revise` (and when `--re-audit` is passed, updates `artifacts/spec.draft.md` with the `sage-revise` result before re-running Goldfish lenses and `sage-synthesize`), updates `spec.md` and `spec.baseline.md`, prints a concise diff summary, and returns to Checkpoint 1.
* `guild quest approve <quest-id> [--with-paladin] [--worktree | --no-worktree] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--no-comments] [--allow-open-checkpoints] [--force] [--no-anim] [--verbose]` — Accepts either an unedited or directly DM-edited `spec.md` (recording manual diff + `specSha256` and updating `spec.baseline.md`), blocks if unresolved `🛑` decision checkpoints remain unless `--allow-open-checkpoints` is set, checks `issueBodySha256` drift and `baseBranch` advancement (requiring `--force` if changed), acquires the checkout lease (or per-quest `git worktree` slot lease when `--worktree` / `worktree.enabled` is active), creates the feature branch (refusing to overwrite an existing local/remote branch), and drives `IMPLEMENTING -> GAUNTLET -> [PALADIN] -> PR_PUBLISHING -> AWAITING_PR_APPROVAL` (optionally using wave-based parallel Artificer execution when `--parallel` / `artificerParallel.enabled` is active).
* `guild quest resume <quest-id> [--adapter <alt>] [--model <name>] [--effort <level>] [--goldfish-concurrency <N>] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--grant-retries <N>] [--no-comments] [--no-anim] [--verbose]` — Recovers from `PAUSED_QUOTA`, `BLOCKED_DM`, or an interrupted in-flight state after crash/SIGKILL at the exact unfinished sub-step or attempt (granting `N` additional retries, default `1`, when resuming past a retry cap). When called on `AWAITING_PR_APPROVAL`, polls GitHub PR state/reviews on demand: synchronizes terminal PR state (`MERGED -> COMPLETED`, `CLOSED -> ABORTED`), detects `remoteHeadSha` drift before any local Git mutation (escalating to `BLOCKED_DM`), and—when unprocessed trusted `CHANGES_REQUESTED` feedback is present—writes redacted `artifacts/pr-feedback.md`, loops back through `IMPLEMENTING -> GAUNTLET -> [PALADIN] -> PR_PUBLISHING` (squashing each rework round onto the prior PR head and pushing fast-forward with zero force-pushing), and returns to `AWAITING_PR_APPROVAL`.
* `guild quest status [<quest-id>]` — Displays quest state, completed sub-steps, adapter, retry counters, elapsed time, and artifact paths (or a summary table of quests when `<quest-id>` is omitted).
* `guild quest abort <quest-id> [--to-base]` — Archives any partial edits to the external quest store, restores `lastCheckpointSha` (or restores `baseSha` and switches back to `baseBranch` when `--to-base` is passed), releases the checkout lease, and marks the quest `ABORTED`.
* `guild gc [--repo <slug>] [--dry-run] [--keep-last <N>] [--max-age <days>] [--logs-max-age <days>] [--archive-max-age <days>] [--no-worktrees] [--json]` — Safely prunes expired terminal quests beyond retention thresholds, aged rollback archives/logs, orphaned `.runtime/` worktrees and Compose override directories, and empty `issue-<N>/` folders while protecting non-terminal, live-locked, active-leased, and corrupt-state quests.
* `guild bard <quest-id> [--lang pt-BR|en] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]` — Offline, on-demand invocation of the **Bard** reading the redacted chronicle and curated milestone artifacts to write a technical article or course draft.
* `guild ui [--port <N>] [--host <addr>] [--quest <quest-id>] [--repo <name>] [--poll-ms <N>] [--open]` — Launches the optional, strictly read-only 16-bit RPG Guild Hall Visual Observer bound to `127.0.0.1:4173` by default (also runnable via `npm run ui`).

### 3. Resumable Quest Finite State Machine (FSM)

All quest metadata lives in one atomically updated `state.json` using consistent `camelCase` keys (`schemaVersion`, `questId`, `repoSlug`, `state`, `interruptedState`, `checkoutMode`, `worktree`, `adapter`, `model`, `effort`, `cliModel`, `cliEffort`, `artificerParallel`, `artificerSandbox`, `artificer`, `paladinEnabled`, `illusionistEnabled`, `lenses`, `goldfishConcurrency`, `baseBranch`, `branchName`, `issueSnapshot`, `issueBodySha256`, `baseSha`, `lastCheckpointSha`, `specRevision`, `substeps`, `postedComments`, `checkpoint1`, `retryCounts`, `grantedRetries`, `publishing`, `escalation`, `pr`, `tokenUsage`, `createdAt`, `updatedAt`). This file is paired with an append-only `events.jsonl` chronicle and bulky sidecar files (`spec.md`, `design.md`, `goldfish-*.md`, `attempt-*.patch`, logs, drafts).

| State | Actor | Inputs | Produced Artifacts / State Updates | Valid Transitions |
| :--- | :--- | :--- | :--- | :--- |
| `INIT` | The Guild | Portable repo manifest, local host config, Issue `#`, lens list | `state.json` (`issueSnapshot`, `issueBodySha256`), `artifacts/context-pack.md` | `-> ANALYZING`; `-> FAILED` (unrecoverable setup error); `abort -> ABORTED` |
| `ANALYZING` | Sage & Goldfish (read-only) | `issueSnapshot`, fresh `context-pack.md`, optional `spec.baseline.md` + `artifacts/spec-diff.patch` | Validated sub-step checkpoints (`artifacts/spec.draft.md`, `artifacts/goldfish-<lens>.md`, compiled `artifacts/goldfish-summary.md`, `spec.md`, `spec.baseline.md`) written exclusively by The Guild | `-> DESIGNING` (when `illusionistEnabled`); `-> AWAITING_SPEC_APPROVAL` (default); `-> PAUSED_QUOTA` (`quota_exhausted`); `-> BLOCKED_DM` (`timeout`, `auth_error`, `crash`, or validation retries >= `retryLimits.spec`); `abort -> ABORTED` |
| `DESIGNING` *(opt-in)* | Illusionist (read-only) | `spec.md`, fresh `context-pack.md`, optional `artifacts/design-diff.patch` + `artifacts/design-rev-<prev>.md` | Validated `design.md` + `design.baseline.md` written exclusively by The Guild, `state.substeps[rev].illusionist` SHA-256 checkpoint, `illusionist_completed` chronicle event | `-> AWAITING_SPEC_APPROVAL`; `-> PAUSED_QUOTA` (`quota_exhausted`); `-> BLOCKED_DM` (`timeout`, `auth_error`, `crash`, read-only repo mutation, or validation retries >= `retryLimits.illusionist`); `abort -> ABORTED` |
| `AWAITING_SPEC_APPROVAL` *(Checkpoint 1)* | Dungeon Master | `spec.md` (and `design.md` when Illusionist enabled) in local editor | `state.json.checkpoint1` (`specSha256`, optional `manualDiffPath`, `designSha256`, optional `designManualDiffPath`, `approvedAt`) | `revise -> ANALYZING` (or `DESIGNING` on design-only edit); `approve -> IMPLEMENTING`; `abort -> ABORTED` |
| `IMPLEMENTING` | Artificer (sandboxed edit) | Approved `spec.md`, fresh `context-pack.md`, clean branch at `lastCheckpointSha`, optional distilled Gauntlet/Paladin feedback | Target repo code + test edits, ephemeral checkpoint commit (`lastCheckpointSha`), `artifacts/attempt-<N>.patch`, non-blocking prose summary | `-> GAUNTLET`; `-> PAUSED_QUOTA` (`quota_exhausted`); `-> BLOCKED_DM` (`timeout`, `auth_error`, `crash`, protected-path/secret/commit violation, or repeated zero-diff/attempt cap); `abort -> ABORTED` |
| `GAUNTLET` | The Guild (non-LLM) | Target repo working tree + manifest verification commands | `artifacts/gauntlet-report-<attempt>.json` (`PASS` \| `FAIL`), raw logs | `PASS -> PALADIN` (only if `paladinEnabled`); `PASS -> PR_PUBLISHING` (default); `FAIL (retries < max && attempts < maxArtificerAttempts) -> IMPLEMENTING`; `FAIL (cap reached or preflight error) -> BLOCKED_DM`; `abort -> ABORTED` |
| `PALADIN` *(opt-in)* | Paladin (read-only) | Approved `spec.md`, `baseSha..HEAD` diff, latest Gauntlet report | `artifacts/review-report-<attempt>.json` (`APPROVE` \| `REQUEST_CHANGES`, findings) written by The Guild | `APPROVE -> PR_PUBLISHING`; `REQUEST_CHANGES (retries < max && attempts < maxArtificerAttempts) -> IMPLEMENTING`; `REQUEST_CHANGES (cap reached) -> BLOCKED_DM`; `-> PAUSED_QUOTA` (`quota_exhausted`); `-> BLOCKED_DM` (`timeout`, `auth_error`, `crash`, invalid structured output); `abort -> ABORTED` |
| `PR_PUBLISHING` | The Guild (non-LLM) | Verified `baseSha..HEAD` diff, `spec.md`, Gauntlet report, optional Paladin report, optional manifest `handoffHooks` | Optional deterministic handoff-log hook commit (`wip(guild): handoff hooks`, `artifacts/handoff-hooks.patch`, `handoff_hooks_applied` event), idempotent sub-steps (`state.json.publishing`: `handoffHooksApplied`, `handoffHooksSha`, `squashedSha`, `pushedSha`, `prNumber`, `prUrl`), single Conventional Commit, branch push, GitHub PR (`state.json.pr`), release checkout lease | `-> AWAITING_PR_APPROVAL`; `-> BLOCKED_DM` (hook/push/PR/network/auth failure — resumable); `abort -> ABORTED` |
| `AWAITING_PR_APPROVAL` *(Checkpoint 2)* | Dungeon Master (GitHub) | GitHub PR UI (polled on demand via `guild quest resume`) | `state.json.pr` (`state`, `headSha`, `reviewDecision`, `reworkRound`, `processedReviewIds`, `pendingReviewIds`), `artifacts/pr-feedback.md` | `MERGED -> COMPLETED`; `CLOSED -> ABORTED`; `CHANGES_REQUESTED -> IMPLEMENTING`; drift / empty review / retry cap -> `BLOCKED_DM`; `abort -> ABORTED` |
| `PAUSED_QUOTA` | Dungeon Master (CLI) | `state.json.escalation` + external archived snapshot | Preserved rollback snapshot + diagnostics | `resume [--adapter <alt>] -> <interrupted_state>`; `abort -> ABORTED` |
| `BLOCKED_DM` | Dungeon Master (CLI) | `state.json.escalation` + external archived snapshot | Preserved rollback snapshot + diagnostics | `resume [--adapter <alt>] [--grant-retries <N>] -> <interrupted_state>` (routes back to `IMPLEMENTING` when extending exhausted `GAUNTLET`/`PALADIN` caps); `abort -> ABORTED` |
| `COMPLETED` | The Guild | Merged PR | Final chronicle event | Terminal (`guild bard <id>` callable anytime) |
| `ABORTED` | The Guild | DM abort or closed PR | Final chronicle event + lease release | Terminal (`guild bard <id>` callable if artifacts exist) |
| `FAILED` | The Guild | Unrecoverable state/store corruption | Final chronicle event + lease release | Terminal |

**Loop, Checkpoint, Lease, and Rollback Invariants:**

* **Bounded retries & transient backoff:** Manifest-configurable ceilings: `retryLimits.spec: 5` (automatic malformed-Markdown retries cumulative per `specRevision` inside `ANALYZING`, not human revisions), `retryLimits.gauntlet: 3` (cumulative), `retryLimits.paladin: 2` (cumulative), and global `retryLimits.maxArtificerAttempts: 5`. Exceeding any cap transitions to `BLOCKED_DM`. On transient `rate_limited` responses, The Guild performs bounded exponential backoff with jitter (max 3 retries, <= 60s total) before escalating to `PAUSED_QUOTA`; unclassified crashes or exit-0 empty failures escalate directly to `BLOCKED_DM`.
* **Every rework re-passes Gauntlet:** Any transition back to `IMPLEMENTING` (including from opt-in `PALADIN`) MUST pass `GAUNTLET` again before `PR_PUBLISHING`.
* **Two-tier checkout locking:** A short-lived process lock (`the-guild/quests/<repo-slug>/.proc.lock`, atomic exclusive create with PID/start-time liveness check and canonicalized lowercase Windows paths) prevents simultaneous CLI processes. A persistent checkout lease (`the-guild/quests/<repo-slug>/active-checkout.json`) is acquired upon entering `IMPLEMENTING` and released at `AWAITING_PR_APPROVAL`, `ABORTED`, `COMPLETED`, or `FAILED`, preventing a second quest from modifying the checkout while an earlier quest is paused. Before any Git mutation on `resume`, The Guild verifies `currentBranch === questBranch` and either `HEAD === lastCheckpointSha` or—when recovering `PR_PUBLISHING` (or `BLOCKED_DM` entered from `PR_PUBLISHING`)—`HEAD === publishing.squashedSha`.
* **Crash recovery from active states:** If `SIGKILL` or power loss terminates The Guild while `state.json` sits in an active state (`ANALYZING`, `IMPLEMENTING`, `GAUNTLET`, `PALADIN`, `PR_PUBLISHING`), `guild quest resume` reclaims any dead-PID `.proc.lock`, archives and rolls back any dirty working tree to `lastCheckpointSha` (if interrupted mid-`IMPLEMENTING`), adopts any completed unpersisted squash whose single parent equals `baseSha` and whose tree matches `lastCheckpointSha`, and re-enters the interrupted stage idempotently.
* **Incremental checkpoints with durable diff artifacts:** The Guild records `baseSha` when creating the feature branch. After every completed `IMPLEMENTING` attempt that passes post-run write audits (and produces a non-empty diff; zero-diff attempts increment the attempt counter and retry with diagnostics), The Guild creates an ephemeral local checkpoint commit, advances `lastCheckpointSha`, and writes a per-attempt `artifacts/attempt-<N>.patch` inside the external quest store. Subsequent retries start on a clean working tree while preserving prior progress, and Bard reads durable quest-store patches after ephemeral commits are squashed.
* **Zero-footprint mid-attempt rollback:** Before each `IMPLEMENTING` attempt, The Guild snapshots pre-existing ignored files. On timeout, quota error, protected-path/secret/commit violation, or crash, The Guild copies tracked diffs and newly created untracked/ignored files into `the-guild/quests/.../artifacts/aborted-<stage>-<attempt>/` (leaving no custom Git refs inside the target repo) and restores the working tree to `lastCheckpointSha`, deleting only newly introduced untracked/ignored files.
* **Crash-safe idempotent `PR_PUBLISHING`:** When `handoffHooks` are configured in the portable manifest, The Guild executes them deterministically in-process (non-LLM, redacted, transactionally validated in memory before any write) **before** squashing, audits the exact hook target paths, and creates a crash-recoverable checkpoint commit (`wip(guild): handoff hooks`, adopted on resume via `detectUnpersistedHandoffCommit`) onto `lastCheckpointSha`. The Guild then builds the squashed commit directly from `lastCheckpointSha`'s tree with parent `baseSha` via Git plumbing (`commit-tree`)—folding any handoff-log updates into the single Conventional Commit—persists `squashedSha`, and updates the branch ref atomically without intermediate soft-reset working-tree drift. Before pushing, it checks remote branch state; before creating a PR, it checks whether an open PR for the branch already exists and adopts it if so. Target-repo commit hooks and interactive GPG signing are disabled across **all** automated Guild Git commands.
* **Dynamic context refresh with priority truncation:** `context-pack.md` (64 KB total budget) is regenerated deterministically on entry to `ANALYZING` (including revisions) and `IMPLEMENTING` whenever `HEAD` or the file tree changes, writing a new snapshot only if its digest differs. Truncation follows strict priority: (1) Issue snapshot (never truncated unless oversized alone), (2) recent commit log, (3) bounded file tree (max 200 entries), (4) manifest `contextFiles` (files <= 16 KB embedded in full; files > 16 KB represented by path + Markdown heading table of contents with line numbers ignoring fenced code blocks so agents read targeted ranges directly).

### 4. Data-Driven Sage (EGM) Pipeline with Sub-Step Checkpointing

The Guild owns all EGM prompt templates as plain Markdown files under `the-guild/prompts/egm/` (zero dependency on vendor plugin systems). Fresh-context Goldfish isolation is enforced at the **OS process boundary** (ephemeral single-shot CLI subprocesses with no session continuation).

**Goldfish Lenses:** Each lens audits a distinct dimension:

* `zoom-out`: Scope boundaries, YAGNI discipline, simplicity, and altitude control.
* `design`: Architecture, concurrency, failure modes, rollback safety, and security boundaries.
* `readiness`: Exact repository codebase fit, file/symbol accuracy, API contracts, and stale-plan detection.
* `combined`: Compact single-pass rubric combining scope, architecture, and codebase fit for small Monster issues.

**Initial `ANALYZING` Pipeline (Sub-Step Checkpointed; Sequential Goldfish by Default):**

1. **`sage-draft` (read-only):** Reads the issue snapshot, fresh `context-pack.md`, and live target-repo files; returns draft spec Markdown via `stdout`. The Guild validates structural Markdown (stripping outer code fences, rejecting empty or headingless output) and writes `artifacts/spec.draft.md`.
2. **Goldfish lenses (read-only, ordered list):** The Guild runs each configured lens (`defaultLenses` for `boss`-labeled issues, `["combined"]` for standard issues, or `--lenses` override) sequentially by default (`DEFAULT_GOLDFISH_CONCURRENCY = 1`), or with opt-in bounded parallelism up to `MAX_GOLDFISH_CONCURRENCY = 4` (`goldfishConcurrency` / `--goldfish-concurrency <N>`) serialized through FIFO quest-store locks (`withQuestStoreLock`, `appendEventSerialized` in `src/core/store.mjs`) to prevent state/chronicle write races. Each validated output is written to `artifacts/goldfish-<lens>.md`.
3. **Deterministic summary compilation (non-LLM):** The Guild builds `artifacts/goldfish-summary.md` by concatenating all `artifacts/goldfish-<lens>.md` outputs under per-lens H2 headers preceded by a deterministic severity-count summary table (`BLOCKER` / `MAJOR` / `NIT` counts parsed from standardized finding bullets).
4. **`sage-synthesize` (read-only):** Reads `artifacts/spec.draft.md` and `artifacts/goldfish-summary.md`, reconciles current repository state against stale plan snippets, places interactive runtime-only study steps into a dedicated post-PR DM checklist, marks unresolved architectural choices as explicit human-decision checkpoints (`🛑`), and returns the final `spec.md` Markdown via `stdout`. The Guild validates and writes LF-normalized `spec.md` and immutable `spec.baseline.md`.

**Targeted `quest revise` Path & Sub-Step Checkpointing:**

Each validated sub-step records its artifact path and SHA-256 in `state.json.substeps` keyed by `specRevision`, so resuming `ANALYZING` after a quota or timeout pause skips already-verified sub-steps (even when switching `--adapter <alt>`). By default, `quest revise` increments `specRevision`, archives the DM-edited spec, computes and persists LF-normalized `artifacts/spec-diff.patch` against `spec.baseline.md`, and executes a single targeted `sage-revise` step (receiving `spec.baseline.md`, `artifacts/spec-diff.patch`, issue snapshot, and fresh `context-pack.md` to preserve untouched sections). When `--re-audit` is passed, `sage-revise` writes the updated draft into `artifacts/spec.draft.md` before re-running the configured Goldfish lenses and `sage-synthesize`. After regeneration, The Guild prints a concise diff between the archived DM-edited spec and the regenerated `spec.md`.

### 5. Vendor-Agnostic `AgentAdapter` Contract & Boundary Enforcement

Adapters normalize coding-agent CLI differences behind three methods while the **Control Plane** owns process spawning, allowlisted environment construction, and redacting stream sinks (passed via a control-plane `exec` callback so no adapter can bypass redaction):

```text
probe(exec) -> { ok: boolean, version: string, binaryPath: string, details?: string }

requiredEnvVars() -> { passthrough: string[], secret: string[] }

run({
  role,                // "sage" | "goldfish" | "illusionist" | "artificer" | "paladin" | "bard"
  promptFile,          // path to assembled prompt Markdown file
  cwd,                 // target repo path (or quest dir for Bard)
  permissionMode,      // "read_only" | "workspace_write"
  outputSchemaPath?,   // optional JSON Schema path (used for opt-in structured verdicts)
  model?,              // optional model override
  effort?,             // optional reasoning effort ("low"|"medium"|"high")
  timeoutMs,           // wall-clock timeout enforced by orchestrator
  signal?,             // optional AbortSignal | null for cooperative cancellation
  exec                 // control-plane runner handling env isolation, redacting log sinks, and tree-kill
}) -> {
  status,              // "ok" | "quota_exhausted" | "rate_limited" | "auth_error" | "timeout" | "crash" | "aborted"
  exitCode,
  durationMs,
  resultText,          // normalized assistant text unwrapped from CLI envelope
  structuredOutput?,   // parsed JSON payload when outputSchemaPath was supplied
  usage?: { inputTokens?, outputTokens?, thinkingTokens?, cacheReadTokens?, totalTokens?, costUsd?, estimated: boolean },
  error?
}
```

**Portability & Control-Plane Ownership Guarantees:**

* **Control plane owns all quest-store writes and redaction:** Read-only roles (`sage`, `goldfish`, `paladin`, `bard`) never write files; The Guild validates and writes every quest artifact from `resultText` / `structuredOutput` and writes all redacted audit logs inside `exec`.
* **Adapter-side envelope & schema normalization:** Each adapter unwraps its CLI's output envelope into `resultText` and `structuredOutput`. If a CLI lacks native JSON Schema enforcement, its adapter injects the schema into the prompt and extracts the JSON payload before returning it for host validation.
* **Sandboxed Artificer + Gauntlet separation:** `workspace_write` runs the coding CLI in its workspace-edit sandbox mode without granting an explicit permission-bypass flag; compilation and tests execute via The Guild's Gauntlet. Because CLI sandboxes vary across vendors and prompt directives are probabilistic, every `workspace_write` run is backed by deterministic post-run Git audits.
* **Artificer directive precedence:** Artificer prompts instruct the agent to disregard target-repo `AGENTS.md` directives about running Docker commands, creating Git commits, pushing branches, editing handoff logs, or opening PRs (enforced post-run by Git audits).
* **Defense-in-depth post-run audit:** After every target-repo `read_only` role (`sage`, `goldfish`, `paladin`), The Guild asserts zero working-tree mutations and unchanged `HEAD` (`bard` runs in the quest directory and does not touch the target repository). After every `workspace_write` role, The Guild audits `baseSha..HEAD` (rejecting unauthorized commits), the working tree against effective `protectedPaths` (automatically unioning `manifest.protectedPaths` with every configured `handoffHooks[].path` so LLM roles cannot edit handoff logs even if omitted from `protectedPaths`), and newly introduced ignored files against secret-file patterns (`.env*`, `*.pem`, `*.key`, exempting `.env.example`/`.env.sample`). Only the deterministic control-plane hook runner in `PR_PUBLISHING` is authorized to write to configured `handoffHooks[].path` targets. All automated host Git commands disable local repository hooks and commit signing.
* **Non-blocking Artificer summary:** Artificer returns plain-text summary prose (no blocking structured-output gate); The Guild derives changed files deterministically from Git diff.

### 6. Configuration Split: Portable Repo Manifest vs. Workstation Config

Repository rules live in a portable manifest stored inside The Guild (`the-guild/repos/<name>.json`, or passed via `--config <path>`), leaving zero Guild files in target repositories. Gauntlet commands use explicit `argv` `string[]` arrays rather than shell strings so no shell tokenization is required under `shell: false`.

**Portable Repository Manifest (`the-guild/repos/<name>.json`):**

```json
{
  "schemaVersion": 1,
  "name": "<repo-slug>",
  "baseBranch": "main",
  "branchTemplate": "feature/issue-{issue_number}-{slug}",
  "commitStyle": "conventional",
  "defaultLenses": ["zoom-out", "design", "readiness"],
  "goldfishConcurrency": 1,
  "paladinEnabled": false,
  "illusionistEnabled": false,
  "contextFiles": ["AGENTS.md", "docs/design.md"],
  "contextExcludeDirs": [],
  "protectedPaths": [
    ".github/workflows/**",
    "docker-compose*.yml",
    "**/Dockerfile*",
    "Makefile",
    "scripts/**"
  ],
  "testFilePatterns": ["test/**", "*_test.*", "*.test.*"],
  "retryLimits": { "spec": 5, "illusionist": 3, "gauntlet": 3, "paladin": 2, "prRework": 2, "maxArtificerAttempts": 5 },
  "timeoutsSec": { "sage": 300, "goldfish": 240, "illusionist": 300, "artificer": 600, "paladin": 240, "gauntlet": 300, "bard": 240 },
  "artificerParallel": {
    "enabled": false,
    "maxWorkers": 2,
    "maxPlanRetries": 2,
    "plannerTimeoutSec": 180,
    "workerTimeoutSec": null,
    "fallbackToSingle": true,
    "minFilesForWaves": null
  },
  "artificerSandbox": {
    "enabled": false,
    "image": null,
    "containerRepoPath": "/workspace",
    "containerPromptDir": "/guild-prompt",
    "network": null,
    "user": "auto",
    "cpus": null,
    "memory": null,
    "pidsLimit": 256,
    "readOnlyRootfs": false,
    "dropCapabilities": true,
    "disableAdapterInnerSandbox": false,
    "env": {}
  },
  "worktree": {
    "enabled": false,
    "cleanupOn": "pr_opened",
    "maxSlots": 16
  },
  "handoffHooks": [
    {
      "name": "progress-log",
      "path": "docs/notes/progress.md",
      "mode": "prepend_after_marker",
      "marker": "<!-- GUILD:HANDOFF -->",
      "template": "\n## {{date}} — Issue #{{issue_number}}: {{issue_title}}\n\n{{pr_summary}}\n\n### Verification ({{gauntlet_verdict}})\n{{gauntlet_results}}\n",
      "createIfMissing": false
    }
  ],
  "gauntlet": {
    "preflightCmd": ["<optional>", "<preflight>", "<argv>"],
    "commands": [
      { "name": "test", "cmd": ["<test>", "<argv>"], "required": true, "continueOnFail": true },
      { "name": "compile-strict", "cmd": ["<compile>", "<argv>"], "required": true }
    ]
  }
}
```

**Declarative Handoff-Log Hooks (`handoffHooks`, optional, default `[]`):**

* **Schema:** Each entry accepts only `name` (optional string, defaulting to normalized `path`), `path` (required exact repo-relative file path; rejects traversal, absolute paths, Windows drive prefixes, globs, `.git`, and forbidden secret files), `mode` (`"prepend_after_marker"` or `"append"`), `marker` (required non-empty string for `"prepend_after_marker"`, forbidden for `"append"`), `template` (required non-empty string), and `createIfMissing` (optional boolean, default `false`; rejected when `true` with `"prepend_after_marker"`).
* **Supported `{{placeholder}}` variables (13):** `quest_id`, `issue_number`, `issue_title`, `issue_url`, `branch_name`, `pr_title`, `pr_summary`, `gauntlet_verdict`, `gauntlet_results`, `changed_files`, `modified_tests`, `date` (UTC `YYYY-MM-DD`), and `timestamp` (UTC ISO-8601). Unknown or malformed placeholders fail `validateManifest` with `SCHEMA_VIOLATION`, and rendering performs single-pass substitution (preventing recursive expansion) followed by secret redaction (`redact`).
* **Control-plane execution & protection:** Hooks run deterministically (non-LLM, zero shell execution) inside `PR_PUBLISHING` before `createSquashedCommit` with component-by-component symlink/path containment, transactional in-memory validation (zero partial writes on failure), control-plane write auditing (failing closed on `.gitignore`d targets, missing markers, missing files, or path escapes into `BLOCKED_DM`), and automatic union into Artificer's effective `protectedPaths` (`getEffectiveProtectedPaths`) across single mode, wave planning, parallel workers, and post-merge audits.

**Workstation-Local Configuration (`the-guild/guild.local.json`, gitignored):**

Machine-specific checkout paths, host Git global transport flags (prepended before Git subcommands), default adapter/model/effort overrides, `goldfishConcurrency`, `worktree`, `artificerParallel`, `artificerSandbox` (including workstation-only `passthroughEnv` and `mounts` forbidden in portable manifests), cost-tiered `roleOverrides`, adapter `binaryPath`/`containerBinaryPath` overrides, and extra secret environment variable names live strictly in `guild.local.json` (overridable via CLI flags):

```json
{
  "schemaVersion": 1,
  "defaultAdapter": "agy",
  "model": null,
  "effort": null,
  "goldfishConcurrency": null,
  "secretEnvVars": [],
  "worktree": {
    "enabled": false,
    "rootDir": null,
    "cleanupOn": "pr_opened",
    "maxSlots": 16
  },
  "artificerParallel": {
    "enabled": false,
    "maxWorkers": 2,
    "minFilesForWaves": 4
  },
  "artificerSandbox": {
    "enabled": false,
    "image": null,
    "user": "auto",
    "passthroughEnv": [],
    "mounts": []
  },
  "roleOverrides": {
    "sage": { "model": null, "effort": "high" },
    "goldfish": { "model": null, "effort": "high" },
    "illusionist": { "model": null, "effort": "medium" },
    "artificerPlanner": { "model": null, "effort": "high" },
    "artificer": { "model": null, "effort": "medium" },
    "artificerWorker": { "model": null, "effort": "low" },
    "artificerFix": { "model": null, "effort": "low" },
    "paladin": { "model": null, "effort": "medium" },
    "bard": { "model": null, "effort": "medium" }
  },
  "adapters": {
    "agy": { "binaryPath": null, "containerBinaryPath": null },
    "claude": { "binaryPath": null, "containerBinaryPath": null },
    "codex": { "binaryPath": null, "containerBinaryPath": null },
    "gemini": { "binaryPath": null, "containerBinaryPath": null }
  },
  "repos": {
    "<repo-slug>": {
      "repoPath": "<local-checkout-path>",
      "gitGlobalArgs": []
    }
  }
}
```

### 7. Versioned `events.jsonl` Chronicle & Offline Bard

Every state transition, sub-step completion, Gauntlet run, and human decision appends one compact, redacted JSON line to `events.jsonl`:

```json
{
  "schemaVersion": 1,
  "seq": 14,
  "ts": "2026-12-02T15:00:00Z",
  "questId": "ticket-rush-issue-4-20261202-150012-a1b2",
  "eventType": "gauntlet_failed",
  "fromState": "GAUNTLET",
  "toState": "IMPLEMENTING",
  "actor": "guild",
  "adapter": null,
  "attempt": 1,
  "status": "fail",
  "durationMs": 4120,
  "gitShaBefore": "e3fcdb4",
  "gitShaAfter": "e3fcdb4",
  "summary": "test suite failed: EventArbiter.hold/4 undefined arity",
  "artifactRefs": [
    { "name": "gauntlet_log", "path": "logs/gauntlet-1.log", "sha256": "..." }
  ]
}
```

Bulky outputs (raw CLI streams, diffs, attempt patches, full test logs) live in sidecar files referenced by relative path + SHA-256. The offline **Bard** indexes narrative milestones directly by `eventType` (`goldfish_completed`, `spec_revised`, `gauntlet_failed`, `gauntlet_passed`, `paladin_reviewed`, `pr_opened`) alongside `spec.md`, `artifacts/goldfish-summary.md`, and saved `artifacts/attempt-*.patch` diffs.

### 8. Implemented Post-MVP Subsystems

The following production subsystems extend the baseline MVP architecture described above:

* **Multi-adapter layer (`agy`, `claude`, `codex`, `gemini`, `mock`):** `SUPPORTED_ADAPTERS` (`src/core/validators.mjs`) and `ADAPTER_FACTORIES` (`src/adapters/index.mjs`) register all 5 adapters behind the normalized `AgentAdapter` contract, sharing binary/shim resolution and parsing helpers in `src/adapters/shared.mjs` alongside `src/adapters/{claude,codex,gemini}.mjs`, envelope fixtures (`test/fixtures/{claude,codex,gemini}-envelope.fixtures.json`), and unit suites (`test/{adapter-shared,claude-adapter,codex-adapter,gemini-adapter}.test.mjs`). `defaultAdapter` is validated against `SUPPORTED_ADAPTERS`.
* **Parallel quests (`git worktree`), Docker Compose overrides & `guild gc`:** Opt-in per-quest worktree isolation (`worktree` in `validateManifest`/`validateLocalConfig`, `DEFAULT_WORKTREE_CONFIG`, CLI `--worktree`/`--no-worktree`) uses atomic slot leases (`quests/<repo-slug>/leases/slot-<N>.json`, `acquireWorktreeLease`/`releaseWorktreeLease`) and async repository Git metadata locking (`withRepoGitLock` in `src/core/store.mjs`). `src/core/docker-compose.mjs` generates isolated project names, port-offset overrides, and container `.git` mount configs with teardown via `teardownDockerComposeProject` (`src/core/process.mjs`). Disk pruning is implemented by `src/commands/gc.mjs` and `src/core/gc.mjs`, covered by `test/{gc,docker-compose,worktree-parallel}.test.mjs`.
* **Wave-based parallel Artificer execution (`artificerParallel`):** Opt-in wave planning and parallel leaf workers are defined by `schemas/wave-plan.schema.json`, `DEFAULT_ARTIFICER_PARALLEL` (`enabled`, `maxWorkers`, `maxPlanRetries`, `plannerTimeoutSec`, `workerTimeoutSec`, `fallbackToSingle`, `minFilesForWaves`), prompts `prompts/roles/{artificer-plan,artificer-worker,artificer-fix}.md`, `roleOverrides` (`artificerPlanner`, `artificerWorker`, `artificerFix`), CLI flags (`--parallel`, `--no-parallel`, `--max-workers`, `--worker-model`, `--worker-effort`), chronicle events (`wave_plan_ready`, `wave_started`, `worker_completed`, `wave_checkpointed`), and `test/artificer-parallel.test.mjs`.
* **Bounded parallel Goldfish lenses (`goldfishConcurrency`):** `DEFAULT_GOLDFISH_CONCURRENCY = 1`, `MAX_GOLDFISH_CONCURRENCY = 4`, and `isValidGoldfishConcurrency` (`src/core/validators.mjs`) allow opting into bounded concurrent Goldfish lens execution via manifest/local config or `--goldfish-concurrency <N>` on `start`/`revise`/`resume`, guarded by FIFO store locks (`withQuestStoreLock` and `appendEventSerialized` in `src/core/store.mjs`) and covered by `test/goldfish-parallel.test.mjs`.
* **16-bit RPG Guild Hall Visual Observer (`guild ui`):** Optional, strictly read-only local web observer implemented in `src/observer/{command,reader,server,watcher}.mjs` and `src/observer/public/{app,markdown,sprites,viewmodel}.js` + `{index.html,styles.css}`. Launched via `npm run ui` or `guild ui [--port] [--host] [--quest] [--repo] [--poll-ms] [--open]`, with tests in `test/observer-{markdown,reader,server}.test.mjs`.
* **CLI persona animations & automatic Issue/PR comments:** Interactive TTY stage-card animations live in `src/cli/{animator,personas}.mjs` (opt-out via `--no-anim`, tested in `test/cli-{animation-integration,animator,personas}.test.mjs`). Automated milestone comments on GitHub Issues/PRs live in `src/core/comments.mjs` (opt-out via `--no-comments`, deduplicated via `state.postedComments`, tested in `test/comments.test.mjs`).
* **Fail-fast static verification toolchain:** Keeps zero runtime `dependencies` while adding `devDependencies` (`@types/node`, `oxlint`, `typescript`) and `tools/check.mjs` powering `npm run lint`, `npm run typecheck`, `npm run test:unit`, `npm run test`, and `npm run check`. `repos/the-guild.json` runs the 4-stage fail-fast Gauntlet pipeline (`lint` -> `typecheck` -> `test:unit` -> `test`) across 14 opted-in `// @ts-check` `.mjs` modules (`src/adapters/{claude,codex,gemini,index,shared}.mjs`, `src/core/{github,sandbox,store,types,usage,validators}.mjs`, `tools/{acp-client,bench-acp,check}.mjs`), covered by `test/static-checks.test.mjs`.

---

## Non-Functional Requirements

* **Security & Privacy:**
  * **Allowlisted environment & host-layer SCM credential neutralization:** Agent subprocesses receive only required OS variables, adapter-declared `requiredEnvVars()` (`passthrough` + `secret`, with `secret` values >= 8 chars auto-registered for redaction), and host-level Git/SSH/GitHub overrides (`XDG_CONFIG_HOME`, `GIT_CONFIG_NOSYSTEM`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_TERMINAL_PROMPT`, `SSH_AUTH_SOCK`, plus `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_COUNT` on Git >= 2.32) that block host credential helpers, SSH key discovery, and GitHub CLI config access. Host Git operations disable repo-local hooks via an empty hooks directory and disable interactive commit signing. Opt-in containerized Artificer sandboxing (`artificerSandbox` in `src/core/sandbox.mjs`, Issue #7) adds kernel-level Linux container isolation (`docker run --rm --init`, `--cap-drop=ALL`, `no-new-privileges`, read-only `.git` masking across standard checkouts and linked worktrees, and `-e KEY` secret forwarding without argv exposure) for `workspace_write` turns.
  * **Orchestrator-only SCM operations:** GitHub CLI and Git push/PR actions execute solely inside The Guild's control plane.
  * **Protected paths, ignored secrets, & commit audit:** After every write-scoped run, The Guild verifies no files matching `protectedPaths` (case-insensitively on Windows) were modified across `baseSha..HEAD` or the working tree, rejects unauthorized agent commits, and rejects newly introduced ignored secret files (`.env*`, `*.pem`, `*.key`, excluding `.env.example`/`.env.sample`).
  * **Stateful secret redaction:** A deterministic line- and multi-line-block-aware scrubber removes common credential patterns, database credentials in URLs (`postgres://`, `postgresql://`), private key blocks, `GH_TOKEN`/`GITHUB_TOKEN`, and registered secret environment variable values (including JSON-escaped and URL-encoded variants for secrets >= 8 chars) before writing `events.jsonl`, sidecar logs, `context-pack.md`, GitHub PR bodies, or Bard inputs—retaining an overlap tail window on bounded buffer flushes so matched secret patterns spanning chunk or line-cap boundaries are still detected.
* **Performance & Token Economics:**
  * Bounded (64 KB), priority-truncated, dynamically refreshed `context-pack.md` reduces repeated repository file reads across fresh subprocesses without serving stale trees or truncating target plan sections.
  * Sequential Goldfish lenses by default (`goldfishConcurrency = 1`; opt-in bounded concurrency `1..4` serialized via `withQuestStoreLock` / `appendEventSerialized`) with sub-step checkpointing and bounded `rate_limited` backoff mitigate 429 burst spikes and avoid re-running already-completed sub-steps after quota pauses.
  * Gauntlet `continueOnFail` ordering collects both test failures and strict-compile warnings in one attempt, preserving tail lines inside equal byte shares of the 12 KB error excerpt so compiler warnings do not crowd out test failures.
* **Rollout, Rollback & Crash Recovery:**
  * Single-source atomic `state.json` writes (written before `events.jsonl` append, with bounded Windows NTFS rename retries and startup repair truncating any incomplete trailing JSONL line), ephemeral checkpoint commits (`baseSha` / `lastCheckpointSha`), external quest-store rollback archives, and plumbing-based idempotent `PR_PUBLISHING` sub-steps preserve recoverable quest state and clean rollback after interrupts, timeouts, or network failures (abrupt power loss mid-Git-write may still leave `.git/index.lock` requiring manual removal).
  * Full child process-tree termination prevents orphaned CLI processes, and Docker container labeling enables best-effort cleanup of orphaned test containers on timeout or abort.
  * Two-tier checkout locking (`.proc.lock` + persistent `active-checkout.json` lease) and clean-base-branch preflight prevent concurrent quests or manual branch switches from corrupting an active checkout.

---

## Risks, Limits & Mitigations

| Risk / Limit | Impact | Mitigation / Accepted Residual Risk |
| :--- | :--- | :--- |
| **Prompt injection via GitHub Issues or repo files** | Malicious issue text could instruct an agent to exfiltrate local files or bypass guidelines. | MVP targets developer-owned private/trusted repositories; DM reviews `spec.md` at Checkpoint 1 before any write-scoped run, SCM credentials are neutralized, and `protectedPaths`/ignored-secret audits run post-edit. |
| **LLM test weakening (reward-hacking) when Paladin is off** | Artificer could alter existing test assertions so Gauntlet passes without fixing the defect. | Default `protectedPaths` guard build/CI/Docker definitions; `PR_PUBLISHING` lists all modified pre-existing test files prominently in the PR body for Checkpoint 2 DM inspection; `--with-paladin` is available on demand. |
| **In-place `.git/` tampering under host execution** | A write-scoped agent running on the host could theoretically modify `.git/hooks` or `.git/config`. | Automated Guild Git commands disable local hooks (empty hooks dir) and commit signing; opt-in containerized Artificer sandboxing (`artificerSandbox`, Issue #7) adds kernel-enforced filesystem isolation and read-only `.git` masking for `workspace_write` turns. |
| **Upstream coding-agent CLI flag or JSON-envelope drift** | An `agy` update could change `--output-format json` fields or sandbox flags, breaking runs. | Isolated inside the `agy` adapter behind normalized `{ resultText, structuredOutput }` with `guild doctor` probe verification and unit-test envelope fixtures. |
| **Context-window limits on large repositories** | Multi-thousand-line plans (e.g., `ticket-rush`'s ~120 KB plan) or massive diffs exceed prompt budgets. | `context-pack.md` enforces a 64 KB cap with priority truncation (embedding TOC + line numbers for files > 16 KB); Gauntlet excerpts cap at 12 KB; agents inspect specific files on demand. |
| **Single-workstation concurrency & `quests/` disk growth** | Default in-place mode allows one quest per repository checkout lease at a time, and archived logs/patches accumulate on disk. | Opt-in per-quest `git worktree` isolation (`worktree.enabled` / `--worktree`, slot leases `leases/slot-<N>.json`, `withRepoGitLock`, Docker Compose port/project overrides and teardown) enables parallel quests, and `guild gc` safely prunes terminal quests, aged logs/archives, and orphaned worktrees/Compose runtime dirs. |

---

## Alternatives Considered

### Alternative A: `ngrok` Tunnel + Inbound GitHub Webhooks

* **Pros:** Near-real-time triggering within seconds of opening or labeling a GitHub Issue.
* **Cons:** Exposes an inbound HTTP endpoint on the Windows workstation (requiring HMAC signature validation and retry queuing), suffers free-tier URL churn, and silently drops events whenever the laptop sleeps or restarts.
* **Reason for Rejection:** Real-time triggering is unnecessary for an on-demand single-developer workflow; selecting issues directly via `gh` CLI removes inbound attack surface and dropped-event failure modes.

### Alternative B: LangChain / AutoGen Orchestrator Calling Raw LLM APIs

* **Pros:** Direct control over prompt payloads, token counts, and model API calls across providers via SDK wrappers.
* **Cons:** Requires building and maintaining custom file-editing, diffing, terminal-execution, and context-compaction harnesses that coding-agent CLIs already provide; introduces Python and heavy framework dependencies not installed on the host.
* **Reason for Rejection:** Wrapping coding-agent CLIs behind a thin adapter avoids vendor lock-in without rebuilding a custom coding harness from scratch.

### Alternative C: Continuous LLM Observer Agent (Live Monitoring)

* **Pros:** Could summarize inter-agent reasoning in real time as each turn completes.
* **Cons:** Multiplies token spend and wall-clock latency on every stage transition while mostly paraphrasing routine execution logs.
* **Reason for Rejection:** Deterministic zero-token `events.jsonl` logging by The Guild plus an offline, on-demand **Bard** pass (`guild bard <quest-id>`) captures the same milestones at a fraction of the cost.

### Alternative D: GitHub Issue Comments, Draft PR, or Custom Local Web UI for Checkpoint 1

* **Pros:** Draft PRs provide GitHub's native line-by-line comment UI; a custom local web UI offers visual buttons and comment threads locally.
* **Cons:** GitHub Issue comments lack line-level review ergonomics for multi-page specs; Draft PRs add Git/GitHub ceremony during early spec iteration; building a custom local web UI is a separate product that delays MVP delivery and increases maintenance overhead.
* **Reason for Rejection:** Reviewing `spec.md` directly in the developer's existing editor with `guild quest revise` (exact diff feedback) and `guild quest approve` delivers line-level critique locally with zero UI code and zero background server.

### Alternative E: Autonomous LLM QA Agent and Agent-Owned Git/PR Operations

* **Pros:** Closer to a literal multi-agent org chart where every role is an LLM persona.
* **Cons:** Lets an LLM self-report passing tests (risking hallucinated green builds), wastes tokens running shell commands an orchestrator can execute directly, and exposes Git pushes / PR creation to stochastic CLI mistakes.
* **Reason for Rejection:** Making the **Gauntlet** (QA) deterministic and keeping Git/PR operations exclusively inside The Guild's control plane is cheaper, authoritative, and safer.

### Alternative F: `git worktree` Isolation + Docker Compose Port Overrides in MVP

* **Pros:** Keeps the primary target checkout untouched so the DM can edit another branch or run multiple quests in parallel.
* **Cons:** Fixed Compose ports (`5432`, `4000`) and named build volumes collide across sibling worktrees unless Compose overrides are built; Windows worktrees also write absolute host paths into `.git` files that break `git` inside Linux containers.
* **Reason for Rejection (MVP default):** A single-quest-at-a-time workflow using a clean in-place feature branch with a persistent checkout lease, ephemeral checkpoint commits, and external rollback archives remained the MVP default (`worktree.enabled: false`). Post-MVP opt-in `git worktree` isolation, Docker Compose overrides (`src/core/docker-compose.mjs`), slot leases (`leases/slot-<N>.json`, `acquireWorktreeLease`/`releaseWorktreeLease`, `withRepoGitLock`), `teardownDockerComposeProject`, and `guild gc` (`src/commands/gc.mjs`, `src/core/gc.mjs`) are now implemented for parallel quests.

### Alternative G: Delegating EGM Reviews to Vendor Plugin Systems

* **Pros:** Reuses existing vendor plugin definitions directly.
* **Cons:** Tightly couples the Sage stage to vendor-specific plugin loaders and subagent APIs, breaking portability whenever switching to a CLI without those plugins.
* **Reason for Rejection:** Owning EGM prompts as plain Markdown files inside The Guild and spawning fresh OS subprocesses per Goldfish lens executes the same prompt pipeline with process-level isolation across CLI adapters.

### Alternative H: Default-On Paladin & Parallel 3-Way Goldfish Bursts in MVP

* **Pros:** Runs automated pre-PR review on every run and reduces wall-clock latency when quota headroom is plentiful.
* **Cons:** Running Paladin by default duplicates Checkpoint 2 human PR review and burns quota before the core pipeline is validated; launching 3 parallel Goldfish calls spikes 429 burst rates, risks concurrent state/chronicle write races, and adds complexity without a measured sequential bottleneck.
* **Reason for Rejection (MVP default):** Keeping Paladin opt-in (`--with-paladin`, disabled by default so the structured-verdict adapter boundary is proven early with zero default quota burn) and defaulting to sequential Goldfish execution (`DEFAULT_GOLDFISH_CONCURRENCY = 1`) with sub-step checkpointing protects quota; opt-in bounded Goldfish concurrency up to `MAX_GOLDFISH_CONCURRENCY = 4` (`--goldfish-concurrency <N>`) is now implemented using FIFO serialized quest-store locks (`withQuestStoreLock`, `appendEventSerialized`).

### Alternative I: SQLite (`node:sqlite`) vs. `state.json` + `events.jsonl`

* **Pros:** A single WAL-mode SQLite database provides ACID multi-record transactions without dual-file ordering or JSONL truncation recovery.
* **Cons:** Requires `node:sqlite` (still experimental in Node 22/24) or a native addon, and makes quest state and chronicles binary rather than directly inspectable/diffable in an editor or feedable as plain text to the offline Bard.
* **Reason for Rejection:** Atomic `state.json` rename plus append-only `events.jsonl` (with startup trailing-line repair) stays human-readable, diffable, and dependency-free using stable Node built-ins.

### Alternative J: Minimal npm Libraries (`ajv`, `minimatch`) vs. Zero Third-Party Runtime Dependencies

* **Pros:** Offloads JSON Schema validation and glob matching to mature libraries without maintaining custom validation logic.
* **Cons:** Introduces `node_modules/`, lockfile maintenance, and supply-chain updates for only three small JSON shapes and Git-path globs that host `git` already evaluates natively.
* **Reason for Rejection:** Explicit JavaScript boundary validators (tested for parity against `review-report.schema.json`) plus native host `git` pathspec globs (`:(glob,icase)`) cover every MVP requirement with zero npm dependencies.

---

## Additional Resources

First target repository rules and roadmap (paths relative to `the-guild/docs/designs/the-guild.md`):

* [AGENTS.md](../../../ticket-rush/AGENTS.md)
* [2026-11-25-ticket-rush-design.md](../../../ticket-rush/docs/2026-11-25-ticket-rush-design.md)
* [2026-11-25-ticket-rush-implementation-plan.md](../../../ticket-rush/docs/plans/2026-11-25-ticket-rush-implementation-plan.md)
* [progress.md](../../../ticket-rush/docs/notes/progress.md)

---

## Future Improvements

* **Additional CLI adapters:** **Implemented.** `SUPPORTED_ADAPTERS` (`src/core/validators.mjs`) and `ADAPTER_FACTORIES` (`src/adapters/index.mjs`) now support `agy`, `claude`, `codex`, `gemini`, and `mock`, with shared helpers in `src/adapters/shared.mjs`, fixtures in `test/fixtures/{claude,codex,gemini}-envelope.fixtures.json`, and tests in `test/{adapter-shared,claude-adapter,codex-adapter,gemini-adapter}.test.mjs`.
* **Checkpoint 2 PR-comment rework loop:** On-demand polling of GitHub `CHANGES_REQUESTED` reviews into redacted `artifacts/pr-feedback.md` with `remoteHeadSha` drift detection, fast-forward rework commits, retry budgets (`retryLimits.prRework`), and non-fatal PR rework summary comments is implemented in Issue #2.
* **Declarative repo handoff-log hooks:** Opt-in portable manifest `handoffHooks` (`prepend_after_marker` / `append` templates, deterministic non-LLM execution in `PR_PUBLISHING` before squashing, secret redaction, and automatic `protectedPaths` protection against LLM edits) are implemented in Issue #3 without coupling repo-specific logic into the orchestrator; optional post-PR follow-up hooks (exposing `pr_number`/`pr_url`) remain future work if ever needed.
* **Bounded parallel Goldfish lenses:** **Implemented.** Configurable via `goldfishConcurrency` (`DEFAULT_GOLDFISH_CONCURRENCY = 1`, `MAX_GOLDFISH_CONCURRENCY = 4`) and `--goldfish-concurrency <N>`, serialized via `withQuestStoreLock` and `appendEventSerialized` (`src/core/store.mjs`), and tested in `test/goldfish-parallel.test.mjs`.
* **Illusionist visual extensions:** The text-based opt-in **Illusionist** role (`DESIGNING` stage, `design.md` wireframes & visual specs) is implemented in Issue #5; optional image/diagram export or external design-tool integrations remain future work.
* **Parallel quests via `git worktree` & `guild gc`:** **Implemented.** Includes `src/commands/gc.mjs`, `src/core/gc.mjs`, `src/core/docker-compose.mjs`, `DEFAULT_WORKTREE_CONFIG`, slot leases (`leases/slot-<N>.json`, `acquireWorktreeLease`/`releaseWorktreeLease`, `withRepoGitLock`), `teardownDockerComposeProject`, CLI flags `--worktree`/`--no-worktree` and `guild gc`, and `test/{gc,docker-compose,worktree-parallel}.test.mjs`.
* **ACP transport (`agy acp`):** Evaluated in [Issue #8 ACP Transport Evaluation](../evaluations/issue-8-acp-transport.md) alongside a reusable control-plane-compatible spike client and benchmark harness (`tools/acp-client.mjs`, `tools/bench-acp.mjs`). Production adoption in `src/adapters/agy.mjs` is currently **deferred** pending live workstation benchmarks: keeping single-shot `--print --output-format json` preserves OS process isolation, native `--json-schema`, `--print-timeout`, and simple redaction, while `--output-format stream-json` is the preferred low-complexity streaming baseline if only sub-turn progress streaming is needed (and any future ACP adoption must remain strictly ephemeral, 1 process per invocation, behind a new bidirectional `src/core/process.mjs` primitive).
* **Containerized Artificer sandboxing:** Opt-in Docker-backed containerized execution for `workspace_write` Artificer turns (`src/core/sandbox.mjs`, read-only `.git` masking across standard checkouts and linked worktrees, allowlisted `-e KEY` env forwarding, `guild.quest=<questId>` container labeling and lifecycle cleanup, CLI `--sandbox`/`--no-sandbox`/`--sandbox-image` overrides, and `guild doctor` preflight verification) is implemented in Issue #7.
* **16-bit RPG Guild Hall UI (Visual Observer):** **Implemented.** Optional, strictly read-only local web UI (`npm run ui` / `guild ui [--port] [--host] [--quest] [--repo] [--poll-ms] [--open]`) in `src/observer/{command,reader,server,watcher}.mjs` and `src/observer/public/{app,markdown,sprites,viewmodel}.js` + `{index.html,styles.css}`, tested in `test/observer-{markdown,reader,server}.test.mjs`.
* **Parallel wave-based Artificer (`artificerParallel`), CLI animations & Issue/PR comments:** **Implemented.** Wave execution (`schemas/wave-plan.schema.json`, `DEFAULT_ARTIFICER_PARALLEL`, `prompts/roles/{artificer-plan,artificer-worker,artificer-fix}.md`, `roleOverrides`, wave events, CLI wave flags, `test/artificer-parallel.test.mjs`), CLI persona animations (`src/cli/{animator,personas}.mjs`, `--no-anim`, `test/cli-{animation-integration,animator,personas}.test.mjs`), and automatic Issue/PR comments (`src/core/comments.mjs`, `--no-comments`, `state.postedComments`, `test/comments.test.mjs`).

---

## Detailed Implementation Plan

All Guild source files live in a new standalone Git repository at `<path-to>/the-guild`. Target repository `../ticket-rush` receives zero Guild runtime files, custom Git refs, or committed Guild state; only merging its Phase 3 PR into `origin/main`, syncing local `main`, and opening a thin GitHub Issue are required prerequisites for MVP validation.

### Phasing & Incremental Checkpoints

Implementation is partitioned into five incremental phases so the repository remains syntax-valid and unit-tested after each phase:

1. **Phase 1 — Package Scaffolding & Pure Core Utilities:** Create `the-guild/package.json`, `the-guild/.gitignore`, `the-guild/README.md`, `the-guild/schemas/review-report.schema.json`, core modules (`src/core/{validators,redactor,process,store,context-pack}.mjs`), `src/config/manifest.mjs`, test fixtures (`test/fixtures/review-report.fixtures.json`, `test/fixtures/agy-envelope.fixtures.json`), and unit suites `test/validators.test.mjs`, `test/redactor.test.mjs`, `test/store.test.mjs`, `test/config-context.test.mjs`. Original MVP checkpoint: `node --check` and all 4 Phase 1 suites pass (`0 failures`); current repo uses the fail-fast `tools/check.mjs` toolchain (`oxlint`, `tsc --noEmit`, `test:unit`, `test`).
2. **Phase 2 — SCM, GitHub & Deterministic Gauntlet:** Create `the-guild/src/core/git.mjs`, `the-guild/src/core/github.mjs`, `the-guild/src/core/gauntlet.mjs`, `the-guild/test/git.test.mjs`, and `the-guild/test/gauntlet.test.mjs`. Checkpoint: Phase 1–2 suites pass (`6` suites, `0 failures`).
3. **Phase 3 — Vendor-Agnostic Adapters:** Create `the-guild/src/adapters/index.mjs`, `the-guild/src/adapters/agy.mjs`, `the-guild/src/adapters/mock.mjs`, and `the-guild/test/agy-adapter.test.mjs`. Checkpoint: Phase 1–3 suites pass (`7` suites, `0 failures`).
4. **Phase 4 — Prompts, Roles, FSM Engine & CLI Commands:** Current repository contains 14 prompt files (`prompts/egm/*` (7) + `prompts/roles/*` (7)), 5 role modules (`src/roles/{artificer,bard,illusionist,paladin,sage}.mjs`), `src/fsm/engine.mjs`, command modules (`src/commands/{bard,doctor,gc,quest}.mjs`), `bin/guild.mjs`, and 35 test suites across `test/*.test.mjs` (plus 5 fixtures in `test/fixtures/`).
5. **Phase 5 — Repository Configuration & First Boss E2E Validation:** Create `the-guild/repos/ticket-rush.json`, `the-guild/repos/the-guild.json`, and `the-guild/guild.local.example.json` (plus local gitignored `the-guild/guild.local.json`), merge/sync `../ticket-rush` `main`, open the Phase 4 GitHub Issue, pass `guild doctor`, and defeat Phase 4 end-to-end.

---

### Target Files to Create

#### Phase 1 Files

1. **`the-guild/package.json` (Create)** — [package.json](../../package.json)
   * Declare `"name": "the-guild"`, `"type": "module"`, `"engines": { "node": ">=22.0.0" }`, zero third-party runtime `dependencies`, `"bin": { "guild": "./bin/guild.mjs" }`, and `"scripts"`. Current production `package.json` adds `devDependencies` (`@types/node`, `oxlint`, `typescript`) and scripts `lint`, `typecheck`, `test:unit`, `test`, `check`, and `ui` powered by `tools/check.mjs`.
2. **`the-guild/.gitignore` (Create)** — [.gitignore](../../.gitignore)
   * Ignore `quests/`, `guild.local.json`, `.runtime/`, `*.log`, `.env`, and `node_modules/` so quest artifacts, workstation-local settings, ephemeral runtime isolation directories, raw logs, `.env` secrets, and third-party directories are not committed.
3. **`the-guild/README.md` (Create)** — [README.md](../../README.md)
   * Document Windows/POSIX prerequisites (`node >= 22`, `git >= 2.24`, `gh`, `docker`, coding-agent CLIs: `agy`, `claude`, `codex`, `gemini`), the RPG-to-engineering role table, all `guild` CLI subcommands/exit codes, portable `repos/<name>.json` vs. local `guild.local.json`, and Checkpoints 1 & 2.
4. **`the-guild/schemas/review-report.schema.json` (Create)** — [review-report.schema.json](../../schemas/review-report.schema.json)
   * Define `{ verdict: "APPROVE"|"REQUEST_CHANGES", summary: string, findings: [{ severity: "blocker"|"major"|"nit", file: string, line?: integer, issue: string, fix: string }] }`, passed via `outputSchemaPath` when opt-in Paladin runs.
5. **`the-guild/src/core/validators.mjs` (Create)** — [validators.mjs](../../src/core/validators.mjs)
   * Export `validateManifest(obj)`, `validateLocalConfig(obj, { fromFile = true } = {})`, `validateReviewReport(obj)` returning `{ ok: true, value }` or `{ ok: false, code: "SCHEMA_VIOLATION", errors: [{ path, message }] }`.
   * Built-in defaults injected during manifest normalization when optional fields are omitted: `contextFiles: []`, `protectedPaths: [".github/workflows/**", "docker-compose*.yml", "**/Dockerfile*", "Makefile", "scripts/**"]`, `defaultLenses: ["zoom-out", "design", "readiness"]`, `goldfishConcurrency: 1`, `paladinEnabled: false`, `testFilePatterns: ["test/**", "*_test.*", "*.test.*"]`, `retryLimits: { spec: 5, illusionist: 3, gauntlet: 3, paladin: 2, prRework: 2, maxArtificerAttempts: 5 }`, `timeoutsSec: { sage: 300, goldfish: 240, illusionist: 300, artificer: 600, paladin: 240, gauntlet: 300, bard: 240 }`, `DEFAULT_ARTIFICER_PARALLEL`, `DEFAULT_WORKTREE_CONFIG`, and `DEFAULT_ARTIFICER_SANDBOX` (rejecting host-only `mounts`/`passthroughEnv` in portable manifests and validating `RESERVED_SANDBOX_ENV_KEYS` so SCM/OS/Docker keys cannot be overridden). Allowed `defaultLenses` items: `"zoom-out" | "design" | "readiness" | "combined"`. `validateManifest` requires `schemaVersion === 1`, non-empty `name`, `baseBranch`, `branchTemplate`, `commitStyle === "conventional"`, and `gauntlet.commands` (each element requiring non-empty `name` and non-empty `string[]` `cmd`, defaulting `{ required: true, continueOnFail: false }`; optional `preflightCmd` must be non-empty `string[]`).
   * `validateLocalConfig(obj, { fromFile = true } = {})` requires `schemaVersion === 1` when `fromFile === true` (defaults to `1` on absent-file `{}`), injects defaults `{ defaultAdapter: "agy", model: null, effort: null, secretEnvVars: [], adapters: {}, repos: {} }`, validates `secretEnvVars` as `string[]`, and validates each `repos[k]` as `{ repoPath?: string, gitGlobalArgs?: string[] }`.
   * Export `validateMarkdownArtifact(text)` -> `{ ok: true, markdown }` or `{ ok: false, errors: string[] }`: normalizes `CRLF -> LF`, strips a single outer ```` ```markdown ... ``` ```` or ```` ```md ... ``` ```` code fence if it wraps the entire response, and rejects if non-whitespace character count `< 40` OR no line matches `/^#\s+\S+/m`.
   * Export `findUnresolvedCheckpoints(specMarkdown)` -> `string[]`: scans line-by-line outside fenced code blocks (` ``` ` / `~~~`), excluding lines inside any section matching `/^##\s+(Post-PR|DM Checklist)\b/i` until the next H1/H2 heading, and returns any line containing `🛑`.
6. **`the-guild/src/core/redactor.mjs` (Create)** — [redactor.mjs](../../src/core/redactor.mjs)
   * Export `redact(text, secretValues)` and `createRedactingLineTransform(secretValues)`: strips `(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}`, `github_pat_[A-Za-z0-9_]{20,}`, `\bsk-[A-Za-z0-9_-]{16,}`, `AIza[0-9A-Za-z_-]{20,}`, `\bya29\.[A-Za-z0-9._-]{20,}`, `Bearer\s+[A-Za-z0-9._~+/=-]{8,}`, `(?:postgres|postgresql):\/\/[^:\s]+:[^@\s]+@` (replacing `user:pass` with `[REDACTED]`), and multi-line `-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`.
   * Matches literal, `JSON.stringify(val).slice(1, -1)`, and `encodeURIComponent(val)` forms for registered secret env values (`>= 8`-char minimum length guard; `GH_TOKEN`/`GITHUB_TOKEN` always registered when set).
   * `createRedactingLineTransform` buffers incomplete trailing lines up to a `65536`-byte cap (retaining a `256`-byte tail overlap window on forced flush, flushing remainder on EOF) and buffers active PEM blocks up to a `32768`-byte PEM cap before flushing redacted lines.
7. **`the-guild/src/core/process.mjs` (Create)** — [process.mjs](../../src/core/process.mjs)
   * Export `ensureRuntimeDirs(guildRoot)` creating gitignored `the-guild/.runtime/{empty-gh-config,empty-gitconfig-dir,empty-hooks,empty-git-mask-dir,wt,quest-wt,compose}`, empty `the-guild/.runtime/empty-gitconfig`, and 0-byte regular file `the-guild/.runtime/empty-git-mask-file` (used for read-only `.git` masking inside containerized Artificer sandboxes) on demand.
   * Export `withSystemCaNodeOptions(env = process.env)` injecting `--use-system-ca` into `NODE_OPTIONS` when supported by the current Node.js runtime without overwriting existing flags or duplicating it.
   * Export `buildAgentEnv({ baseEnv, requiredEnvVars, runtimeDirs, secretEnvNames })` -> `{ env, secretValues }`: forwards Windows/POSIX OS vars (`PATH`, `SYSTEMROOT`, `TEMP`, `TMP`, `TMPDIR`, `HOME`, `LOCALAPPDATA`, `USERPROFILE`, `APPDATA`, `COMSPEC`, `PATHEXT`), proxy vars (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and lowercase variants), corporate TLS/CA vars (`ALLOWED_TLS_VARS`: `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GRPC_DEFAULT_SSL_ROOTS_FILE_PATH`), and adapter `requiredEnvVars.passthrough` + `requiredEnvVars.secret` (auto-registering `secret` values >= 8 chars plus `secretEnvNames` into `secretValues`). Injects SCM/SSH neutralizers compatible with both Git `>= 2.24` and Git `>= 2.32`: `GH_CONFIG_DIR=runtimeDirs.emptyGhConfig`, `GIT_CONFIG_NOSYSTEM=1`, `XDG_CONFIG_HOME=runtimeDirs.emptyGitConfigDir`, `GIT_CONFIG_GLOBAL=runtimeDirs.emptyGitConfigFile`, `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=""`, `SSH_AUTH_SOCK=""`, `GIT_SSH_COMMAND` (`cmd /c exit 1` on Windows / `false` on POSIX), `GIT_CONFIG_COUNT="2"`, `GIT_CONFIG_KEY_0="credential.helper"`, `GIT_CONFIG_VALUE_0=""`, `GIT_CONFIG_KEY_1="core.sshCommand"`, `GIT_CONFIG_VALUE_1=<same failing ssh cmd>`.
   * Export `killProcessTree(pid)`: on Windows spawns `taskkill /PID <pid> /T /F`, treating exit `128` or "not found" as non-fatal already-exited PID; on POSIX calls `process.kill(-pid, "SIGKILL")` ignoring `ESRCH`.
   * Export `spawnProcess({ command, args, cwd, env, stdinText = null, timeoutMs, stdoutFile = null, stderrFile = null, secretValues, onVerboseLine = null })` -> `{ exitCode, durationMs, timedOut, aborted?, stdoutText, stderrText }`: resolves Windows binaries (rejecting `.cmd`/`.bat` shims under `shell: false`), pipes `stdinText`, captures in memory up to a `4 MB` safety cap while streaming redacted lines to `stdoutFile`/`stderrFile` when non-null (and `process.stderr` when `onVerboseLine` is enabled), and calls `killProcessTree` on timeout or `AbortSignal`.
   * Export `createAdapterExec({ cwd, env, secretValues, logDir = null, logPrefix = "cmd", onVerboseLine = null })` returning `async exec({ command, args, stdinText = null, timeoutMs, logName = null, signal = null })` (invoking `spawnProcess` with optional `logDir`/`logPrefix`/`logName` paths so `doctor` probes run with null log files and adapters never write unredacted log files directly), plus `cleanupDockerContainers(questId)` (best-effort `docker ps -q --filter label=guild.quest=<questId>` -> `docker rm -f`), `removeDockerContainer(name)` (force-removing named sandbox containers), and `teardownDockerComposeProject(...)` (deterministic `docker compose down -v --remove-orphans` cleanup).
8. **`the-guild/src/core/store.mjs` (Create)** — [store.mjs](../../src/core/store.mjs)
   * Quest store root: `the-guild/quests/<repo-slug>/issue-<N>/<quest-id>/` with subdirectories `artifacts/`, `logs/`, `drafts/`. Generate `<quest-id>` as `<repo-slug>-issue-<N>-<YYYYMMDD-HHMMSS>-<4hex>` (`crypto.randomBytes(2).toString("hex")`); export `findQuestDir(guildRoot, questId)` scanning `the-guild/quests/` and throwing a clear ambiguity/not-found error if missing.
   * Exact `state.json` v1 schema (`createInitialState`): `{ schemaVersion: 1, questId, repoSlug, state, interruptedState, checkoutMode, worktree, adapter, model, effort, cliModel, cliEffort, artificerParallel, artificerSandbox, artificer, paladinEnabled, illusionistEnabled, lenses, goldfishConcurrency, baseBranch, branchName, issueSnapshot: { number, title, body, labels, state, url }, issueBodySha256, baseSha, lastCheckpointSha, specRevision, substeps, postedComments, checkpoint1: { specSha256, manualDiffPath, designSha256, designManualDiffPath, approvedAt }, retryCounts: { spec, illusionist, gauntlet, paladin, prRework, artificerAttempts }, grantedRetries: { spec, illusionist, gauntlet, paladin, prRework, artificerAttempts }, publishing: { handoffHooksApplied, handoffHooksSha, squashBaseSha, expectedRemoteSha, squashedSha, pushedSha, prNumber, prUrl }, escalation: { reason, failedState, summary, archiveDir, occurredAt }, pr: { number, url, state, headSha, reviewDecision, reworkRound, reworkStartAttempt, processedReviewIds, pendingReviewIds, lastFeedbackSha256, lastSyncedAt }, tokenUsage, createdAt, updatedAt }` where `substeps[specRevision]` stores `{ mode: "initial"|"revise"|"re_audit", draft?: {path,sha256}, lenses: { [name]: {path,sha256} }, summary?: {path,sha256}, synthesize?: {path,sha256}, revise?: {path,sha256}, illusionist?: {path,sha256} }`.
   * Exact 27-value `EVENT_TYPES` enum: `quest_started`, `substep_completed`, `goldfish_completed`, `spec_ready`, `spec_revised`, `illusionist_completed`, `spec_approved`, `attempt_started`, `wave_plan_ready`, `wave_started`, `worker_completed`, `wave_checkpointed`, `attempt_checkpointed`, `gauntlet_passed`, `gauntlet_failed`, `paladin_reviewed`, `handoff_hooks_applied`, `pr_squashed`, `pr_pushed`, `pr_opened`, `pr_feedback_received`, `pr_updated`, `quest_paused`, `quest_blocked`, `quest_terminal`, `invocation_failed`, `bard_completed`.
   * Export `writeState(questDir, state)` (temp write + `fs.renameSync` retrying NTFS `EPERM`/`EBUSY` up to 5 times at `[25, 50, 100, 200, 400]` ms), `appendEvent(questDir, event, secretValues)` (redacts before append; always called after `writeState`), `repairChronicle(questDir)` (creates empty if missing, truncates any incomplete trailing JSONL line after crash, returns next `seq`), `writeArtifact(questDir, relPath, content)` (LF-normalizing Markdown), and `computeSha256(filePath)`.
   * Two-tier locking under `the-guild/quests/<repo-slug>/`:
     * `.proc.lock`: JSON `{ pid, startedAtUtc, questId, repoSlug, canonicalRepoPath, acquiredAt }` created atomically via `fs.openSync(..., "wx")`. On `EEXIST`, verify liveness on Windows via `powershell.exe -NoProfile -Command "(Get-Process -Id <pid> -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')"` (`<= 2000ms` delta from `startedAtUtc`; POSIX `process.kill(pid, 0)`) and reclaim stale dead-PID locks.
     * `active-checkout.json`: `{ questId, repoSlug, branchName, acquiredAt }` acquired when entering `IMPLEMENTING` and released on `AWAITING_PR_APPROVAL`, `ABORTED`, `COMPLETED`, or `FAILED`.
9. **`the-guild/src/config/manifest.mjs` (Create)** — [manifest.mjs](../../src/config/manifest.mjs)
   * Export `resolveConfig({ guildRoot, repoArg, configArg, cliOverrides })`: loads local config from `the-guild/guild.local.json` (or `{}` with `{ fromFile: false }` validated by `validateLocalConfig`), resolves `<repo-slug>` from `--config`'s `manifest.name` or `--repo <path-or-name>` (matching key in `localConfig.repos`, reverse-matching canonical path lowercased on `win32` only, or `path.basename(resolvedPath)`), loads manifest from `--config` or `the-guild/repos/<repo-slug>.json`, validates via `validateManifest`, and merges precedence strictly `CLI (non-undefined) > guild.local.json (non-null) > manifest (non-undefined) > built-in defaults`.
   * Export `slugifyTitle(title, maxLen = 40)` (NFD strip marks -> ASCII lowercase -> `[^a-z0-9]+` to `-` -> trim `-` -> truncate 40 chars -> `"task"` fallback) and `resolveBranchName(template, issueSnapshot, branchOverride)`.
10. **`the-guild/src/core/context-pack.mjs` (Create)** — [context-pack.mjs](../../src/core/context-pack.mjs)
    * Export `ensureFreshContextPack(questDir, repoPath, manifest, issueSnapshot, secretValues)`: enforces strict `65536`-byte cap and truncation order: (1) Issue snapshot (if > 48 KB alone, hard-truncate with marker leaving >= 16 KB for metadata), (2) `git log --oneline -10`, (3) bounded file tree (max 200 entries excluding `.git`, `_build`, `deps`, `node_modules`), (4) `manifest.contextFiles` sorted within remaining budget (skipping missing optional files with a chronicle warning; full content if `<= 16384` bytes; Markdown > 16 KB -> path + `#..###` heading TOC with line numbers while tracking ` ``` ` / `~~~` fences so `#` comments in code blocks are ignored; non-Markdown > 16 KB -> first 64 lines + byte note). Runs `redact()`, computes SHA-256, and writes `artifacts/context-pack.md` only if digest differs.
11. **[`review-report.fixtures.json`](../../test/fixtures/review-report.fixtures.json), [`agy-envelope.fixtures.json`](../../test/fixtures/agy-envelope.fixtures.json), [`validators.test.mjs`](../../test/validators.test.mjs), [`redactor.test.mjs`](../../test/redactor.test.mjs), [`store.test.mjs`](../../test/store.test.mjs), [`config-context.test.mjs`](../../test/config-context.test.mjs) (Create)**
    * `validators.test.mjs`: Parity checks linking `schemas/review-report.schema.json` with `validateReviewReport`, manifest/localConfig defaults (empty `{}` vs `fromFile: true`), `validateMarkdownArtifact` fence-strip / 40-char / `#` heading checks, and `findUnresolvedCheckpoints` fence & Post-PR section exclusion.
    * `redactor.test.mjs`: Pattern scrubbing (`ghp_`, tightened `sk-`, `AIza`, `Bearer`, `postgres://`/`postgresql://`), chunk-split & 32 KB-capped PEM blocks, 64 KB / 256-byte overlap boundary, JSON/URL-escaped secrets, `>= 8` char guard.
    * `store.test.mjs`: `state.json` atomic NTFS retry, `repairChronicle` trailing-line recovery, same-minute `<quest-id>` uniqueness, `.proc.lock` PID/start-time reclamation, `active-checkout.json` release states (including `FAILED`).
    * `config-context.test.mjs`: `--repo` reverse lookup, `win32`-only lowercasing, override precedence, `slugifyTitle`, missing `contextFiles` tolerance, 64 KB truncation, and > 16 KB fenced-code-safe TOC generation.

#### Phase 2 Files

12. **`the-guild/src/core/git.mjs` (Create)** — [git.mjs](../../src/core/git.mjs)
    * Every control-plane Git call injects `[...gitGlobalArgs, "-c", "core.hooksPath=" + emptyHooksDir, "-c", "commit.gpgsign=false"]` **strictly before** the Git subcommand.
    * `assertCleanWorkingTree`, `getCurrentBranch`, `getHeadSha`, `switchBranch`, `getDiff(repoPath, fromSha, toSha)`.
    * `checkBaseSync(repoPath, baseBranch, gitGlobalArgs, { offline })`: fetches `origin <baseBranch>` unless `offline` and returns `{ ahead, behind, headSha, originSha }`.
    * `assertBranchAvailable(repoPath, branchName)`: checks `git show-ref --verify refs/heads/<branchName>` and `git ls-remote origin refs/heads/<branchName>`.
    * `pushBranch(repoPath, branchName, gitGlobalArgs, expectedSquashedSha)`: inspects `git ls-remote origin refs/heads/<branchName>` — if remote SHA equals `expectedSquashedSha`, skips push idempotently; if a different remote SHA exists, errors for `BLOCKED_DM` escalation without force-pushing; otherwise executes `git -c ... push -u origin <branchName>`.
    * `assertUnchangedRepo(repoPath, expectedHeadSha)`: asserts empty `git status --porcelain` and `HEAD === expectedHeadSha`.
    * `snapshotIgnoredFiles(repoPath)` via `git status --porcelain -uall --ignored`.
    * `auditWriteChanges(repoPath, baseSha, expectedHeadSha, protectedPaths, testFilePatterns, preIgnoredSet)`: rejects `HEAD !== expectedHeadSha`, checks `baseSha..HEAD` + `git status --porcelain -uall --ignored` against case-insensitive `:(glob,icase)<pattern>` `protectedPaths`, rejects newly created untracked/ignored secret files (`.env*`, `*.pem`, `*.key`, exempting `.env.example`/`.env.sample`), checks modified pre-existing test files between `baseSha` and current working tree (`git diff --name-only <baseSha>` matching `testFilePatterns`), and returns `{ filesChanged, modifiedPreexistingTests }`. Also export `listModifiedPreexistingTests(repoPath, baseSha, lastCheckpointSha, testFilePatterns)` for `PR_PUBLISHING`.
    * `createCheckpointCommit(repoPath, attemptNumber, patchOutPath)`: stages edits, commits `wip(guild): attempt <attemptNumber>` with `--no-verify`, writes `prevSha..newSha` diff to `patchOutPath`, returns `newSha`.
    * `archiveAndRollback(repoPath, lastCheckpointSha, archiveDir, preIgnoredSet)`: exports tracked diff (`tracked.patch`) + newly created untracked/ignored files to external `archiveDir`, runs `git reset --hard <lastCheckpointSha>`, `git clean -fd`, and deletes only newly created ignored files absent from `preIgnoredSet`.
    * `createSquashedCommit(repoPath, baseSha, lastCheckpointSha, message)`: plumbing `git commit-tree <lastCheckpointSha>^{tree} -p <baseSha> -m <message>`, `git update-ref`, `git reset --hard <squashedSha>` (also exports `detectUnpersistedSquash(repoPath, baseSha, lastCheckpointSha)`).
    * `diffFilesNoIndex(baselinePath, editedPath)`: normalizes LF inputs, treats exit codes `0` and `1` as non-error output and `> 1` as failure.
13. **`the-guild/src/core/github.mjs` (Create)** — [github.mjs](../../src/core/github.mjs)
    * Control-plane-only `gh` CLI wrapper: `checkAuth()`, `listOpenIssues(repoPath)`, `viewIssue(repoPath, issueNumber)`, `findOpenPullRequest(repoPath, headBranch)`, `createPullRequest({ repoPath, base, head, title, bodyFile })`, and `viewPullRequestState(repoPath, prNumber)`.
14. **`the-guild/src/core/gauntlet.mjs` (Create)** — [gauntlet.mjs](../../src/core/gauntlet.mjs)
    * Export `runPreflight({ preflightCmd, repoPath, timeoutMs, questId, logFile, secretValues })` (also invoked by `doctor.mjs` when `preflightCmd` is configured; `engine.mjs` routes `GAUNTLET` preflight failures directly to `BLOCKED_DM` without incrementing `retryCounts.gauntlet`).
    * Export `runGauntlet({ manifest, repoPath, questId, attempt, logFile, reportOutPath, secretValues })`: executes with `cwd: repoPath`, splices `["--label", "guild.quest=" + questId]` at index `3` whenever a command starts with `["docker", "compose", "run"]`, applies `manifest.timeoutsSec.gauntlet` per command, stops immediately on failed `required: true` unless `continueOnFail: true`, keeps `verdict: "PASS"` if only `required: false` commands fail, allocates `Math.floor(12288 / failedCommands.length)` bytes keeping the **tail lines** of each failed command output, and writes `artifacts/gauntlet-report-<attempt>.json` (`{ schemaVersion: 1, attempt, verdict: "PASS"|"FAIL", preflightOk, commands: [{ name, required, exitCode, durationMs, passed }], excerpt, logPath }`).
    * **Additional core modules implemented post-MVP:** [`src/core/usage.mjs`](../../src/core/usage.mjs) (token accounting / Gold estimation ledger, [`test/usage.test.mjs`](../../test/usage.test.mjs)), [`src/core/pr-feedback.mjs`](../../src/core/pr-feedback.mjs) (Checkpoint 2 PR review selection & Markdown formatting, [`test/fsm-pr-rework.test.mjs`](../../test/fsm-pr-rework.test.mjs)), [`src/core/gauntlet-parser.mjs`](../../src/core/gauntlet-parser.mjs) (structured failure parsing & ANSI stripping, [`test/gauntlet-parser.test.mjs`](../../test/gauntlet-parser.test.mjs)), and [`src/core/sandbox.mjs`](../../src/core/sandbox.mjs) (containerized Artificer sandboxing, `DEFAULT_ARTIFICER_SANDBOX` / `RESERVED_SANDBOX_ENV_KEYS` enforcement, [`test/sandbox.test.mjs`](../../test/sandbox.test.mjs), [`test/fsm-sandbox.test.mjs`](../../test/fsm-sandbox.test.mjs)).
15. **[`git.test.mjs`](../../test/git.test.mjs), [`gauntlet.test.mjs`](../../test/gauntlet.test.mjs) (Create)**
    * Cover preflight, branch collision refusal, pre-subcommand `gitGlobalArgs`, idempotent `pushBranch`, checkpoint commits & `attempt-<N>.patch`, external archive + new-`.env` deletion preserving `.env.example` & pre-existing `.env`, working-tree vs `baseSha` & `listModifiedPreexistingTests` flagging, `:(glob,icase)` blocking (including `api/Dockerfile.dev`), empty hooks dir + `--no-verify`, `commit-tree` squash & unpersisted-squash detection, `diffFilesNoIndex` exit `1`, Gauntlet `--label` splicing, `continueOnFail`, `required: false` pass preservation, and 12 KB tail-preserving excerpt splits.

#### Phase 3 Files

16. **`the-guild/src/adapters/index.mjs` (Create)** — [index.mjs](../../src/adapters/index.mjs)
    * Export `getAdapter(name, localConfig)` returning an initialized adapter instance for any entry in `SUPPORTED_ADAPTERS` / `ADAPTER_FACTORIES` (`"agy"`, `"claude"`, `"codex"`, `"gemini"`, `"mock"`) bound to `localConfig` (exposing `probe(exec)`, `requiredEnvVars()`, and `run(request)`). Shared binary/shim/envelope utilities live in [src/adapters/shared.mjs](../../src/adapters/shared.mjs); vendor adapters live in `src/adapters/{agy,claude,codex,gemini}.mjs`.
17. **`the-guild/src/adapters/agy.mjs` (Create)** — [agy.mjs](../../src/adapters/agy.mjs)
    * `probe(exec)`: Resolve binary in exact order: `localConfig.adapters?.agy?.binaryPath` -> `PATH` -> `%LOCALAPPDATA%\agy\bin\agy.exe`; run `--version` (returns informative version string) and `usage` (parse 4-column TSV `<family>\t<window>\t<percent>%\t<reset_iso8601>`, failing probe on non-zero exit and warning in `details` if any window reports `0%`).
    * `requiredEnvVars()`: `{ passthrough: ["AGY_ACCOUNT"], secret: [] }`.
    * `run(request)`: Pass `--add-dir <path.dirname(promptFile)>`, `--print=Follow every instruction in the file: ${promptFile}` (via argv array without literal shell quotes, keeping argv compact below 8,191 chars), `--output-format json`, `--print-timeout <Math.max(10, Math.floor(timeoutMs/1000) - 10)>s`, `--mode plan --sandbox` for `read_only` (omitting `--disable-slash-commands` so `--mode plan` remains effective), or `--mode accept-edits --sandbox --disable-slash-commands` for `workspace_write`, plus optional `["--json-schema", outputSchemaPath]`, `--model`, `--effort`.
    * Envelope & error parsing: Parse final JSON object `{ conversation_id, status, response, error, duration_seconds, num_turns, usage: { input_tokens, output_tokens, ... }, finished_reason }` into `{ resultText, structuredOutput?, usage }` (using `test/fixtures/agy-envelope.fixtures.json`). When `outputSchemaPath` is set, extract `structuredOutput` via `JSON.parse` on `response` after stripping optional ```` ```json ... ``` ```` fences (mapping JSON parse failure to `status: "crash"`). Map `AGY_ERROR: {...}` `reason`/`status` and stderr patterns (`DEADLINE_EXCEEDED`/`print_timeout` -> `timeout`; `RESOURCE_EXHAUSTED` + `retryable: true` or `429`/`retry-after` -> `rate_limited`; `RESOURCE_EXHAUSTED` + `retryable: false` or `quota exceeded` -> `quota_exhausted`; `UNAUTHENTICATED`/login errors -> `auth_error`; empty whitespace `response` on exit 0 -> `crash`).
18. **`the-guild/src/adapters/mock.mjs` (Create)** — [mock.mjs](../../src/adapters/mock.mjs)
    * Export `setMockScenario(steps)` / `resetMockScenario()` (plus reading `GUILD_MOCK_SCENARIO_FILE` JSON when invoked as a CLI subprocess in tests) supporting deterministic simulated results, file edits, illegal mutations/commits, `.env` creation, `rate_limited`, `quota_exhausted`, `timeout`, malformed Markdown, and invalid JSON.
19. **`the-guild/test/agy-adapter.test.mjs` (Create)** — [agy-adapter.test.mjs](../../test/agy-adapter.test.mjs)
    * Verify binary precedence, `--add-dir` + `--print=` + `<sec>s` `--print-timeout` + `--mode plan` without `--disable-slash-commands` + `--json-schema <path>`, SCM/SSH env isolation across Git 2.24 & 2.32, JSON envelope unwrapping + `structuredOutput` fence stripping against `agy-envelope.fixtures.json`, `AGY_ERROR` classification, empty exit-0 -> `crash`, and `usage` TSV parsing.

#### Phase 4 Files

20. **Prompt Templates (14 Markdown Files — Create)**
    * [`prompts/egm/sage-draft.md`](../../prompts/egm/sage-draft.md): Audit live repo code and embedded `context-pack.md`, catch stale plan snippets, place runtime-only interactive or explanation steps targeting `docs/notes/*` (such as `SQL.Sandbox` notes and `make iex` observations) under `## Post-PR DM Checklist`, mark unresolved architectural questions with `- 🛑 ...`, return raw Markdown to stdout only.
    * [`prompts/egm/goldfish-combined.md`](../../prompts/egm/goldfish-combined.md), [`prompts/egm/goldfish-zoom-out.md`](../../prompts/egm/goldfish-zoom-out.md), [`prompts/egm/goldfish-design.md`](../../prompts/egm/goldfish-design.md), [`prompts/egm/goldfish-readiness.md`](../../prompts/egm/goldfish-readiness.md): Fresh-context lens prompts emitting findings formatted strictly as `- [BLOCKER] ...`, `- [MAJOR] ...`, `- [NIT] ...` bullets to stdout.
    * [`prompts/egm/sage-synthesize.md`](../../prompts/egm/sage-synthesize.md): Reconcile embedded `artifacts/spec.draft.md` and `artifacts/goldfish-summary.md` against live repo state into final `spec.md`.
    * [`prompts/egm/sage-revise.md`](../../prompts/egm/sage-revise.md): Apply embedded DM `artifacts/spec-diff.patch` feedback onto `spec.baseline.md` while preserving untouched sections.
    * [`prompts/roles/artificer.md`](../../prompts/roles/artificer.md), [`artificer-plan.md`](../../prompts/roles/artificer-plan.md), [`artificer-worker.md`](../../prompts/roles/artificer-worker.md), [`artificer-fix.md`](../../prompts/roles/artificer-fix.md): Instruct Artificer (single, wave planner, leaf worker, and surgical fix modes) to disregard conflicting target-repo `AGENTS.md` directives about Docker execution, commits/pushes, `docs/notes/*` edits, or PR creation.
    * [`prompts/roles/illusionist.md`](../../prompts/roles/illusionist.md): Instruct opt-in read-only Illusionist to emit validated `design.md` ASCII wireframes, component hierarchy, states, design tokens, and accessibility spec before Checkpoint 1.
    * [`prompts/roles/paladin.md`](../../prompts/roles/paladin.md): Instruct opt-in Paladin to audit embedded `spec.md`, diff, and Gauntlet output into the structured `review-report.schema.json` verdict.
    * [`prompts/roles/bard.md`](../../prompts/roles/bard.md): Instruct offline Bard (`pt-BR` or `en`) to draft technical narrative from redacted `events.jsonl`, `spec.md`, `artifacts/goldfish-summary.md`, and saved `artifacts/attempt-*.patch` diffs.
21. **Role Modules (5 Modules — Create)**
    * All role modules write each assembled prompt to `<questDir>/logs/prompt-<step>.md` and inline all required quest-store inputs inside `promptFile` (subject to existing caps) so sandboxed agents never require cross-directory reads inside `questDir/`.
    * [`src/roles/sage.mjs`](../../src/roles/sage.mjs): Run sequential initial EGM (`sage-draft` -> Goldfish lenses -> deterministic `artifacts/goldfish-summary.md` with `/^[-*]\s*\[(BLOCKER|MAJOR|NIT)\]/gim` severity table -> `sage-synthesize`) and `quest revise` (`artifacts/spec-diff.patch` persisted before adapter call -> `sage-revise`, or on `--re-audit` `sage-revise` updating `artifacts/spec.draft.md` -> Goldfish lenses -> `sage-synthesize`), recording `substeps[specRevision].mode` (`"initial" | "revise" | "re_audit"`) so `resumeQuest` restores the exact path. Retry `validateMarkdownArtifact` failures up to `retryLimits.spec` cumulative per `specRevision`, checkpoint each sub-step in `state.json.substeps[specRevision]`, emit `goldfish_completed` events for Goldfish lenses, and enforce `git.assertUnchangedRepo` after every call.
    * [`src/roles/illusionist.mjs`](../../src/roles/illusionist.mjs): Opt-in read-only role invoked in `DESIGNING` when `illusionistEnabled` is true (`--with-illusionist` or manifest); emits validated `design.md` + `design.baseline.md` and checkpoints `substeps[rev].illusionist`.
    * [`src/roles/artificer.mjs`](../../src/roles/artificer.mjs): Compute attempt `N = retryCounts.artificerAttempts + 1`, refresh `context-pack.md`, snapshot ignored files, run adapter with `permissionMode: "workspace_write"` and no `outputSchemaPath`, save prose to `artifacts/artificer-attempt-<N>.md`, run `git.auditWriteChanges`, retry zero-diff exits with diagnostics up to `maxArtificerAttempts`, and create checkpoint commit + `artifacts/attempt-<N>.patch`.
    * [`src/roles/paladin.mjs`](../../src/roles/paladin.mjs): Invoked only when `paladinEnabled === true`. Diff `baseSha..HEAD`, run `read_only` adapter with `outputSchemaPath: schemas/review-report.schema.json`, enforce `git.assertUnchangedRepo`, validate via `validators.validateReviewReport` (routing invalid output directly to `BLOCKED_DM` without incrementing `retryCounts.paladin`), write `artifacts/review-report-<attempt>.json`.
    * [`src/roles/bard.mjs`](../../src/roles/bard.mjs): Valid for `AWAITING_PR_APPROVAL`, `COMPLETED`, or `ABORTED` (only if `spec.md` or `events.jsonl` exists; treats `state.json.pr` and `attempt-*.patch` as optional for pre-PR aborts, capping included patch diffs at `32 KB` with truncation markers). Run `read_only` adapter in quest dir and write `drafts/article-<lang>.md`.
22. **`the-guild/src/fsm/engine.mjs` (Create)** — [engine.mjs](../../src/fsm/engine.mjs)
    * Implement `startQuest`, `reviseSpec`, `approveSpec`, `resumeQuest`, and `abortQuest` across all FSM states (`INIT`, `ANALYZING`, `AWAITING_SPEC_APPROVAL`, `IMPLEMENTING`, `GAUNTLET`, `PALADIN`, `PR_PUBLISHING`, `AWAITING_PR_APPROVAL`, `PAUSED_QUOTA`, `BLOCKED_DM`, `COMPLETED`, `ABORTED`, `FAILED`).
    * Enforce bounded `rate_limited` backoff (`3` retries, `<= 60s` total) and cumulative retry caps (`spec -> retryLimits.spec`, `gauntlet -> retryLimits.gauntlet`, `paladin -> retryLimits.paladin`, `artificerAttempts -> retryLimits.maxArtificerAttempts`, checking `retryCounts[k] < limit + (grantedRetries[k] ?? 0)`). When `resume --grant-retries <N>` runs from `BLOCKED_DM` after retry exhaustion, increment `grantedRetries[failedGate]` by `N` and—when `failedState` is `GAUNTLET` or `PALADIN`—also ensure `grantedRetries.artificerAttempts` increases by `N`.
    * Enforce two-tier checkout locking (`.proc.lock` + `active-checkout.json`), `SIGKILL` crash recovery + `detectUnpersistedSquash`, `approve` guards (`findUnresolvedCheckpoints` unless `--allow-open-checkpoints`, `manualDiffPath` capture + `spec.baseline.md` update on direct edit, `issueBodySha256` & `checkBaseSync` `--force` guards), and lease-ownership guard on `abortQuest` (running archive/rollback/branch-switch ONLY if `activeCheckout?.questId === questId`, skipping repo Git mutations when aborting from `ANALYZING`, `AWAITING_SPEC_APPROVAL`, or `AWAITING_PR_APPROVAL`).
    * In `PR_PUBLISHING`, derive commit `feat(issue-<N>): <normalized-issue-title>` (<= 72 chars) and PR title `[Issue #<N>] <issue-title>`, build redacted PR body (Issue link + approved spec summary + Gauntlet verification summary + `listModifiedPreexistingTests` across `baseSha..lastCheckpointSha`), run plumbing `createSquashedCommit` -> `pushBranch` -> `findOpenPullRequest` / `createPullRequest`, release checkout lease, and update `state.json.pr`.
23. **[`doctor.mjs`](../../src/commands/doctor.mjs), [`quest.mjs`](../../src/commands/quest.mjs), [`bard.mjs`](../../src/commands/bard.mjs), [`guild.mjs`](../../bin/guild.mjs) (Create)**
    * `bin/guild.mjs`: Define `parseArgs` with `strict: true` (booleans: `with-paladin`, `with-illusionist`, `parallel`, `no-parallel`, `worktree`, `no-worktree`, `sandbox`, `no-sandbox`, `dry-run`, `no-worktrees`, `json`, `no-comments`, `re-audit`, `allow-open-checkpoints`, `force`, `to-base`, `verbose`, `no-anim`, `open`, `help` with `short: "h"`; strings: `repo`, `config`, `issue`, `lenses`, `goldfish-concurrency`, `branch`, `adapter`, `model`, `effort`, `max-workers`, `worker-model`, `worker-effort`, `sandbox-image`, `keep-last`, `max-age`, `logs-max-age`, `archive-max-age`, `grant-retries`, `lang`, `port`, `host`, `quest`, `poll-ms`), deterministic exit codes (`0` ok/checkpoint pause, `1` CLI usage/unrecoverable error, `2` `PAUSED_QUOTA`, `3` `BLOCKED_DM`), and re-entrant-safe `SIGINT`/`SIGTERM` handler awaiting child process-tree kill, Docker container/worktree cleanup, and `writeState` before `process.exit(130)`.
    * `commands/doctor.mjs`: Pass/fail preflight table verifying `node >= 22`, `git >= 2.24`, `gh auth status`, `git.assertCleanWorkingTree`, `git.checkBaseSync`, `gauntlet.runPreflight` (when `preflightCmd` is configured), Docker availability (when any Gauntlet command invokes `docker`), and adapter `probe(exec)`.
    * `commands/quest.mjs`: Interactive picker for TTY `quest start` (number or issue selection; fails with exit `1` demanding `--issue <N>` in non-TTY or when 0 open issues exist), `quest status` listing all quests if `<quest-id>` omitted, and subcommand dispatch.
    * `commands/bard.mjs`: Dispatch `src/roles/bard.mjs` and print draft path.
24. **`the-guild/test/fsm.test.mjs` (Create)** — [fsm.test.mjs](../../test/fsm.test.mjs)
    * Using `mock.mjs` + temporary local Git repos, test scenarios `(a)`–`(l)`:
      * `(a)` Happy path (Paladin off + `--with-paladin`) through `revise` (`sage-revise`, zero-diff rejection, `--re-audit`) + direct edited `approve` (`🛑` blocking, `issueBodySha256`/`baseBranch` `--force`) -> `GAUNTLET` -> optional `PALADIN` -> `PR_PUBLISHING`.
      * `(b)` Gauntlet failure -> incremental Attempt 2 on top of Attempt 1 -> pass; `(c)` Attempt 2 quota pause -> external archive + rollback preserving Attempt 1 -> `resume --adapter`.
      * `(d)` Sage sub-step and `--re-audit` crash/quota pause -> `resume` preserving `substeps[rev].mode` and skipping completed steps; `(e)` transient `rate_limited` backoff; `(f)` malformed Markdown retries -> `BLOCKED_DM` -> `resume --grant-retries 1`.
      * `(g)` Crash/push/PR failure mid-`PR_PUBLISHING` (both before and after `git update-ref`) -> `BLOCKED_DM` -> idempotent `resume` adopting squash/existing PR (or halting on remote SHA mismatch).
      * `(h)` `SIGKILL` crash mid-`IMPLEMENTING` -> `resume` reclaiming dead lock and rolling back; `(i)` `GAUNTLET` retry cap -> `resume --grant-retries 1`; `(j)` zero-diff exit, read-only mutation, `.env` creation, or unauthorized commit -> rollback; `(k)` `abort --to-base` (both active lease and pre-branch `ANALYZING` safe skip); `(l)` `bard` on completed and early-`ABORTED` quests.

#### Phase 5 Files & Operational Prep

25. **[`repos/ticket-rush.json`](../../repos/ticket-rush.json), [`repos/the-guild.json`](../../repos/the-guild.json), and [`guild.local.example.json`](../../guild.local.example.json) (Create)**
    * `repos/ticket-rush.json` (portable): `schemaVersion: 1`, `name: "ticket-rush"`, `baseBranch: "main"`, `branchTemplate: "feature/issue-{issue_number}-{slug}"`, `commitStyle: "conventional"`, `defaultLenses: ["zoom-out", "design", "readiness"]`, `paladinEnabled: false`, `contextFiles: ["AGENTS.md", "docs/2026-11-25-ticket-rush-design.md", "docs/plans/2026-11-25-ticket-rush-implementation-plan.md", "docs/notes/progress.md"]`, `protectedPaths: [".github/workflows/**", "docker-compose*.yml", "**/Dockerfile*", "Makefile", "scripts/**", "docs/notes/**"]`, `testFilePatterns: ["api/test/**", "*_test.exs"]`, `retryLimits: { spec: 5, gauntlet: 3, paladin: 2, maxArtificerAttempts: 5 }`, `timeoutsSec: { sage: 600, goldfish: 480, artificer: 900, paladin: 480, gauntlet: 300, bard: 480 }`, `gauntlet.preflightCmd: ["docker", "compose", "exec", "-T", "db", "pg_isready", "-U", "postgres"]`, `gauntlet.commands`: `test` (`["docker", "compose", "run", "--rm", "-e", "MIX_ENV=test", "api", "mix", "test"]`, `required: true, continueOnFail: true`), `compile-strict` (`["docker", "compose", "run", "--rm", "-e", "MIX_ENV=test", "api", "mix", "compile", "--warnings-as-errors"]`, `required: true`), `format-check` (`["docker", "compose", "run", "--rm", "api", "mix", "format", "--check-formatted"]`, `required: false`).
    * `repos/the-guild.json` (portable self-hosting manifest): `schemaVersion: 1`, `name: "the-guild"`, `baseBranch: "main"`, `branchTemplate: "feature/issue-{issue_number}-{slug}"`, `commitStyle: "conventional"`, `defaultLenses: ["zoom-out", "design", "readiness"]`, `paladinEnabled: false`, `contextFiles: ["README.md", "docs/designs/the-guild.md", "package.json"]`, `protectedPaths: [".github/workflows/**", "docker-compose*.yml", "**/Dockerfile*", "Makefile", "scripts/**"]`, `testFilePatterns: ["test/**", "*.test.mjs"]`, `retryLimits: { spec: 5, gauntlet: 3, paladin: 2, maxArtificerAttempts: 5 }`, `timeoutsSec: { sage: 1200, goldfish: 480, artificer: 1800, paladin: 480, gauntlet: 1200, bard: 480 }`, 4-stage fail-fast `gauntlet.commands`: `lint` (`node tools/check.mjs lint`), `typecheck` (`node tools/check.mjs typecheck`), `test:unit` (`node tools/check.mjs test:unit`), `test` (`node --test`).
    * `guild.local.example.json` (committed template copied locally to gitignored `guild.local.json`): `schemaVersion: 1`, `defaultAdapter: "agy"`, `model: null`, `effort: null`, `goldfishConcurrency: null`, `secretEnvVars: []`, `worktree`, `artificerParallel`, `artificerSandbox`, `roleOverrides` (`sage`, `goldfish`, `illusionist`, `artificerPlanner`, `artificer`, `artificerWorker`, `artificerFix`, `paladin`, `bard`), `adapters` (`agy`, `claude`, `codex`, `gemini` each with `binaryPath: null` and `containerBinaryPath: null`), and `repos: { "ticket-rush": { repoPath: "<local-checkout-path>", gitGlobalArgs: ["-c", "http.sslBackend=schannel"] } }`.
26. **`../ticket-rush` Operational Preparation (Prerequisite, No Committed Guild Files)**
    * Prerequisite: after the `ticket-rush` Phase 3 PR (implementing `TicketRush.Reservations.Postgres` with `hold/4`, `confirm/2`, `release/2`, enum status atoms, and integer `user_id`) is merged into `origin/main`, sync the local `ticket-rush` checkout to `main` and open a thin GitHub Issue labeled `boss` pointing to Phase 4 Task 6 (`Strategy A — OTP EventArbiter`) in `docs/plans/2026-11-25-ticket-rush-implementation-plan.md`, referencing the current reservation contract and Task 6's `🛑` synchronous write-through checkpoint.

---

### Verification Plan

* **Syntax & Static Checks:** Current repo enforces zero runtime `dependencies` in `package.json` alongside fail-fast [`tools/check.mjs`](../../tools/check.mjs) checks (`npm run lint` via `oxlint`, `npm run typecheck` via `tsc --noEmit` across the 14 opted-in `// @ts-check` `.mjs` modules, `npm run test:unit`, and `npm run check` running all 4 stages from `repos/the-guild.json`, tested in `test/static-checks.test.mjs`).
* **Unit & Integration Tests:** Run `npm test` (`node --test`) inside `<path-to>/the-guild` — currently **35** test suites under `test/*.test.mjs` (plus **5** fixtures under `test/fixtures/`), covering all specified FSM transitions (including `FAILED` error setup/cleanup), crash/sub-step recovery, checkpoint/patch/`commit-tree`/rollback, `PR_PUBLISHING` idempotency, redaction edge cases, validator parity against `schemas/review-report.schema.json`, sandbox isolation (`sandbox`, `fsm-sandbox`), usage accounting (`usage`), Gauntlet parsing (`gauntlet-parser`), PR rework (`fsm-pr-rework`), handoff hooks (`handoff-hooks`, `fsm-handoff-hooks`), worktrees/Compose/GC (`worktree-parallel`, `docker-compose`, `gc`), parallel waves (`artificer-parallel`), parallel Goldfish (`goldfish-parallel`), Illusionist (`illusionist`), Observer UI (`observer-*`), CLI animations (`cli-*`), comments (`comments`), static checks (`static-checks`), ACP spike (`acp-spike`), and multi-adapter envelope fixtures (`agy`, `claude`, `codex`, `gemini`).
* **Host Environment Preflight:** Start `ticket-rush` Postgres (`docker compose up -d db` in `../ticket-rush`) and run `node bin/guild.mjs doctor --repo ../ticket-rush` on Windows — must pass `node >= 22`, `git >= 2.24`, clean synced `ticket-rush` `main` checkout, `gh auth status`, healthy `db` (`pg_isready`), and `agy.exe` v1.5.22 probe.
* **End-to-End MVP Validation (First Boss — `ticket-rush` Phase 4):**
  1. Run `node bin/guild.mjs quest start --repo ../ticket-rush --issue <N> --branch feature/phase-4-strategy-a`. Verify Sage and sequential Goldfish lenses run with sub-step checkpoints, detect Phase 4's stale pre-Phase-3 plan snippets (current `TicketRush.Reservations.Strategy` uses `hold/4`, `confirm/2`, `release/2`, enum status atoms, and integer `user_id` rather than older `hold/3` and string IDs), surface Task 6's `🛑` write-through checkpoint, place Task 6's manual documentation steps for `docs/notes/phase4.md` (Step 1's `SQL.Sandbox` explanation and Step 6's interactive `make iex` observations) into `## Post-PR DM Checklist`, and pause at `AWAITING_SPEC_APPROVAL` with `ticket-rush` working tree and `HEAD` untouched.
  2. Perform at least one Checkpoint 1 edit resolving the `🛑` checkpoint + `quest revise` (verifying pre-revision archive, `sage-revise` diff feedback, and `specRevision` bump) followed by `quest approve`.
  3. Verify sandboxed Artificer implements `EventArbiter`, `ArbiterSupervisor`, `TicketRush.Reservations.Otp`, and `otp_test.exs`; Gauntlet runs Dockerized `mix test` and `mix compile --warnings-as-errors` (`0 failures`); The Guild squashes ephemeral checkpoints into a single Conventional Commit via `commit-tree`, pushes `feature/phase-4-strategy-a`, releases the checkout lease, and opens the Phase 4 Pull Request on GitHub (`AWAITING_PR_APPROVAL`) with the redacted Gauntlet verification summary and any modified pre-existing test files listed in the PR body (DM updates `docs/notes/progress.md` and `docs/notes/phase4.md` during Checkpoint 2 review).
  4. Verify `events.jsonl` and the GitHub PR body pass secret-redaction inspection (zero leaked tokens) and `node bin/guild.mjs bard <quest-id> --lang pt-BR` produces a Markdown article draft outside `ticket-rush` using the saved `attempt-*.patch` artifacts.

---

*Drafted with EGM*
