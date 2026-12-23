# Evaluation & ADR: ACP Transport (`agy acp`) vs. Single-Shot Print Transports

- **Issue:** #8 — Evaluate ACP transport (`agy acp`) for structured streaming
- **Status:** Evaluated — **Deferred for production adoption** (pending live workstation benchmarks)
- **Evaluated Modules:** [`src/adapters/agy.mjs`](../../src/adapters/agy.mjs), [`src/core/process.mjs`](../../src/core/process.mjs), [`src/core/redactor.mjs`](../../src/core/redactor.mjs), [`src/core/usage.mjs`](../../src/core/usage.mjs), [`src/core/validators.mjs`](../../src/core/validators.mjs), [`src/fsm/engine.mjs`](../../src/fsm/engine.mjs), [`src/roles/sage.mjs`](../../src/roles/sage.mjs)
- **Spike & Benchmark Harness:** [`tools/acp-client.mjs`](../../tools/acp-client.mjs), [`tools/bench-acp.mjs`](../../tools/bench-acp.mjs), [`test/acp-spike.test.mjs`](../../test/acp-spike.test.mjs)
- **Post-Evaluation Scope Note:** Drafted in parallel with PR #39 (Issue #7) and PR #40 (Issue #1). This evaluation covers [`src/adapters/agy.mjs`](../../src/adapters/agy.mjs) and [`src/core/process.mjs`](../../src/core/process.mjs) without yet addressing:
  - [`src/adapters/shared.mjs`](../../src/adapters/shared.mjs) (introduced in PR #40 / Issue #1; currently imported by [`claude.mjs`](../../src/adapters/claude.mjs), [`codex.mjs`](../../src/adapters/codex.mjs), and [`gemini.mjs`](../../src/adapters/gemini.mjs), not yet by [`agy.mjs`](../../src/adapters/agy.mjs)).
  - [`src/core/sandbox.mjs`](../../src/core/sandbox.mjs) (introduced in PR #39 / Issue #7; runs `workspace_write` Artificer turns in ephemeral `docker run --rm --init` containers using `-i` only for one-shot `stdinText` via `spawnProcess`), so containerized ACP would additionally need bidirectional streaming stdio forwarding, permission/path parity with read-only `.git` masking, and container teardown guarantees on cancel/timeout.

---

## 1. Executive Summary & Recommendation

**Recommendation: Defer adopting `agy acp` in production `src/adapters/agy.mjs`.**

1. **Keep `agy --print --output-format json` as the sole production `agy` transport.** It satisfies all four of The Guild's non-negotiable control-plane invariants (OS process isolation, deterministic wall-clock timeouts with `--print-timeout` partial-usage flush + `killProcessTree`, native `--json-schema` structured output, and half-duplex control-plane log redaction) with minimal complexity.
2. **Evaluate `agy --print --output-format stream-json` before ACP if only live sub-turn progress streaming is needed.** If The Guild later prioritizes streaming live thoughts, tool calls, or text deltas into `src/cli/animator.mjs` or `guild ui`, `stream-json` delivers line-oriented NDJSON streaming over the existing half-duplex `spawnProcess` lifecycle with a fraction of ACP's protocol and security complexity—while preserving native `--json-schema`, `--print-timeout`, and `AGY_ERROR` parity.
3. **Reserve `agy acp` for a future milestone that genuinely requires bidirectional mid-turn control**, such as interactive mid-turn steering, client-hosted MCP/tool callbacks, or fine-grained per-tool permission interception beyond `--sandbox` + post-run Git diff auditing.
4. **Never adopt long-lived shared `agy acp` daemons across quests or Goldfish lenses.** Any future ACP adoption MUST remain strictly ephemeral (**1 fresh OS process = 1 ACP session = 1 turn**) to preserve Goldfish OS process isolation and independent `killProcessTree` teardown.

---

## 2. Protocol Mechanics Comparison

### 2.1 Transport Lifecycle Walkthrough

| Phase | Current: `agy --print --output-format json` | Alternative: `agy --print --output-format stream-json` | Candidate: `agy acp` (JSON-RPC 2.0 over stdio) |
| :--- | :--- | :--- | :--- |
| **Process Spawn** | Half-duplex one-shot via `createAdapterExec` → `spawnProcess` (`shell: false`, `stdin: "ignore"`). | Half-duplex one-shot (`stdin: "ignore"`), reading newline-delimited JSON events as `stdout` streams. | Full-duplex stdio (`stdin: "pipe"`, `stdout: "pipe"`, `stderr: "pipe"`), requiring a bidirectional session manager in `src/core/process.mjs`. |
| **Handshake** | None. | None. | `initialize` (`protocolVersion: 1`, `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }`) → `session/new` (`{ cwd, mcpServers: [] }`) → optional `session/set_mode` / `session/set_config_option`. |
| **Prompt Delivery** | `--add-dir <promptDir> --print=Follow every instruction in the file: <promptFile>` (avoids command-line length limits and keeps full prompt out of `stdin`). | Identical `--add-dir` + `--print=` file reference. | Inline prompt text sent over `stdin` in `session/prompt` (`prompt: [{ type: "text", text }]`); requires redacting outgoing `.acp-in.jsonl` logs because prompt content traverses the RPC stream. |
| **Streaming Events** | None (single JSON envelope emitted on exit). | NDJSON event lines (text deltas, tool/progress events, final result envelope + usage). | `session/update` notifications (`agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`, `usage_update`) interleaved with server-initiated `session/request_permission` RPCs. |
| **Structured Output** | Native `--json-schema <path>` returning `envelope.structured_output` (immune to prose preamble), with `stripJsonFence` fallback. | Native `--json-schema <path>` (expected on final result event; verify in workstation benchmark). | No standard `--json-schema` parameter on `session/prompt`; requires prompt-injected schema instructions + `stripJsonFence` + `JSON.parse` + Guild validator enforcement (`validateReviewReport` / `validateWavePlan`). |
| **Termination** | Self-terminates after turn; `--print-timeout (T-10s)` flushes partial usage before host `killProcessTree`. | Same self-termination + `--print-timeout` + `killProcessTree`. | Server remains resident waiting for further turns; control plane must close `stdin`, wait up to a bounded shutdown grace (`<= 2s`), and hard-kill via `killProcessTree` to prevent orphan processes. |

---

## 3. Invariant Compatibility Audit

### 3.1 Summary Matrix

| Guild Invariant | `agy --print --output-format json` | `agy --print --output-format stream-json` | `agy acp` (Ephemeral 1-Process-Per-Turn) |
| :--- | :--- | :--- | :--- |
| **1. OS Process Isolation (Goldfish `1..4`)** | **Native.** 1 fresh OS process per lens; independent PID, env, and `AbortSignal`. | **Native.** Identical 1-shot process isolation. | **Compatible only in ephemeral mode.** Shared/pooled ACP daemons violate PID isolation, independent `killProcessTree`, and fresh-runtime guarantees. Ephemeral mode forfeits warm-server latency savings and adds `initialize` + `session/new` round-trips per lens. |
| **2. Wall-Clock Timeouts, `AbortSignal` & Tree-Kill** | **Strong.** `--print-timeout` (`T - 10s`) flushes partial usage before hard `timeoutMs` / `AbortSignal` triggers `killProcessTree`. | **Strong.** Same timeout guarantees plus partial streamed output before kill. | **Mixed.** Gains cooperative `session/cancel` when `sessionId` exists, but pre-`sessionId` hangs must skip `session/cancel` and kill immediately; post-turn `stdin` EOF + grace timer + `killProcessTree` is mandatory to avoid orphan `agy` trees on Windows and POSIX. |
| **3. Vendor-Agnostic `AgentAdapter` Normalization** | **Verified.** `AGY_ERROR` JSON on `stderr`, `envelope.usage`, native `--json-schema`, `--mode plan`/`accept-edits --sandbox`. | **High parity (verify live).** Same CLI flags, `AGY_ERROR`, and `--json-schema`. | **Gaps requiring shims & live verification.** Requires JSON-RPC error code/data mapping alongside `stderr` `AGY_ERROR`, empirical verification of token breakdown (`input`/`output`/`thinking`/`cache_read`), prompt-injected JSON schema fallback, and a fail-closed `session/request_permission` handler. |
| **4. Control-Plane Stream Redaction** | **Verified.** `createRedactingLineTransform` on `stdout`/`stderr` logs; 4 MB memory cap; adapters never spawn subprocesses directly. | **Verified with minor extension.** Line-oriented NDJSON fits `createRedactingLineTransform`; streamed callbacks still require cross-chunk PEM buffering. | **Substantially higher complexity.** Requires separating byte-level NDJSON framing from the 64 KB `LINE_BUFFER_CAP_BYTES` forced flush, redacting outgoing `.acp-in.jsonl`, and applying stateful 32 KB cross-frame PEM buffering across `.acp-out.jsonl`, `onUpdate`, `resultText`, `metrics`, and `error`. |

### 3.2 Detailed Findings by Invariant

#### Invariant 1 — OS Process Isolation for Goldfish Lenses
- In `src/roles/sage.mjs`, `runGoldfishLenses` executes each Goldfish lens sequentially (`goldfishConcurrency === 1`) or in bounded parallel (`2..4`) via independent `invokeAdapter` calls sharing a cancellable `lensAbortController`, followed by `assertUnchangedRepo`.
- A persistent/shared `agy acp` server hosting multiple `session/new` sessions inside one OS process is **disqualified**:
  - A single runaway child or hard `killProcessTree` on one lens would terminate sibling lenses or leave corrupted shared in-memory state.
  - Ephemeral 1-process-per-invocation ACP preserves OS isolation (`tools/acp-client.mjs` enforces this strictly) at the cost of repeating `initialize` + `session/new` handshakes on every invocation.

#### Invariant 2 — Wall-Clock Timeouts, `AbortSignal`, and Process-Tree Termination
- `src/core/process.mjs`'s `spawnProcess` is strictly **half-duplex one-shot**: it writes `stdinText` once (`child.stdin.end(...)`) and resolves only on `close`. It cannot drive a multi-step JSON-RPC handshake or reply to `session/request_permission`.
- For ACP, timeout scheduling must handle three subtle edge cases verified in `tools/acp-client.mjs`:
  1. **Short timeout math:** When `timeoutMs <= cancelGraceMs`, `timeoutMs - cancelGraceMs` would be `<= 0` and fire immediately at `t = 0`. Soft cancel must instead schedule at `timeoutMs > cancelGraceMs ? timeoutMs - cancelGraceMs : Math.max(1, Math.floor(timeoutMs / 2))`, with hard `killProcessTree` at `timeoutMs`.
  2. **Pre-`sessionId` timeout/abort:** If a timeout or `AbortSignal` fires during startup, `initialize`, or `session/new` before `sessionId` is assigned, the client must skip `session/cancel` and immediately close `stdin` + call `killProcessTree`.
  3. **Status precedence & partial usage:** If an agent responds cleanly to `session/cancel` with `stopReason: "cancelled"`, the control plane must still classify the run as `"aborted"` (on `AbortSignal`) or `"timeout"` (on wall-clock expiry)—never `"ok"`—while preserving any `usage_update` emitted prior to cancellation.
  4. **Orphan & `EPIPE` hygiene:** Because an ACP server stays alive after `session/prompt`, the client must close `stdin` and enforce a hard `shutdownGraceMs` (`<= 2000ms`) fallback to `killProcessTree`, while attaching `child.stdin.on("error", () => {})` so early child exits never raise uncaught `EPIPE`.

#### Invariant 3 — `AgentAdapter` Normalization & Permission Parity
- **Structured output (`outputSchemaPath`):** `src/roles/paladin.mjs` (`schemas/review-report.schema.json`) and `src/roles/artificer.mjs` (`schemas/wave-plan.schema.json`) rely on `--json-schema` returning `envelope.structured_output`. Standard ACP `session/prompt` has no `--json-schema` field; the spike falls back to appending schema instructions to the prompt and parsing fenced/raw JSON via `stripJsonFence` + `JSON.parse`, then scoring conformance honestly with `validateReviewReport` / `validateWavePlan`.
- **Permission & sandbox policy:** In ACP, the server may issue `session/request_permission` callbacks. `tools/acp-client.mjs` disables host FS/terminal client capabilities (`fs: { readTextFile: false, writeTextFile: false }, terminal: false`) and enforces a deterministic, fail-closed `createPermissionPolicy(permissionMode, { cwd })`:
  - Canonicalizes paths using symlink-aware ancestor `fs.realpathSync` + Windows case-insensitive normalization (matching `src/config/manifest.mjs`).
  - `read_only`: allows (`allow_once`) only `"read"`, `"search"`, `"fetch"` whose declared paths remain within `cwd`; rejects (`reject_once` → `reject_always` → `cancelled`) all mutating, shell, unknown, or missing tool kinds.
  - `workspace_write`: allows `"read"` / `"search"` within `cwd` and `"edit"` / `"write"` / `"move"` / `"delete"` **only** when at least one inspectable path is declared, every path resolves inside `cwd`, and no path targets `.git` or `.git/**`. Shell/execute, unknown kinds, missing paths, symlink escapes, and missing `optionId`s fail closed.
- **Failure classification & Gold usage:** `classifyAcpError` maps JSON-RPC `error` payloads (`code`, `message`, `data.reason`, `data.status`, `data.retryable`) and `stopReason` before delegating to `classifyAgyFailure` for `stderr` `AGY_ERROR` payloads. Live workstation benchmarks must confirm whether `agy acp` reports full token breakdowns (`input_tokens`, `output_tokens`, `thinking_tokens`, `cache_read_tokens`) needed by `src/core/usage.mjs`.

#### Invariant 4 — Control-Plane Stream Redaction Hazards
Two redaction hazards specific to ACP were identified and addressed in `tools/acp-client.mjs`:
1. **64 KB line-buffer split vs. NDJSON framing:** `createRedactingLineTransform` in `src/core/redactor.mjs` forces a line flush at `LINE_BUFFER_CAP_BYTES = 65536`. Placing it inline ahead of an ACP JSON-RPC parser corrupts valid NDJSON frames larger than 64 KB. Framing must therefore operate on raw UTF-8 `Buffer` slices split strictly on `0x0a` (`\n`) up to `MAX_ACP_LINE_BYTES = 4 * 1024 * 1024` (preventing both mid-JSON splits and mid-UTF-8 character corruption across chunk boundaries).
2. **Cross-frame split PEM private keys:** `redact()`'s `PEM_BLOCK_RE` matches only when both `-----BEGIN ... PRIVATE KEY-----` and `-----END ... PRIVATE KEY-----` appear in the same string. If an agent streams a private key across two or more consecutive `session/update` notifications (or terminates mid-PEM at EOF), stateless per-frame `redact(line)` would leak raw key lines to `.acp-out.jsonl`, `onUpdate`, and `resultText`. `tools/acp-client.mjs` therefore applies stateful cross-frame PEM buffering (capped at `PEM_BUFFER_CAP_BYTES = 32768`, failing closed to `[REDACTED]` on cap or EOF) across both `.acp-out.jsonl` and streamed text channels, while redacting outgoing `.acp-in.jsonl` and awaiting deterministic stream flush (`closeWriteStream`) before returning.

---

## 4. Reusable Spike & Benchmark Harness

This evaluation ships a zero-dependency spike client and benchmark runner built directly on The Guild's control-plane primitives:

- **`tools/acp-client.mjs`**: Ephemeral ACP JSON-RPC 2.0 stdio client exporting `createPermissionPolicy`, `classifyAcpError`, `extractAcpUsage`, `runAcpInvocation`, `DEFAULT_ACP_PROTOCOL_VERSION`, `MAX_ACP_LINE_BYTES`, and `PEM_BUFFER_CAP_BYTES`.
- **`tools/bench-acp.mjs`**: Repeatable CLI benchmark comparing `print-json`, `print-stream-json`, and `acp` under identical `buildAgentEnv` / `ensureRuntimeDirs` isolation, with graceful `status: "unsupported"` skipping if a mode is absent in the installed `agy` binary.
  - Dry-run (validates config and binary without spending tokens):
    ```bash
    node tools/bench-acp.mjs --cwd . --dry-run
    ```
  - Live read-only comparison:
    ```bash
    node tools/bench-acp.mjs --cwd . --runs 3 --permission-mode read_only --out .runtime/acp-bench.json
    ```
  - Structured output comparison (scores both JSON syntax parse rate and Guild `validateReviewReport` conformance):
    ```bash
    node tools/bench-acp.mjs --cwd . --runs 3 --permission-mode read_only --schema schemas/review-report.schema.json --out .runtime/acp-bench-schema.json
    ```
- **`test/acp-spike.test.mjs`**: Deterministic offline unit test suite exercising a local Node.js fake ACP server (zero network or live `agy` calls) across happy-path framing, split multibyte UTF-8 chunks, permission policy containment, structured JSON vs. schema validation, failure classification, timeout/abort/pre-`sessionId` tree-kill, split-PEM & secret redaction across all sinks, concurrent Goldfish-style isolation, and benchmark runner summarization.

---

## 5. Required Control-Plane & Schema Changes (If Adopted Later)

If live workstation benchmarks and future product requirements later justify adding an opt-in `adapters.agy.transport: "acp"` (or `"stream-json"`) mode, the following minimal, backward-compatible deltas will be required:

1. **`src/core/process.mjs`:** Add `spawnStdioProcess(...)` and `createAdapterStdioSession(...)` mirroring `spawnProcess`/`createAdapterExec` invariants (`shell: false`, Windows `.cmd`/`.bat` rejection, `detached` POSIX process groups, `activePids`, `AbortSignal`, `timeoutMs` + `killProcessTree`, `child.stdin.on("error", () => {})`, redacted `.acp-in.jsonl`/`.acp-out.jsonl`/`.stderr.log` with cross-frame 32 KB PEM buffering, and awaited `closeWriteStream` flushing) so adapters still never spawn unredacted subprocesses directly.
2. **`src/core/validators.mjs`:** Extend `validateLocalConfig` specifically when `adapterName === "agy"` to validate optional `adapters.agy.transport` (`"print" | "stream-json" | "acp"`, default `"print"`), without stripping or rejecting adapter-specific keys on other adapters (such as `adapters.mock.probeResult`).
3. **`src/core/types.mjs` & `src/fsm/engine.mjs`:** Pass `cwd: request.cwd ?? questDir`, `spawnStdioSession`, and an optional redacted `onStreamEvent` progress callback into `adapter.run(...)` inside `createRateLimitedRunner` (backward-compatible for existing adapters).
4. **`src/adapters/acp-client.mjs` & `src/adapters/agy.mjs`:** Move the protocol client from `tools/acp-client.mjs` into `src/adapters/acp-client.mjs` consuming `request.spawnStdioSession`, branch `agy.run(request)` on `localConfig?.adapters?.agy?.transport`, read `promptFile` UTF-8 text into `session/prompt`, and surface the configured transport in `agy.probe(exec)` details.
5. **Docs & Examples:** Document the opt-in transport key in `guild.local.example.json` and `README.md`.

---

## 6. Live Workstation Benchmark Results (Deferred)

_Deferred — live `agy` benchmark execution was not completed during the Issue #42 docs-drift audit on 2026-12-23 because the interactive command permission prompt for running `agy --help`, `agy acp --help`, and `node tools/bench-acp.mjs --cwd . --dry-run` timed out after 60s without user response. Run `node tools/bench-acp.mjs` interactively on an authorized workstation to populate measured numbers. Do not run live `agy` network calls inside `npm test` or Gauntlet checks._

- **Workstation `agy --version`:** `1.6.3` (exit `0`)
- **Benchmark harness CLI (`node tools/bench-acp.mjs --help`):** Confirmed available (exit `0`; supports `--modes <print-json,print-stream-json,acp>`, `--runs <1..50>`, `--timeout-sec <S>`, `--model`, `--effort`, `--permission-mode`, `--schema`, `--binary`, `--out`, `--dry-run`)
- **Supported `agy acp` CLI flags (`agy acp --help`):** _Deferred — command permission prompt timed out_
- **Supported `--output-format stream-json` (`agy --help`):** _Deferred — command permission prompt timed out_
- **Orphan process check (post-completion & post-`--timeout-sec 10`):** _Deferred — live benchmark run not executed_

| Transport | Runs / Status | Duration med / p95 (ms) | Handshake med (ms) | TTFE / TTFT med (ms) | Usage Reported | Structured JSON Parsed | Schema Validated | Clean Exit |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `print-json` | _Deferred_ | _Deferred_ | n/a | n/a | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ |
| `print-stream-json` | _Deferred_ | _Deferred_ | n/a | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ |
| `acp` | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ | _Deferred_ |
