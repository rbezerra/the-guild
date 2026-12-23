// @ts-check
/**
 * Shared JSDoc type contracts for The Guild's control-plane modules.
 * Zero runtime cost: consumed only by TypeScript (`tsc --noEmit` with `// @ts-check`).
 */

/**
 * Error with structured control-plane metadata attached by Guild subsystems.
 * @typedef {Error & {
 *   code?: string,
 *   holder?: any,
 *   maxSlots?: number,
 *   errors?: Array<{ path: string, message: string }>,
 *   files?: string[],
 *   exitCode?: number | null,
 *   stderr?: string,
 *   stdout?: string,
 *   remoteSha?: string | null,
 *   worktreePath?: string,
 *   repoPath?: string,
 *   hookName?: string,
 *   targetPath?: string,
 *   marker?: string,
 *   specUnresolved?: string[],
 *   designUnresolved?: string[],
 *   lockedMode?: string,
 *   requestedMode?: string,
 *   [key: string]: any,
 * }} GuildError
 */

/**
 * Serialized state persistence callback returned by `makePersister`.
 * @typedef {((stateOrUpdater: QuestState | ((current: QuestState) => QuestState | void | Promise<QuestState | void>)) => Promise<QuestState>) & { supportsUpdater?: boolean }} StatePersister
 */

/**
 * Normalized token usage snapshot for a single LLM invocation.
 * @typedef {{
 *   inputTokens: number,
 *   outputTokens: number,
 *   thinkingTokens: number,
 *   cacheReadTokens: number,
 *   totalTokens: number,
 *   estimated: boolean,
 *   costUsd?: number,
 * }} NormalizedUsage
 */

/**
 * Request passed to the control-plane `exec` callback by an `AgentAdapter`.
 * @typedef {{
 *   command: string,
 *   args?: string[],
 *   stdinText?: string | null,
 *   timeoutMs?: number,
 *   logName?: string | null,
 *   signal?: AbortSignal | null,
 * }} AdapterExecRequest
 */

/**
 * Result returned by the control-plane `exec` callback.
 * @typedef {{
 *   exitCode: number | null,
 *   durationMs: number,
 *   timedOut: boolean,
 *   aborted?: boolean,
 *   stdoutText: string,
 *   stderrText: string,
 * }} AdapterExecResult
 */

/**
 * Control-plane subprocess execution callback provided to adapters.
 * @typedef {(req: AdapterExecRequest) => Promise<AdapterExecResult>} AdapterExecFn
 */

/**
 * Environment variable allowlist declared by an adapter.
 * @typedef {{
 *   passthrough: string[],
 *   secret: string[],
 * }} AdapterRequiredEnvVars
 */

/**
 * Result returned by `AgentAdapter.probe(exec)`.
 * @typedef {{
 *   ok: boolean,
 *   version: string,
 *   binaryPath: string,
 *   details?: string,
 * }} AdapterProbeResult
 */

/**
 * Request passed to `AgentAdapter.run(request)`.
 * @typedef {{
 *   role?: string,
 *   promptFile: string,
 *   cwd?: string,
 *   permissionMode: "read_only" | "workspace_write",
 *   outputSchemaPath?: string | null,
 *   model?: string | null,
 *   effort?: string | null,
 *   timeoutMs?: number,
 *   exec: AdapterExecFn,
 *   signal?: AbortSignal | null,
 *   [key: string]: any,
 * }} AdapterRunRequest
 */

/**
 * Normalized status codes returned by `AgentAdapter.run(request)`.
 * @typedef {"ok" | "quota_exhausted" | "rate_limited" | "auth_error" | "timeout" | "crash" | "aborted"} AdapterRunStatus
 */

/**
 * Normalized result returned by `AgentAdapter.run(request)`.
 * @typedef {{
 *   status: AdapterRunStatus,
 *   exitCode: number | null,
 *   durationMs: number,
 *   resultText: string,
 *   structuredOutput?: Record<string, any>,
 *   usage?: NormalizedUsage,
 *   error?: string,
 * }} AdapterRunResult
 */

/**
 * Normalized coding-agent CLI adapter contract.
 * @typedef {{
 *   name: string,
 *   requiredEnvVars: () => AdapterRequiredEnvVars,
 *   probe: (exec?: AdapterExecFn) => Promise<AdapterProbeResult>,
 *   run: (request: AdapterRunRequest) => Promise<AdapterRunResult>,
 * }} AgentAdapter
 */

/**
 * Aggregated token usage counters for totals, personas, or individual tasks.
 * @typedef {{
 *   inputTokens: number,
 *   outputTokens: number,
 *   thinkingTokens: number,
 *   cacheReadTokens: number,
 *   totalTokens: number,
 *   calls: number,
 *   estimatedCalls: number,
 *   unmeasuredCalls: number,
 *   durationMs?: number,
 *   costUsd?: number,
 *   tasks?: Record<string, TokenUsageBucket>,
 * }} TokenUsageBucket
 */

/**
 * Persisted quest token usage ledger (`state.tokenUsage`).
 * @typedef {{
 *   totals: TokenUsageBucket,
 *   byPersona: Record<string, TokenUsageBucket>,
 *   invocations: Array<Record<string, any>>,
 * }} TokenUsageLedger
 */

/**
 * Snapshot of a GitHub Issue stored on quest state.
 * @typedef {{
 *   number: number,
 *   title: string,
 *   body: string,
 *   labels: string[],
 *   state: string,
 *   url: string,
 * }} IssueSnapshot
 */

/**
 * Summary entry returned by `listOpenIssues`.
 * @typedef {{
 *   number: number,
 *   title: string,
 *   labels: string[],
 *   state: string,
 *   url: string,
 *   updatedAt: string,
 * }} GitHubIssueSummary
 */

/**
 * Options accepted by `src/core/github.mjs` wrappers.
 * @typedef {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   ghBin?: string,
 *   timeoutMs?: number,
 *   secretValues?: string[],
 *   exec?: (req: {
 *     command: string,
 *     args: string[],
 *     cwd: string,
 *     env: NodeJS.ProcessEnv,
 *     timeoutMs: number,
 *     secretValues: string[],
 *   }) => Promise<{
 *     exitCode: number | null,
 *     timedOut: boolean,
 *     stdoutText: string,
 *     stderrText: string,
 *   }>,
 * }} GhExecOptions
 */

/**
 * Result of `checkAuth`.
 * @typedef {{
 *   ok: boolean,
 *   details: string,
 * }} AuthStatus
 */

/**
 * Minimal Pull Request reference `{ number, url }`.
 * @typedef {{
 *   number: number,
 *   url: string,
 * }} PullRequestRef
 */

/**
 * Pull Request state summary returned by `viewPullRequestState`.
 * @typedef {{
 *   number: number,
 *   url: string,
 *   state: string,
 * }} PullRequestStateInfo
 */

/**
 * Normalized Pull Request review summary entry.
 * @typedef {{
 *   id: string,
 *   author: string,
 *   authorAssociation: string,
 *   state: string,
 *   body: string,
 *   submittedAt: string,
 *   commitOid: string | null,
 * }} PullRequestReviewEntry
 */

/**
 * Normalized inline review thread comment entry.
 * @typedef {{
 *   id: string,
 *   reviewId: string | null,
 *   author: string,
 *   authorAssociation: string,
 *   path: string,
 *   line: number | null,
 *   originalLine: number | null,
 *   diffHunk: string,
 *   body: string,
 *   createdAt: string,
 *   isResolved: boolean,
 *   isOutdated: boolean,
 *   url: string,
 * }} PullRequestReviewComment
 */

/**
 * Full Pull Request review snapshot returned by `viewPullRequestReview`.
 * @typedef {{
 *   number: number,
 *   url: string,
 *   state: string,
 *   reviewDecision: string | null,
 *   remoteHeadSha: string | null,
 *   reviews: PullRequestReviewEntry[],
 *   reviewComments: PullRequestReviewComment[],
 * }} PullRequestReviewSnapshot
 */

/**
 * Result of `commentOnIssue` or `commentOnPullRequest`.
 * @typedef {{
 *   number: number,
 *   url: string,
 * }} GitHubCommentResult
 */

/**
 * Resolved directory and file paths for a quest store.
 * @typedef {{
 *   questDir: string,
 *   statePath: string,
 *   eventsPath: string,
 *   artifactsDir: string,
 *   logsDir: string,
 *   draftsDir: string,
 * }} QuestPaths
 */

/**
 * Active or removed worktree metadata stored on `state.worktree`.
 * @typedef {{
 *   path: string,
 *   slot: number | null,
 *   composeProject: string | null,
 *   portEnv: Record<string, string>,
 *   createdAt: string | null,
 *   removedAt: string | null,
 *   composeTornDownAt: string | null,
 *   [key: string]: any,
 * }} WorktreeState
 */

/**
 * Checkpoint 1 approval metadata stored on `state.checkpoint1`.
 * @typedef {{
 *   specSha256: string | null,
 *   manualDiffPath: string | null,
 *   designSha256: string | null,
 *   designManualDiffPath: string | null,
 *   approvedAt: string | null,
 * }} Checkpoint1State
 */

/**
 * Per-stage retry counters used for `retryCounts` and `grantedRetries`.
 * @typedef {{
 *   spec: number,
 *   illusionist: number,
 *   gauntlet: number,
 *   paladin: number,
 *   prRework?: number,
 *   artificerAttempts: number,
 * }} RetryCounts
 */

/**
 * Crash-recoverable publishing checkpoints stored on `state.publishing`.
 * @typedef {{
 *   handoffHooksApplied: boolean,
 *   handoffHooksSha: string | null,
 *   squashBaseSha: string | null,
 *   expectedRemoteSha: string | null,
 *   squashedSha: string | null,
 *   pushedSha: string | null,
 *   prNumber: number | null,
 *   prUrl: string | null,
 * }} PublishingState
 */

/**
 * Escalation details stored on `state.escalation`.
 * @typedef {{
 *   reason: string | null,
 *   failedState: string | null,
 *   summary: string | null,
 *   archiveDir: string | null,
 *   occurredAt: string | null,
 *   code?: string | null,
 *   expectedHeadSha?: string | null,
 *   remoteHeadSha?: string | null,
 *   [key: string]: any,
 * }} EscalationState
 */

/**
 * Pull Request lifecycle tracking stored on `state.pr`.
 * @typedef {{
 *   number: number | null,
 *   url: string | null,
 *   state: string | null,
 *   headSha: string | null,
 *   reviewDecision: string | null,
 *   reworkRound: number,
 *   reworkStartAttempt: number | null,
 *   processedReviewIds: string[],
 *   pendingReviewIds: string[],
 *   lastFeedbackSha256: string | null,
 *   lastSyncedAt: string | null,
 * }} PrState
 */

/**
 * Persisted sanitized Artificer sandbox summary stored on `state.artificerSandbox`.
 * Never stores host mount paths or secret environment values.
 * @typedef {{
 *   enabled: boolean,
 *   image: string | null,
 * }} ArtificerSandboxState
 */

/**
 * Persisted v1 Quest state (`state.json`).
 * @typedef {{
 *   schemaVersion: number,
 *   questId: string,
 *   repoSlug: string,
 *   state: string,
 *   adapter: string | null,
 *   model: string | null,
 *   effort: string | null,
 *   cliModel?: string | null,
 *   cliEffort?: string | null,
 *   paladinEnabled: boolean,
 *   illusionistEnabled: boolean,
 *   issueComments?: boolean,
 *   checkoutMode: "in_place" | "worktree",
 *   worktree: WorktreeState | null,
 *   lenses: string[],
 *   goldfishConcurrency?: number,
 *   baseBranch: string,
 *   branchName: string,
 *   baseSha: string | null,
 *   lastCheckpointSha: string | null,
 *   specRevision: number,
 *   interruptedState: string | null,
 *   issueSnapshot: IssueSnapshot,
 *   issueBodySha256: string,
 *   retryCounts: RetryCounts,
 *   grantedRetries: RetryCounts,
 *   substeps: Record<string, any>,
 *   artificer: Record<string, any> | null,
 *   artificerParallel?: Record<string, any> | null,
 *   artificerSandbox?: ArtificerSandboxState | null,
 *   postedComments: Record<string, any>,
 *   checkpoint1: Checkpoint1State,
 *   publishing: PublishingState,
 *   escalation: EscalationState,
 *   pr: PrState,
 *   tokenUsage: TokenUsageLedger,
 *   createdAt: string,
 *   updatedAt: string,
 * }} QuestState
 */

/**
 * Outcome returned by top-level FSM lifecycle transitions (`startQuest`, `reviseSpec`,
 * `approveSpec`, `resumeQuest`, `abortQuest`).
 * @typedef {{
 *   ok: boolean,
 *   questId: string,
 *   questDir: string,
 *   state: QuestState,
 *   specPath?: string,
 *   baselinePath?: string,
 *   designPath?: string,
 *   designBaselinePath?: string,
 *   unresolvedCheckpoints?: string[],
 *   archivedSpecPath?: string | null,
 *   archivedDesignPath?: string | null,
 *   diffSummary?: string,
 *   designDiffSummary?: string,
 *   pr?: { number: number | null, url: string | null, state?: string | null } | null,
 *   pauseOrBlock?: string | null,
 *   reason?: string,
 *   terminal?: boolean,
 *   awaiting?: string,
 *   alreadyAborted?: boolean,
 * }} QuestActionResult
 */

/**
 * Chronicle event record persisted in `events.jsonl`.
 * @typedef {{
 *   schemaVersion?: number,
 *   seq?: number,
 *   ts?: string,
 *   questId?: string,
 *   eventType: string,
 *   fromState?: string | null,
 *   toState?: string | null,
 *   actor?: string,
 *   summary?: string,
 *   [key: string]: any,
 * }} ChronicleEvent
 */

/**
 * Process lock handle returned by `acquireProcessLock` and `acquireQuestProcessLock`.
 * @typedef {{
 *   release: () => void,
 *   lockPath: string,
 * }} ProcessLockHandle
 */

/**
 * In-place checkout lease stored in `active-checkout.json`.
 * @typedef {{
 *   questId: string,
 *   repoSlug: string,
 *   branchName: string,
 *   acquiredAt: string,
 * }} CheckoutLease
 */

/**
 * Worktree slot lease stored in `leases/slot-<N>.json`.
 * @typedef {{
 *   schemaVersion: number,
 *   slot: number,
 *   questId: string,
 *   repoSlug: string,
 *   branchName: string,
 *   worktreePath: string | null,
 *   composeProject: string | null,
 *   portEnv: Record<string, string>,
 *   acquiredAt: string,
 *   updatedAt?: string,
 * }} WorktreeLease
 */

export {};
