# The Guild — Agent-Agnostic Software Factory

**The Guild** (`guild`) is a standalone Node.js CLI (zero third-party runtime npm dependencies) that converts a GitHub Issue into a tested Pull Request and an offline technical writing chronicle while keeping Git operations, verification gates (**Gauntlet**), quest-store persistence, and secret redaction inside a deterministic host control plane.

![The Guild RPG Workflow](docs/assets/the-guild-workflow.gif)

## Prerequisites (Windows & POSIX)

* **Node.js** `>= 22.0.0`
* **Git** `>= 2.24`
* **GitHub CLI (`gh`)** authenticated (`gh auth status`)
* **Docker** (when any configured Gauntlet command invokes `docker`, `worktree.dockerCompose.enabled` is true, or `artificerSandbox.enabled` is true)
* **Coding-Agent CLI (at least one):** Antigravity CLI (`agy`), Claude Code CLI (`claude`), OpenAI Codex CLI (`codex`), or Google Gemini CLI (`gemini`) on `PATH` or configured via `guild.local.json` (`adapters.<name>.binaryPath`) — plus a Linux container image containing the target adapter CLI when `artificerSandbox.enabled` is true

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

* **Portable Repository Manifest (`repos/<repo-slug>.json`):** Defines `baseBranch`, `branchTemplate`, `defaultLenses`, `goldfishConcurrency` (integer `1..4`, default `DEFAULT_GOLDFISH_CONCURRENCY = 1` to run Goldfish lenses sequentially unless opted into bounded parallelism), `illusionistEnabled`, `paladinEnabled`, `contextExcludeDirs`, `protectedPaths`, `testFilePatterns`, `retryLimits` (including `retryLimits.illusionist`, default `3`), `timeoutsSec` (including `timeoutsSec.illusionist`, default `300`), optional `handoffHooks`, optional `artificerParallel` settings, optional `worktree` (including `dockerCompose` overrides), optional portable `artificerSandbox` settings (excluding host-access `mounts`/`passthroughEnv`), and `gauntlet` commands without machine-local paths.
* **Workstation-Local Configuration (`guild.local.json`, gitignored):** Copy `guild.local.example.json` to `guild.local.json` to bind local `repoPath` values, host `gitGlobalArgs` (such as `["-c", "http.sslBackend=schannel"]` on Windows), `defaultAdapter` (`agy`, `claude`, `codex`, `gemini`, or `mock`), `model`/`effort`, `goldfishConcurrency` (integer `1..4` or `null`, falling back to manifest / `DEFAULT_GOLDFISH_CONCURRENCY = 1`), `roleOverrides`, `artificerParallel` overrides (`enabled`, `maxWorkers`, `minFilesForWaves`), `worktree` overrides (global and per-repo `repos.<slug>.worktree`), `artificerSandbox` overrides (global and per-repo, including workstation-only `mounts` and `passthroughEnv`), adapter binary overrides (`adapters.<name>.binaryPath` and `adapters.<name>.containerBinaryPath`), and `secretEnvVars`.

### Coding-Agent CLI Adapters (`agy`, `claude`, `codex`, `gemini`, `mock`)

All adapters implement the normalized `AgentAdapter` contract (`probe`, `requiredEnvVars`, `run`) while keeping process execution (`shell: false`), allowlisted environments, SCM/SSH credential neutralization, and secret redaction inside The Guild's host control plane:

| Adapter | CLI Binary | Auth / Environment Variables | Notes |
| :--- | :--- | :--- | :--- |
| **`agy`** | `agy` / `agy.exe` | `AGY_ACCOUNT` (passthrough) | Supports native `--json-schema`, `--model`, `--effort`, and `agy usage` quota checks |
| **`claude`** | `claude` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` (secret); `CLAUDE_CONFIG_DIR`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_VERTEX`, `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID`, `GOOGLE_APPLICATION_CREDENTIALS` (passthrough) | Uses `--permission-mode plan` (`read_only`) / `--permission-mode acceptEdits --disallowedTools Bash` (`workspace_write`), native `--json-schema`, `--model`, `--effort` |
| **`codex`** | `codex` | `OPENAI_API_KEY`, `CODEX_API_KEY` (secret); `CODEX_HOME`, `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` (passthrough) | Uses `codex exec --json --sandbox read-only` / `workspace-write`, `--model`, `-c model_reasoning_effort=...`, prompt-injected JSON Schema |
| **`gemini`** | `gemini` | `GEMINI_API_KEY`, `GOOGLE_API_KEY` (secret); `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_APPLICATION_CREDENTIALS`, `GEMINI_CLI_HOME` (passthrough) | Uses `--output-format json --approval-mode plan` / `auto_edit`, `--model`, prompt-injected JSON Schema (`effort` ignored) |
| **`mock`** | in-process | `GUILD_MOCK_SCENARIO_FILE` (passthrough) | Offline deterministic scenario runner for automated tests |

* **Adapter selection & mid-quest switching:** Override `defaultAdapter` per command via `--adapter <name>` on `guild doctor`, `guild quest start`, `guild quest resume` (e.g., switching vendors after `PAUSED_QUOTA`), and `guild bard`. When switching to a different vendor adapter without passing `--model`, The Guild automatically bypasses `guild.local.json` `model` / `roleOverrides.<role>.model` and clears stale cross-vendor persisted models so the alternate CLI falls back to its own default model (while preserving cross-vendor `effort` overrides).
* **Windows npm `.cmd` shim resolution:** Global npm installs of `claude`, `codex`, and `gemini` place extensionless POSIX scripts, `.ps1` scripts, and `.cmd` shims in `%APPDATA%\npm\`. Under `shell: false`, The Guild skips extensionless POSIX scripts and `.ps1` files on Windows, prefers native `.exe`/`.com` binaries, and automatically unwraps standard npm `.cmd` shims to `process.execPath` (`node.exe`) + the resolved `.js` entrypoint.
* **POSIX `XDG_CONFIG_HOME` isolation:** To neutralize host Git/GitHub credentials, agent subprocesses run with `XDG_CONFIG_HOME` redirected to `.runtime/empty-gitconfig-dir`. On Linux/macOS, CLIs using `~/.claude`, `~/.codex`, or `~/.gemini` via `HOME` work directly; if your credentials or Google Application Default Credentials (ADC) live under `$XDG_CONFIG_HOME`, set the corresponding explicit variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or `GEMINI_CLI_HOME`).

### Cost-Tiered Role Overrides, Wave Tuning & Gauntlet Timeouts

* **Cost-Tiered `roleOverrides` (`guild.local.json`):** Configure per-role `{ "model": "<name-or-null>", "effort": "<level-or-null>" }` overrides for `sage`, `goldfish`, `illusionist`, `artificerPlanner`, `artificer`, `artificerWorker`, `artificerFix`, `paladin`, and `bard` (see `guild.local.example.json` for a recommended preset keeping stronger effort on `sage`, `goldfish`, and `artificerPlanner` while routing leaf workers and surgical fixes to faster/lower-effort tiers).
  * **Fallback & precedence chains:**
    * Default roles (`sage`, `goldfish`, `illusionist`, `artificer`, `paladin`, `bard`): CLI `--model`/`--effort` → `roleOverrides.<role>` → `guild.local.json` base `model`/`effort`.
    * `artificer` (`profile: "planner"`): `roleOverrides.artificerPlanner` → CLI `--model`/`--effort` → `roleOverrides.artificer` → base.
    * `artificer` (`profile: "leaf"`): CLI `--worker-model`/`--worker-effort` → `roleOverrides.artificerWorker` → CLI `--model`/`--effort` → `roleOverrides.artificer` → base.
    * `artificer` (`profile: "fix"`, used on surgical post-Gauntlet and post-Paladin retries): CLI `--model`/`--effort` → `roleOverrides.artificerFix` → `roleOverrides.artificer` → base.
* **Parallel Wave Tuning (`artificerParallel`):** Both `repos/<repo-slug>.json` and `guild.local.json` accept `enabled` (boolean, default `false`), `maxWorkers` (`1..8`, default `2`), and `minFilesForWaves` (`null` or integer `>= 0`; default `null`). Portable manifests (`repos/<repo-slug>.json`) additionally accept `maxPlanRetries` (`0..5`, default `2`), `plannerTimeoutSec` (integer `>= 10`, default `180`), `workerTimeoutSec` (`null` or integer `>= 10`, default `null`), and `fallbackToSingle` (boolean, default `true`). When `minFilesForWaves` is positive, Attempt 1 skips the wave planner and runs single-Artificer mode directly if the spec references fewer than `minFilesForWaves` target files (0 extracted files is treated as indeterminate and still invokes the planner). Set `"minFilesForWaves": 0` in `guild.local.json` to disable a positive manifest threshold locally.
* **Gauntlet Timeout Escalation (`failureKind: "timeout"`):** When a Gauntlet run fails solely because required command(s) timed out, The Guild halts immediately in `BLOCKED_DM` with an actionable escalation message instead of incrementing `retryCounts.gauntlet` or spending an Artificer retry. After raising `timeoutsSec.gauntlet` or fixing slow/hanging tests, `guild quest resume <quest-id>` re-runs `GAUNTLET` directly without invoking Artificer.

### Declarative Handoff-Log Hooks (`handoffHooks`)

Target repositories can opt into deterministic, non-LLM handoff-log updates (such as `docs/notes/progress.md` or `CHANGELOG.md`) via the optional `handoffHooks` array in `repos/<repo-slug>.json` (default `[]`):

```json
"handoffHooks": [
  {
    "name": "progress-log",
    "path": "docs/notes/progress.md",
    "mode": "prepend_after_marker",
    "marker": "<!-- GUILD:HANDOFF -->",
    "template": "\n## {{date}} — Issue #{{issue_number}}: {{issue_title}}\n\n{{pr_summary}}\n\n### Verification ({{gauntlet_verdict}})\n{{gauntlet_results}}\n",
    "createIfMissing": false
  }
]
```

* **Hook fields:**
  * `name` *(optional string)*: Human-readable label (defaults to the normalized `path`).
  * `path` *(required string)*: Exact repo-relative file path (normalized with POSIX slashes; rejects leading slashes, Windows drive prefixes, `.`/`..` traversal, globs, `.git`, and forbidden secret files such as `.env*`, `*.pem`, `*.key`).
  * `mode` *(required)*: Either `"prepend_after_marker"` (inserts the rendered block immediately after the first occurrence of `marker` in an existing file) or `"append"` (appends the rendered block to the end of the target file).
  * `marker` *(required for `prepend_after_marker`, forbidden for `append`)*: Exact non-empty string marker to match in the target file.
  * `template` *(required non-empty string)*: Template rendered with single-pass `{{placeholder}}` substitution (unknown or malformed placeholders are rejected up front during manifest validation).
  * `createIfMissing` *(optional boolean, default `false`)*: Creates the target file (and contained parent directories) when missing; only permitted when `mode` is `"append"` (rejected when `mode` is `"prepend_after_marker"`).
* **Supported `{{placeholder}}` variables (13):** `quest_id`, `issue_number`, `issue_title`, `issue_url`, `branch_name`, `pr_title`, `pr_summary`, `gauntlet_verdict`, `gauntlet_results`, `changed_files`, `modified_tests`, `date` (UTC `YYYY-MM-DD`), and `timestamp` (UTC ISO-8601). Substitution runs in a single pass so values containing `{{...}}` are never recursively expanded.
* **Execution, redaction & `protectedPaths` protection:**
  * **Deterministic control-plane execution:** Runs strictly in-process (non-LLM, zero shell execution) during `PR_PUBLISHING` **before** `createSquashedCommit`, committing a crash-recoverable checkpoint (`wip(guild): handoff hooks`) and redacted `artifacts/handoff-hooks.patch` so handoff-log updates fold cleanly into the single squashed PR commit.
  * **Transactional safety & secret redaction:** Validates containment (rejecting symlink escapes and non-regular files) and renders all hooks in memory before touching disk (zero partial writes on failure), passes every rendered block through The Guild's secret redactor (`redact`), and fails closed to `BLOCKED_DM` on missing markers, missing target files, path escapes, or `.gitignore`d targets.
  * **Automatic `protectedPaths` coverage:** Every configured `handoffHooks[].path` is automatically unioned into Artificer's effective `protectedPaths` (covering single-mode audits, wave planner prompts and static validation, parallel worker audits, and post-merge audits) even if omitted from `manifest.protectedPaths`. Only the control-plane hook runner in `PR_PUBLISHING` is authorized to update those exact target paths.

### Parallel Quests via `git worktree` & Docker Compose Overrides

Multiple quests can run concurrently against the same target repository by enabling opt-in per-quest `git worktree` isolation (via `worktree.enabled: true` in `repos/<repo-slug>.json`, `guild.local.json`, or `--worktree` on `guild quest start` / `guild quest approve`):

```json
"worktree": {
  "enabled": true,
  "cleanupOn": "pr_opened",
  "maxSlots": 16,
  "dockerCompose": {
    "enabled": true,
    "files": ["docker-compose.yml"],
    "projectNameTemplate": "{repo_slug}-q{slot}",
    "portOffsetStep": 100,
    "portEnvVars": { "POSTGRES_PORT": 5432, "API_PORT": 4000 },
    "servicePorts": {
      "db": [{ "baseHostPort": 5432, "containerPort": 5432, "hostIp": "127.0.0.1" }]
    },
    "env": { "MIX_ENV": "test", "COMPOSE_ENV_TAG": "{compose_project}" },
    "overrideFile": null,
    "gitWorktreeMount": {
      "mode": "auto",
      "services": ["api"],
      "containerRepoPath": "/app",
      "containerGitDir": "/guild-git"
    },
    "startupCmd": ["docker", "compose", "up", "-d", "db"],
    "teardownOnCleanup": true
  }
}
```

* **Isolation & concurrency:** Each worktree quest holds a per-quest `<questDir>/.proc.lock`, an atomic slot lease (`quests/<repo-slug>/leases/slot-<N>.json`), and serializes shared `.git` metadata mutations via a brief async `quests/<repo-slug>/.git-ops.lock`. Primary checkouts remain untouched (even with local uncommitted edits).
* **Docker Compose & Windows `.git` handling:** Sibling worktrees receive unique Compose project names (`-p`), slot-offset host ports (`portEnvVars` and generated `ports: !override` YAML requiring Docker Compose `>= 2.24.0`), isolated project-scoped volumes, optional `startupCmd`, and deterministic `docker compose down -v --remove-orphans` teardown. On Windows, linked worktree `.git` pointer files are resolved inside Linux containers via ephemeral read-only long-syntax bind mounts (`/guild-git` and `container-gitfile`) without mutating the host `.git` file.
* **Safe disk pruning (`guild gc`):** Prunes terminal quests (`COMPLETED`, `ABORTED`, `FAILED`) beyond `--keep-last` (default `10`) and `--max-age` (default `30` days), old rollback archives (`--archive-max-age`, default `7` days) and logs (`--logs-max-age`, default `14` days) inside retained terminal quests, orphaned `.runtime/` worktrees/Compose override directories, and empty `issue-<N>/` folders while strictly protecting non-terminal, live-locked, active-leased, and corrupt-state quests. Always preview with `guild gc --dry-run`.

### Containerized Artificer Sandboxing (`artificerSandbox`)

`workspace_write` Artificer turns (single-Artificer, surgical fixes, continuation mode, and bounded parallel wave workers) can run inside ephemeral Linux Docker containers (`docker run --rm --init`) for kernel-enforced host-filesystem isolation and `.git/` tamper immunity while `read_only` roles (`sage`, `goldfish`, `illusionist`, `paladin`, `bard`, and the wave planner) continue running on the host:

```json
"artificerSandbox": {
  "enabled": true,
  "image": "my-org/guild-artificer-agy:latest",
  "containerRepoPath": "/workspace",
  "containerPromptDir": "/guild-prompt",
  "user": "auto",
  "pidsLimit": 256,
  "dropCapabilities": true,
  "readOnlyRootfs": false,
  "disableAdapterInnerSandbox": false,
  "env": {},
  "passthroughEnv": [],
  "mounts": [
    { "source": "/path/to/host/auth-dir", "target": "/tmp/.agy-auth", "readonly": true }
  ]
}
```

* **Prerequisites & image contract:** Requires a running Docker daemon (Docker Desktop/WSL2 on Windows, Docker Desktop on macOS, or Docker Engine on Linux) and a user-supplied Linux image containing the target coding-agent CLI (e.g., `agy` on `PATH` inside the image, or overridden via `adapters.<name>.containerBinaryPath` in `guild.local.json`). Verify readiness with `guild doctor --repo <slug> --sandbox [--sandbox-image <image>]`.
* **Filesystem & `.git/` isolation:** Mounts **only** the active target working tree (`repoPath` or worker `worktreePath`) at `containerRepoPath` (default `/workspace`) and read-only prompt/reference/schema files at `containerPromptDir` (default `/guild-prompt`). Shadows `<containerRepoPath>/.git` read-only using persistent empty mask assets in `.runtime/` (`empty-git-mask-dir` for standard checkouts, 0-byte `empty-git-mask-file` for linked `git worktree` checkouts), failing closed if `.git` is a symlink or mask assets are tampered with.
* **Security split (`repos/<slug>.json` vs. `guild.local.json`):** Portable manifests may configure `enabled`, `image`, `containerRepoPath`, `containerPromptDir`, `network`, `user`, `cpus`, `memory`, `pidsLimit`, `readOnlyRootfs`, `dropCapabilities`, `disableAdapterInnerSandbox`, and static `env`, but **cannot** declare host `mounts` or `passthroughEnv` (rejected with `SCHEMA_VIOLATION`). Workstation auth/credential `mounts` and API-key `passthroughEnv` are allowed solely in trusted `guild.local.json` (global or per-repo).
* **Environment, `HOME=/tmp`, & auth mounts:** Forwarded secrets and `passthroughEnv` vars are passed as `-e KEY` (never in Docker `argv`) and automatically registered for streaming secret redaction; Linux Git/GH/SSH neutralizers (`GIT_SSH_COMMAND=false`, `GIT_CONFIG_GLOBAL=/dev/null`, `XDG_CONFIG_HOME=/guild-empty/xdg`, etc.) are appended last. On Linux hosts, `user: "auto"` maps `--user <uid>:<gid>` and injects `HOME=/tmp` (unless `env.HOME` is explicitly set) so numeric UIDs absent from container `/etc/passwd` stay writable; because `XDG_CONFIG_HOME` is neutralized, mount workstation auth directories into `$HOME`-relative or CLI-specific paths alongside matching `env` settings. On Windows/macOS Docker Desktop, `user: "auto"` omits `--user`.
* **Hardening & cleanup:** Applies `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, and `--pids-limit 256` by default, labels every container with `guild.quest=<questId>`, `guild.role=artificer`, and `guild.sandbox=artificer`, and force-removes containers immediately on timeout, `AbortSignal`, `SIGINT`/`SIGTERM`, or `guild quest abort` (always before removing ephemeral worktrees). Toggle per-command with `--sandbox` / `--no-sandbox` and `--sandbox-image <image>`.

## CLI Subcommands

* `guild doctor [--repo <path-or-name> | --config <path>] [--adapter <name>] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--no-anim] [--verbose]`
* `guild quest start [--repo <path-or-name> | --config <path>] [--issue <N>] [--lenses <list>] [--goldfish-concurrency <N>] [--branch <name>] [--with-illusionist] [--with-paladin] [--worktree | --no-worktree] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--no-comments] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]`
* `guild quest revise <quest-id> [--re-audit] [--goldfish-concurrency <N>] [--no-comments] [--no-anim] [--verbose]`
* `guild quest approve <quest-id> [--with-paladin] [--worktree | --no-worktree] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--no-comments] [--allow-open-checkpoints] [--force] [--no-anim] [--verbose]`
* `guild quest resume <quest-id> [--adapter <alt>] [--model <name>] [--effort <level>] [--goldfish-concurrency <N>] [--sandbox | --no-sandbox] [--sandbox-image <image>] [--parallel | --no-parallel] [--max-workers <N>] [--worker-model <name>] [--worker-effort <level>] [--grant-retries <N>] [--no-comments] [--no-anim] [--verbose]`
* `guild quest status [<quest-id>]`
* `guild quest abort <quest-id> [--to-base]`
* `guild gc [--repo <slug>] [--dry-run] [--keep-last <N>] [--max-age <days>] [--logs-max-age <days>] [--archive-max-age <days>] [--no-worktrees] [--json]`
* `guild bard <quest-id> [--lang pt-BR|en] [--adapter <name>] [--model <name>] [--effort <level>] [--no-anim] [--verbose]`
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
2. **Checkpoint 2 (GitHub PR Review & On-Demand Rework Loop):** Inspect the opened Pull Request on GitHub, verify the Gauntlet summary and modified test list, and either merge manually or submit a `CHANGES_REQUESTED` review with inline diff comments. Run `guild quest resume <quest-id>` on demand to synchronize terminal PR state (`MERGED -> COMPLETED`, `CLOSED -> ABORTED`) or—when new trusted `CHANGES_REQUESTED` feedback is present and `remoteHeadSha` has not drifted—serialize redacted review feedback into `artifacts/pr-feedback.md`, re-run `IMPLEMENTING -> GAUNTLET -> [PALADIN] -> PR_PUBLISHING` (pushing a single fast-forward rework commit with zero force-pushing), and return to `AWAITING_PR_APPROVAL`. Manual commits pushed to the PR branch trigger `REMOTE_HEAD_DRIFT` escalation to `BLOCKED_DM` without mutating the local repository, and The Guild never auto-merges Pull Requests.

## Optional 16-Bit RPG Guild Hall Visual Observer (`guild ui`)

**The Guild** includes an optional, strictly read-only local web UI (`npm run ui` or `guild ui`) built with zero third-party runtime dependencies using Node.js built-ins and offline vanilla ES modules:

* **Strictly Read-Only & Decoupled:** Tails `quests/<repo-slug>/issue-<N>/<quest-id>/events.jsonl` and reads `state.json`, allowlisted artifacts, Bard drafts (`drafts/article-*.md`), and `.proc.lock`/`active-checkout.json` status badges without modifying quest files, acquiring locks, or coupling visual logic into the core CLI orchestrator.
* **Live 16-Bit RPG Arena & Replay Battle:** Animates all 7 party roles (**Sage**, **Goldfish**, **Illusionist**, **Artificer**, **Gauntlet**, **Paladin**, **Bard**) and the **Monster / Boss** encounter across all 14 FSM states via Server-Sent Events (SSE), and supports stepping through historical `events.jsonl` logs in **Replay Battle** mode.
* **Loopback-First Security Model:** Binds to `127.0.0.1:4173` by default, validates HTTP `Host` headers against DNS rebinding, enforces `GET`/`HEAD`-only routes with strict CSP headers, applies defense-in-depth secret redaction across API responses and artifact previews, and path-jails artifact previews to an explicit read-only allowlist (blocking `state.json`, baseline snapshots, and `artifacts/aborted-*/**` rollback archives). Pass `--open` to launch your browser automatically.

## Development & Fail-Fast Gauntlet Checks

**The Guild** keeps **zero third-party runtime npm dependencies** (`bin/`, `src/`, and `tools/` import only Node.js built-ins and relative modules) while using a minimal, offline-capable `devDependencies` toolchain (`oxlint`, `typescript`, `@types/node`) for fast local and Gauntlet static verification.

### One-Time Dev Tooling Setup

Install dev dependencies once in the repository root:

```bash
npm install
```

### Verification Scripts

| Script | Command | Purpose |
| :--- | :--- | :--- |
| `npm run lint` | `node tools/check.mjs lint` | Fast AST lint across `bin/`, `src/`, `test/`, and `tools/` via `oxlint` (`.oxlintrc.json`) |
| `npm run typecheck` | `node tools/check.mjs typecheck` | Zero-build JSDoc static typechecking via `tsc --noEmit` (`tsconfig.json`, `checkJs: false` + `// @ts-check` opt-in on core contracts) |
| `npm run test:unit` | `node tools/check.mjs test:unit` | Fast unit-test slice excluding slow FSM/worktree integration suites |
| `npm test` | `node --test` | Full unit + integration test suite |
| `npm run check` | `node tools/check.mjs all` | Runs `lint` → `typecheck` → `test:unit` → `test` fail-fast |
| `npm run ui` | `node bin/guild.mjs ui` | Starts the optional read-only 16-bit RPG Guild Hall Visual Observer (`127.0.0.1:4173`) |

### Fail-Fast Gauntlet Pipeline & `tools/check.mjs`

`repos/the-guild.json` runs the 4-stage fail-fast Gauntlet pipeline in order (`required: true`, `continueOnFail: false`):

1. **`lint`** (`node tools/check.mjs lint`) — catches syntax errors, undefined identifiers, unused variables, and structural async/Promise bugs in milliseconds.
2. **`typecheck`** (`node tools/check.mjs typecheck`) — validates JSDoc contracts on all 14 opted-in `// @ts-check` modules (`src/adapters/claude.mjs`, `src/adapters/codex.mjs`, `src/adapters/gemini.mjs`, `src/adapters/index.mjs`, `src/adapters/shared.mjs`, `src/core/github.mjs`, `src/core/sandbox.mjs`, `src/core/store.mjs`, `src/core/types.mjs`, `src/core/usage.mjs`, `src/core/validators.mjs`, `tools/acp-client.mjs`, `tools/bench-acp.mjs`, `tools/check.mjs`) without emitting JS or requiring a build step.
3. **`test:unit`** (`node tools/check.mjs test:unit`) — deterministically discovers fast unit tests under `test/`, excluding heavy integration suites (`test/fsm*.test.mjs`, `test/artificer-parallel.test.mjs`, `test/worktree-parallel.test.mjs`).
4. **`test`** (`node --test`) — runs the full test suite only after all fast pre-checks pass.

`tools/check.mjs` is intentionally self-contained (zero imports from `src/`), spawns Node entrypoints directly with `shell: false` (avoiding Windows `.cmd` shim rejection in `spawnProcess`), injects `--use-system-ca` into `NODE_OPTIONS` when supported by Node (matching `buildAgentEnv` and Gauntlet), and resolves `node_modules` from the linked main repository checkout automatically when running inside isolated `git worktree` quests (forwarding `--typeRoots` to `tsc` when needed).
