# The Guild — Agent-Agnostic Software Factory

**The Guild** (`guild`) is a standalone Node.js CLI (zero third-party runtime npm dependencies) that converts a GitHub Issue into a tested Pull Request and an offline technical writing chronicle while keeping Git operations, verification gates (**Gauntlet**), quest-store persistence, and secret redaction inside a deterministic host control plane.

![The Guild RPG Workflow](docs/assets/the-guild-workflow.gif)

## Prerequisites (Windows & POSIX)

* **Node.js** `>= 22.0.0`
* **Git** `>= 2.24`
* **GitHub CLI (`gh`)** authenticated (`gh auth status`)
* **Docker** (when any configured Gauntlet command invokes `docker`)
* **Antigravity CLI (`agy.exe` `v1.5.22`)** on `PATH`, `%LOCALAPPDATA%\agy\bin\agy.exe`, or configured in `guild.local.json`

## Party Roles & Engineering Mapping

| Guild Term | Engineering Role | Control / Mutability |
| :--- | :--- | :--- |
| **The Guild** (`guild`) | Deterministic Host Orchestrator | Non-LLM Node.js CLI; owns Git, GitHub, Gauntlet, quest store, and redaction |
| **Dungeon Master (DM)** | Human Owner | Sole approval authority at Checkpoints 1 & 2 and escalations |
| **Monster / Boss** | GitHub Issue | Unit of work; each execution is a **Quest** |
| **Sage** | Analyst (EGM Drafter/Synthesizer) | Read-only LLM role producing/revising `spec.md` |
| **Goldfish** | Fresh-Context Spec Reviewer | Read-only isolated OS subprocesses auditing `spec.draft.md` per lens |
| **Illusionist** | UI/UX & Visual Spec Designer *(opt-in)* | Read-only LLM role (`--with-illusionist` or `illusionistEnabled`) producing validated `design.md` wireframes & visual specs before Checkpoint 1 |
| **Artificer** | Developer | Sandboxed workspace-edit LLM role editing code and tests |
| **Gauntlet** | Automated QA Gate | Deterministic host runner executing manifest verification commands |
| **Paladin** | Pre-PR Reviewer *(opt-in)* | Read-only LLM role (`--with-paladin`) emitting structured JSON verdict |
| **Bard** | Offline Technical Writer | Read-only LLM role transforming `events.jsonl` + diffs into article drafts |

## Configuration

* **Portable Repository Manifest (`repos/<repo-slug>.json`):** Defines `baseBranch`, `branchTemplate`, `defaultLenses`, `illusionistEnabled`, `paladinEnabled`, `contextExcludeDirs`, `protectedPaths`, `testFilePatterns`, `retryLimits` (including `retryLimits.illusionist`, default `3`), `timeoutsSec` (including `timeoutsSec.illusionist`, default `300`), and `gauntlet` commands without machine-local paths.
* **Workstation-Local Configuration (`guild.local.json`, gitignored):** Copy `guild.local.example.json` to `guild.local.json` to bind local `repoPath` values, host `gitGlobalArgs` (such as `["-c", "http.sslBackend=schannel"]` on Windows), `defaultAdapter`, `model`/`effort`, adapter binary overrides, and `secretEnvVars`.

## CLI Subcommands

* `guild doctor [--repo <path-or-name> | --config <path>] [--no-anim] [--verbose]`
* `guild quest start [--repo <path-or-name> | --config <path>] [--issue <N>] [--lenses <list>] [--branch <name>] [--with-illusionist] [--with-paladin] [--no-comments] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]`
* `guild quest revise <quest-id> [--re-audit] [--no-comments] [--no-anim] [--verbose]`
* `guild quest approve <quest-id> [--with-paladin] [--no-comments] [--allow-open-checkpoints] [--force] [--no-anim] [--verbose]`
* `guild quest resume <quest-id> [--adapter <alt>] [--model <name>] [--effort <level>] [--grant-retries <N>] [--no-comments] [--no-anim] [--verbose]`
* `guild quest status [<quest-id>]`
* `guild quest abort <quest-id> [--to-base]`
* `guild bard <quest-id> [--lang pt-BR|en] [--no-anim] [--verbose]`
* `guild ui [--port 4173] [--host 127.0.0.1] [--quest <quest-id>] [--repo <name>] [--poll-ms 1000] [--open]`

### Built-In CLI Persona Animations

When `stderr` is an interactive TTY, active CLI commands (`guild doctor`, `guild quest start|revise|approve|resume`, and `guild bard`) lazily render a zero-dependency animated RPG stage card on `stderr`—animating **Sage**, **Goldfish**, **Illusionist**, **Artificer**, **Gauntlet**, **Paladin**, **Bard**, and the **Guild** hearth alongside Encounter HP, live elapsed time, rate-limit campfire cooldowns, and persistent one-line milestones while keeping `stdout` 100% ANSI-free:

* **Opt-Out & Environment Controls:** Pass `--no-anim` per command or set `GUILD_NO_ANIM=1` to disable animations globally. Set `NO_COLOR=1` to keep monochrome animations with zero ANSI SGR color codes.
* **Automatic Safe Fallback:** Animations automatically disable in non-TTY/piped output, CI (`CI=true` or `CI=1`), and `TERM=dumb`, degrade to 7-bit ASCII on legacy Windows `conhost.exe`, collapse to a single line on narrow terminals (`columns < 64`), and restore the cursor immediately on completion, error, or `Ctrl+C` (`SIGINT`/`SIGTERM`).

### Exit Codes

* `0`: Success or cleanly paused at Checkpoint 1 / Checkpoint 2
* `1`: CLI usage error, invalid configuration, or unrecoverable failure (`FAILED`)
* `2`: Paused due to sustained quota exhaustion (`PAUSED_QUOTA`)
* `3`: Halted for Dungeon Master intervention (`BLOCKED_DM`)

## Human Checkpoints

1. **Checkpoint 1 (Local Spec & Visual Design Review):** Inspect `quests/<repo-slug>/issue-<N>/<quest-id>/spec.md` (and `design.md` when Illusionist is enabled) in your editor, optionally run `guild quest revise <quest-id>`, and advance with `guild quest approve <quest-id>`.
2. **Checkpoint 2 (GitHub PR Review):** Inspect the opened Pull Request on GitHub, verify Gauntlet summary and modified test list, and merge manually. Run `guild quest resume <quest-id>` later to sync terminal PR state before running `guild bard <quest-id>`.

## Optional 16-Bit RPG Guild Hall Visual Observer (`guild ui`)

**The Guild** includes an optional, strictly read-only local web UI (`npm run ui` or `guild ui`) built with zero third-party runtime dependencies using Node.js built-ins and offline vanilla ES modules:

* **Strictly Read-Only & Decoupled:** Tails `quests/<repo-slug>/issue-<N>/<quest-id>/events.jsonl` and reads `state.json`, allowlisted artifacts, Bard drafts (`drafts/article-*.md`), and `.proc.lock`/`active-checkout.json` status badges without modifying quest files, acquiring locks, or coupling visual logic into the core CLI orchestrator.
* **Live 16-Bit RPG Arena & Replay Battle:** Animates all 7 party roles (**Sage**, **Goldfish**, **Illusionist**, **Artificer**, **Gauntlet**, **Paladin**, **Bard**) and the **Monster / Boss** encounter across all 14 FSM states via Server-Sent Events (SSE), and supports stepping through historical `events.jsonl` logs in **Replay Battle** mode.
* **Loopback-First Security Model:** Binds to `127.0.0.1:4173` by default, validates HTTP `Host` headers against DNS rebinding, enforces `GET`/`HEAD`-only routes with strict CSP headers, applies defense-in-depth secret redaction across API responses and artifact previews, and path-jails artifact previews to an explicit read-only allowlist (blocking `state.json`, baseline snapshots, and `artifacts/aborted-*/**` rollback archives). Pass `--open` to launch your browser automatically.
