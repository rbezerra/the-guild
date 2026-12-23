import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_ACP_PROTOCOL_VERSION,
  MAX_ACP_LINE_BYTES,
  PEM_BUFFER_CAP_BYTES,
  classifyAcpError,
  createPermissionPolicy,
  extractAcpUsage,
  runAcpInvocation,
} from "../tools/acp-client.mjs";
import {
  formatBenchmarkMarkdown,
  isUnsupportedTransportError,
  parseBenchArgs,
  parseStreamJsonLines,
  runBenchmark,
  summarizeBenchmarkRuns,
} from "../tools/bench-acp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REVIEW_SCHEMA_PATH = path.join(REPO_ROOT, "schemas", "review-report.schema.json");
const WAVE_SCHEMA_PATH = path.join(REPO_ROOT, "schemas", "wave-plan.schema.json");

const tempDirs = [];

function makeTempDir(prefix = "guild-acp-spike-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/**
 * Writes a deterministic local Node.js fake ACP JSON-RPC 2.0 stdio server into `dir`
 * so all unit tests run 100% offline with zero network or live `agy` calls.
 */
function writeFakeAcpServer(dir) {
  const scriptPath = path.join(dir, "fake-acp-server.mjs");
  const source = `
import { spawn } from "node:child_process";
import fs from "node:fs";

const scenario = process.argv[2] || "happy";
const cfg = process.argv[3] ? JSON.parse(process.argv[3]) : {};

let nextServerReqId = 1000;
const pendingClientReplies = new Map();
let activePromptId = null;
let cancelReceived = false;
let keepAliveInterval = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendServerRequest(method, params) {
  const id = nextServerReqId++;
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function handleMessage(msg) {
  if (Object.hasOwn(msg, "id") && !msg.method) {
    const resolver = pendingClientReplies.get(msg.id);
    if (resolver) {
      pendingClientReplies.delete(msg.id);
      resolver(msg.result ?? msg.error);
    }
    return;
  }

  if (msg.method === "initialize") {
    if (scenario === "hang_initialize") {
      keepAliveInterval = setInterval(() => {}, 1000);
      return;
    }
    if (scenario === "redaction_split_pem") {
      process.stdout.write("PREAMBLE_NOISE custom=" + cfg.customSecret + " gh=" + cfg.ghToken + "\\n");
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-acp", version: "1.0.0" },
        agentCapabilities: {},
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-" + scenario + "-1",
        modes: {
          availableModes: [{ id: "plan" }, { id: "accept-edits" }],
        },
        configOptions: [
          { id: "model", category: "model" },
          { id: "effort", category: "effort" },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === "session/cancel") {
    cancelReceived = true;
    if (scenario === "cancel_graceful" && activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    if (scenario === "slow_echo" && activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    activePromptId = msg.id;
    handlePrompt(msg).catch((err) => {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: String(err?.message || err) },
      });
    });
  }
}

async function handlePrompt(msg) {
  const sessionId = msg.params?.sessionId || "sess-1";

  if (scenario === "happy") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Inspecting workspace structure..." },
        },
      },
    });

    // Split a multibyte UTF-8 sequence (emoji) across two Buffer writes.
    const utf8Frame = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Olá 🛡️ 世界" },
          },
        },
      }) + "\\n",
      "utf8"
    );
    const shieldBytes = Buffer.from("🛡", "utf8");
    const splitAt = utf8Frame.indexOf(shieldBytes) + 2;
    process.stdout.write(utf8Frame.subarray(0, splitAt));
    await new Promise((r) => setTimeout(r, 15));
    process.stdout.write(utf8Frame.subarray(splitAt));

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          title: "List files",
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          usage: {
            input_tokens: 150,
            output_tokens: 45,
            thinking_tokens: 20,
            cache_read_tokens: 30,
            total_tokens: 245,
          },
        },
      },
    });

    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  if (scenario === "permissions") {
    const stdOptions = [
      { optionId: "allow-1", kind: "allow_once" },
      { optionId: "reject-1", kind: "reject_once" },
    ];
    const probes = [
      {
        label: "in_workspace_edit",
        params: {
          sessionId,
          toolCall: { kind: "edit", locations: [{ path: "src/app.mjs" }] },
          options: stdOptions,
        },
      },
      {
        label: "outside_edit",
        params: {
          sessionId,
          toolCall: { kind: "edit", locations: [{ path: "../outside.txt" }] },
          options: stdOptions,
        },
      },
      {
        label: "git_config_edit",
        params: {
          sessionId,
          toolCall: { kind: "edit", locations: [{ path: ".git/config" }] },
          options: stdOptions,
        },
      },
      {
        label: "shell_exec",
        params: {
          sessionId,
          toolCall: { kind: "execute", rawInput: { command: "echo hi" } },
          options: stdOptions,
        },
      },
      {
        label: "mutating_no_paths",
        params: {
          sessionId,
          toolCall: { kind: "write", locations: [] },
          options: stdOptions,
        },
      },
      {
        label: "unknown_empty_options",
        params: {
          sessionId,
          toolCall: { kind: "mystery_tool" },
          options: [],
        },
      },
    ];
    if (cfg.symlinkPath) {
      probes.push({
        label: "symlink_escape",
        params: {
          sessionId,
          toolCall: { kind: "edit", locations: [{ path: cfg.symlinkPath }] },
          options: stdOptions,
        },
      });
    }

    const results = {};
    for (const p of probes) {
      results[p.label] = await sendServerRequest("session/request_permission", p.params);
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(results) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  if (scenario === "structured") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: String(cfg.responseText ?? "") },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  if (scenario === "rpc_error") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: cfg.rpcError || { code: -32000, message: "Internal RPC failure" },
    });
    return;
  }

  if (scenario === "stderr_agy_error") {
    process.stderr.write("AGY_ERROR: " + JSON.stringify(cfg.agyError || { reason: "quota_exhausted" }) + "\\n");
    process.exit(1);
    return;
  }

  if (scenario === "cancel_graceful") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          usage: { input_tokens: 60, output_tokens: 15, total_tokens: 75 },
        },
      },
    });
    keepAliveInterval = setInterval(() => {
      if (cancelReceived) {
        clearInterval(keepAliveInterval);
      }
    }, 50);
    return;
  }

  if (scenario === "hang_with_child") {
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (cfg.pidFile && sleeper.pid) {
      fs.writeFileSync(cfg.pidFile, String(sleeper.pid), "utf8");
    }
    keepAliveInterval = setInterval(() => {}, 1000);
    return;
  }

  if (scenario === "oversized_frame") {
    const oversized = "x".repeat(4 * 1024 * 1024 + 256) + "\\n";
    process.stdout.write(oversized);
    return;
  }

  if (scenario === "redaction_split_pem") {
    process.stderr.write("stderr leak custom=" + cfg.customSecret + " gh=" + cfg.ghToken + "\\n");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thought saw " + cfg.customSecret },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-secret",
          title: "Reading " + cfg.customSecret,
          rawOutput: "token=" + cfg.ghToken,
        },
      },
    });
    await sendServerRequest("session/request_permission", {
      sessionId,
      toolCall: {
        kind: "edit",
        locations: [{ path: "../" + cfg.customSecret + ".txt" }],
      },
      options: [{ optionId: "reject-1", kind: "reject_once" }],
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text:
              "Prefix " +
              cfg.customSecret +
              " " +
              cfg.ghToken +
              "\\n-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEASplitPemBodyPartOne111\\n",
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "MIIEowIBAAKCAQEASplitPemBodyPartTwo222\\n-----END RSA PRIVATE KEY-----\\nSafeSuffix",
          },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  if (scenario === "redaction_unterminated_pem") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "BeforeLeak\\n-----BEGIN PRIVATE KEY-----\\nUnterminatedSecretBodyAlpha999\\n",
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "UnterminatedSecretBodyBeta888\\n",
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32000,
        message: "Failure carrying secret " + cfg.customSecret,
      },
    });
    return;
  }

  if (scenario === "slow_echo") {
    const delayMs = Number(cfg.delayMs || 150);
    await new Promise((r) => setTimeout(r, delayMs));
    if (cancelReceived || activePromptId === null) {
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "echo:" + String(cfg.tag || "") + ":pid=" + process.pid },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line.length > 0) {
      try {
        handleMessage(JSON.parse(line));
      } catch {
        // ignore
      }
    }
    nl = buf.indexOf("\\n");
  }
});

process.stdin.on("end", () => {
  if (scenario === "hang_with_child" || scenario === "hang_initialize") {
    return;
  }
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
  }
  process.exit(0);
});
`;
  fs.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitForPidDead(pid, maxWaitMs = 2500) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  return !isPidAlive(pid);
}

describe("ACP Spike Client (tools/acp-client.mjs)", () => {
  it("exports expected protocol and buffer constants", () => {
    assert.equal(DEFAULT_ACP_PROTOCOL_VERSION, 1);
    assert.equal(MAX_ACP_LINE_BYTES, 4 * 1024 * 1024);
    assert.equal(PEM_BUFFER_CAP_BYTES, 32768);
  });

  it("completes happy-path ACP lifecycle with split multibyte UTF-8 chunks, usage, and timing metrics", async () => {
    const tmp = makeTempDir();
    const serverPath = writeFakeAcpServer(tmp);
    const logDir = path.join(tmp, "logs");
    const updates = [];

    const res = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "happy"],
      cwd: tmp,
      promptText: "Summarize workspace",
      permissionMode: "read_only",
      model: "gemini-2.5-pro",
      effort: "high",
      logDir,
      logPrefix: "happy",
      onUpdate: (ev) => updates.push(ev),
    });

    assert.equal(res.status, "ok");
    assert.equal(res.exitCode, 0);
    assert.equal(res.resultText, "Olá 🛡️ 世界");
    assert.deepEqual(res.usage, {
      inputTokens: 150,
      outputTokens: 45,
      thinkingTokens: 20,
      cacheReadTokens: 30,
      totalTokens: 245,
      estimated: false,
    });
    assert.equal(res.metrics.cleanExit, true);
    assert.equal(res.metrics.stopReason, "end_turn");
    assert.equal(res.metrics.appliedMode, "plan");
    assert.deepEqual(res.metrics.appliedConfigOptions, {
      model: "gemini-2.5-pro",
      effort: "high",
    });
    assert.ok(typeof res.metrics.handshakeMs === "number" && res.metrics.handshakeMs >= 0);
    assert.ok(
      typeof res.metrics.timeToFirstEventMs === "number" && res.metrics.timeToFirstEventMs >= 0
    );
    assert.ok(
      typeof res.metrics.timeToFirstTokenMs === "number" && res.metrics.timeToFirstTokenMs >= 0
    );
    assert.equal(res.metrics.eventCount, 4);
    assert.equal(updates.length, 4);

    // Verify log files were flushed deterministically before resolution
    const inLog = fs.readFileSync(path.join(logDir, "happy.acp-in.jsonl"), "utf8");
    const outLog = fs.readFileSync(path.join(logDir, "happy.acp-out.jsonl"), "utf8");
    assert.ok(inLog.includes('"method":"initialize"'));
    assert.ok(inLog.includes('"method":"session/new"'));
    assert.ok(inLog.includes('"method":"session/set_mode"'));
    assert.ok(inLog.includes('"method":"session/set_config_option"'));
    assert.ok(inLog.includes('"method":"session/prompt"'));
    assert.ok(outLog.includes("Olá 🛡️ 世界"));
  });

  it("enforces fail-closed permission policies for read_only and workspace_write with cwd containment", async () => {
    const tmp = makeTempDir();
    const workspaceDir = path.join(tmp, "ws");
    const outsideDir = path.join(tmp, "outside");
    fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, ".git"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Create a symlink / junction inside workspace pointing outside to verify symlink escape defense
    const escapeLink = path.join(workspaceDir, "escape-link");
    let symlinkRel = null;
    try {
      fs.symlinkSync(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");
      symlinkRel = "escape-link/pwn.txt";
    } catch {
      symlinkRel = null;
    }

    // Direct policy validation checks
    assert.throws(() => createPermissionPolicy("workspace_write", {}), TypeError);
    assert.throws(() => createPermissionPolicy(/** @type {any} */ ("invalid"), { cwd: workspaceDir }));

    const roPolicy = createPermissionPolicy("read_only", { cwd: workspaceDir });
    const roReadInside = roPolicy({
      toolCall: { kind: "read", locations: [{ path: "src/app.mjs" }] },
      options: [{ optionId: "allow-1", kind: "allow_once" }],
    });
    assert.equal(roReadInside.decision.allowed, true);
    assert.deepEqual(roReadInside.outcome, { outcome: "selected", optionId: "allow-1" });

    const roReadOutside = roPolicy({
      toolCall: { kind: "read", locations: [{ path: "../outside/secret.txt" }] },
      options: [
        { optionId: "allow-1", kind: "allow_once" },
        { optionId: "reject-1", kind: "reject_once" },
      ],
    });
    assert.equal(roReadOutside.decision.allowed, false);
    assert.deepEqual(roReadOutside.outcome, { outcome: "selected", optionId: "reject-1" });

    // End-to-end against fake ACP server in read_only mode
    const serverPath = writeFakeAcpServer(tmp);
    const serverCfg = JSON.stringify(symlinkRel ? { symlinkPath: symlinkRel } : {});

    const roRun = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "permissions", serverCfg],
      cwd: workspaceDir,
      promptText: "Test read_only permissions",
      permissionMode: "read_only",
    });
    assert.equal(roRun.status, "ok");
    const roOutcomes = JSON.parse(roRun.resultText);
    assert.deepEqual(roOutcomes.in_workspace_edit.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(roOutcomes.outside_edit.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(roOutcomes.git_config_edit.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(roOutcomes.shell_exec.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(roOutcomes.mutating_no_paths.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(roOutcomes.unknown_empty_options.outcome, { outcome: "cancelled" });
    assert.ok(roRun.metrics.permissionRequests.every((r) => r.allowed === false));

    // End-to-end against fake ACP server in workspace_write mode
    const wwRun = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "permissions", serverCfg],
      cwd: workspaceDir,
      promptText: "Test workspace_write permissions",
      permissionMode: "workspace_write",
    });
    assert.equal(wwRun.status, "ok");
    const wwOutcomes = JSON.parse(wwRun.resultText);
    assert.deepEqual(wwOutcomes.in_workspace_edit.outcome, { outcome: "selected", optionId: "allow-1" });
    assert.deepEqual(wwOutcomes.outside_edit.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(wwOutcomes.git_config_edit.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(wwOutcomes.shell_exec.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(wwOutcomes.mutating_no_paths.outcome, { outcome: "selected", optionId: "reject-1" });
    assert.deepEqual(wwOutcomes.unknown_empty_options.outcome, { outcome: "cancelled" });
    if (symlinkRel) {
      assert.deepEqual(wwOutcomes.symlink_escape.outcome, { outcome: "selected", optionId: "reject-1" });
    }
    const allowedEntries = wwRun.metrics.permissionRequests.filter((r) => r.allowed);
    assert.equal(allowedEntries.length, 1);
    assert.equal(allowedEntries[0].toolKind, "edit");
  });

  it("parses fenced and raw structured JSON outputs and flags malformed JSON as crash", async () => {
    const tmp = makeTempDir();
    const serverPath = writeFakeAcpServer(tmp);

    const fencedPayload = '```json\n{"verdict":"APPROVE","summary":"Looks solid","findings":[]}\n```';
    const fencedRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "structured", JSON.stringify({ responseText: fencedPayload })],
      cwd: tmp,
      promptText: "Review changes",
      outputSchemaPath: REVIEW_SCHEMA_PATH,
    });
    assert.equal(fencedRes.status, "ok");
    assert.deepEqual(fencedRes.structuredOutput, {
      verdict: "APPROVE",
      summary: "Looks solid",
      findings: [],
    });

    const rawPayload = '{"verdict":"REQUEST_CHANGES","summary":"Needs fix","findings":[]}';
    const rawRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "structured", JSON.stringify({ responseText: rawPayload })],
      cwd: tmp,
      promptText: "Review changes",
      outputSchemaPath: REVIEW_SCHEMA_PATH,
    });
    assert.equal(rawRes.status, "ok");
    assert.equal(rawRes.structuredOutput.verdict, "REQUEST_CHANGES");

    const badRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "structured", JSON.stringify({ responseText: "Not valid JSON {oops" })],
      cwd: tmp,
      promptText: "Review changes",
      outputSchemaPath: REVIEW_SCHEMA_PATH,
    });
    assert.equal(badRes.status, "crash");
    assert.equal(badRes.structuredOutput, undefined);
    assert.match(badRes.error || "", /Failed to parse structured JSON output/);
  });

  it("classifies ACP JSON-RPC errors and stderr AGY_ERROR payloads while preserving partial usage", async () => {
    assert.equal(classifyAcpError({ aborted: true }), "aborted");
    assert.equal(classifyAcpError({ timedOut: true }), "timeout");
    assert.equal(
      classifyAcpError({
        rpcError: { code: 429, message: "Too many requests", data: { status: "RESOURCE_EXHAUSTED", retryable: true } },
      }),
      "rate_limited"
    );
    assert.equal(
      classifyAcpError({
        rpcError: { code: -32000, message: "Limit reached", data: { status: "RESOURCE_EXHAUSTED", retryable: false } },
      }),
      "quota_exhausted"
    );
    assert.equal(
      classifyAcpError({
        rpcError: { code: 401, message: "UNAUTHENTICATED: login required" },
      }),
      "auth_error"
    );
    assert.equal(
      classifyAcpError({
        rpcError: { code: -32000, message: "DEADLINE_EXCEEDED" },
      }),
      "timeout"
    );
    assert.equal(
      classifyAcpError({
        stderrText: 'AGY_ERROR: {"reason":"quota_exhausted","status":"RESOURCE_EXHAUSTED"}\n',
        exitCode: 1,
      }),
      "quota_exhausted"
    );
    assert.equal(classifyAcpError({ exitCode: 1, stderrText: "segfault" }), "crash");

    assert.deepEqual(
      extractAcpUsage(
        [{ sessionUpdate: "usage_update", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }],
        null
      ),
      {
        inputTokens: 10,
        outputTokens: 5,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 15,
        estimated: false,
      }
    );

    const tmp = makeTempDir();
    const serverPath = writeFakeAcpServer(tmp);

    // JSON-RPC rate_limited preserves partial usage
    const rateLimitedRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [
        serverPath,
        "rpc_error",
        JSON.stringify({
          rpcError: {
            code: 429,
            message: "Rate limit hit",
            data: { status: "RESOURCE_EXHAUSTED", retryable: true },
          },
        }),
      ],
      cwd: tmp,
      promptText: "Trigger rate limit",
    });
    assert.equal(rateLimitedRes.status, "rate_limited");
    assert.equal(rateLimitedRes.usage?.totalTokens, 100);

    // Early process exit with AGY_ERROR on stderr classifies cleanly with zero EPIPE crash
    const agyErrRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [
        serverPath,
        "stderr_agy_error",
        JSON.stringify({ agyError: { reason: "auth_error", status: "UNAUTHENTICATED" } }),
      ],
      cwd: tmp,
      promptText: "Trigger auth error",
    });
    assert.equal(agyErrRes.status, "auth_error");
  });

  it("handles short timeout math, session/cancel status precedence, pre-sessionId kill, AbortSignal, oversized frames, and process-tree cleanup", async () => {
    const tmp = makeTempDir();
    const serverPath = writeFakeAcpServer(tmp);
    const activePids = new Set();

    // (a) + (b) Short timeout where timeoutMs <= cancelGraceMs: must not fire at t=0,
    // and graceful stopReason: "cancelled" must still yield status: "timeout" with partial usage.
    // Use an 8s/12s window (softDelayMs = 4s) so Windows parallel test-suite CPU contention
    // cannot expire softDelayMs before the fake server finishes startup and enters session/prompt.
    const shortTimeoutRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "cancel_graceful"],
      cwd: tmp,
      promptText: "Cancel gracefully on timeout",
      timeoutMs: 8_000,
      cancelGraceMs: 12_000,
      activePids,
    });
    assert.equal(shortTimeoutRes.status, "timeout");
    assert.equal(shortTimeoutRes.metrics.stopReason, "cancelled");
    assert.ok(
      shortTimeoutRes.durationMs >= 2_500,
      `Expected soft delay >= 2500ms, got ${shortTimeoutRes.durationMs}`
    );
    assert.equal(shortTimeoutRes.usage?.totalTokens, 75);
    assert.equal(activePids.size, 0);

    // (b2) AbortSignal with graceful stopReason: "cancelled" yields status: "aborted" + partial usage
    const ac = new AbortController();
    const abortRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "cancel_graceful"],
      cwd: tmp,
      promptText: "Cancel gracefully on abort",
      timeoutMs: 20_000,
      cancelGraceMs: 4_000,
      signal: ac.signal,
      activePids,
      onUpdate: (ev) => {
        if (ev.sessionUpdate === "usage_update" && !ac.signal.aborted) {
          ac.abort();
        }
      },
    });
    assert.equal(abortRes.status, "aborted");
    assert.equal(abortRes.metrics.stopReason, "cancelled");
    assert.equal(abortRes.usage?.totalTokens, 75);
    assert.equal(activePids.size, 0);

    // (c) Timeout during initialize before sessionId exists: skips session/cancel and kills cleanly
    const preSessLogDir = path.join(tmp, "pre-sess-logs");
    const preSessRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "hang_initialize"],
      cwd: tmp,
      promptText: "Hang during initialize",
      timeoutMs: 250,
      cancelGraceMs: 100,
      logDir: preSessLogDir,
      logPrefix: "presess",
      activePids,
    });
    assert.equal(preSessRes.status, "timeout");
    assert.equal(preSessRes.metrics.sessionId, null);
    assert.equal(activePids.size, 0);
    const preSessInLog = fs.readFileSync(path.join(preSessLogDir, "presess.acp-in.jsonl"), "utf8");
    assert.equal(preSessInLog.includes("session/cancel"), false);

    // (d) Unresponsive server with grandchild sleeper killed via killProcessTree
    const pidFile = path.join(tmp, "grandchild.pid");
    const hangRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "hang_with_child", JSON.stringify({ pidFile })],
      cwd: tmp,
      promptText: "Spawn sleeper and hang",
      timeoutMs: 1_500,
      cancelGraceMs: 400,
      shutdownGraceMs: 150,
      activePids,
    });
    assert.equal(hangRes.status, "timeout");
    assert.equal(activePids.size, 0);
    if (fs.existsSync(pidFile)) {
      const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
        const dead = await waitForPidDead(grandchildPid, 5000);
        assert.equal(dead, true, `Expected grandchild PID ${grandchildPid} to be terminated`);
      }
    }

    // (e) Oversized stdout frame (> 4 MB) fails closed with crash
    const oversizedRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [serverPath, "oversized_frame"],
      cwd: tmp,
      promptText: "Emit oversized frame",
      timeoutMs: 20_000,
      activePids,
    });
    assert.equal(oversizedRes.status, "crash");
    assert.match(oversizedRes.error || "", /MAX_ACP_LINE_BYTES/);
    assert.equal(activePids.size, 0);
  });

  it("redacts secrets and cross-frame split/unterminated PEM private keys across all logs, callbacks, metrics, and errors", async () => {
    const tmp = makeTempDir();
    const serverPath = writeFakeAcpServer(tmp);
    const logDir = path.join(tmp, "redact-logs");

    const ghToken = "ghp_AcpRedactionTestToken1234567890";
    const customSecret = "super-secret-acp-key-987654";
    const secretValues = [ghToken, customSecret];
    const emittedUpdates = [];

    const splitRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [
        serverPath,
        "redaction_split_pem",
        JSON.stringify({ ghToken, customSecret }),
      ],
      cwd: tmp,
      secretValues,
      promptText: `Prompt containing ${customSecret} and ${ghToken}`,
      permissionMode: "read_only",
      logDir,
      logPrefix: "split-pem",
      onUpdate: (ev) => emittedUpdates.push(ev),
    });

    assert.equal(splitRes.status, "ok");

    // Read logs immediately after resolution (verifies deterministic flush without sleep)
    const inLog = fs.readFileSync(path.join(logDir, "split-pem.acp-in.jsonl"), "utf8");
    const outLog = fs.readFileSync(path.join(logDir, "split-pem.acp-out.jsonl"), "utf8");
    const errLog = fs.readFileSync(path.join(logDir, "split-pem.stderr.log"), "utf8");
    const updatesJson = JSON.stringify(emittedUpdates);
    const metricsJson = JSON.stringify(splitRes.metrics);

    const allSinks = [
      ["acp-in.jsonl", inLog],
      ["acp-out.jsonl", outLog],
      ["stderr.log", errLog],
      ["resultText", splitRes.resultText],
      ["onUpdate", updatesJson],
      ["metrics", metricsJson],
    ];

    for (const [sinkName, content] of allSinks) {
      assert.equal(content.includes(ghToken), false, `${sinkName} leaked GH_TOKEN`);
      assert.equal(content.includes(customSecret), false, `${sinkName} leaked customSecret`);
      assert.equal(content.includes("BEGIN RSA PRIVATE KEY"), false, `${sinkName} leaked PEM BEGIN`);
      assert.equal(
        content.includes("MIIEowIBAAKCAQEASplitPemBodyPartOne111"),
        false,
        `${sinkName} leaked split PEM part 1`
      );
      assert.equal(
        content.includes("MIIEowIBAAKCAQEASplitPemBodyPartTwo222"),
        false,
        `${sinkName} leaked split PEM part 2`
      );
      assert.ok(content.includes("[REDACTED]"), `${sinkName} expected [REDACTED] marker`);
    }
    assert.ok(splitRes.resultText.includes("SafeSuffix"));

    // Unterminated PEM hitting EOF + secret in error message
    const unterminatedUpdates = [];
    const untermRes = await runAcpInvocation({
      binaryPath: process.execPath,
      args: [
        serverPath,
        "redaction_unterminated_pem",
        JSON.stringify({ customSecret }),
      ],
      cwd: tmp,
      secretValues,
      promptText: "Trigger unterminated PEM",
      logDir,
      logPrefix: "unterm-pem",
      onUpdate: (ev) => unterminatedUpdates.push(ev),
    });

    assert.equal(untermRes.status, "crash");
    const untermOutLog = fs.readFileSync(path.join(logDir, "unterm-pem.acp-out.jsonl"), "utf8");
    const untermAll = [
      ["unterm acp-out.jsonl", untermOutLog],
      ["unterm resultText", untermRes.resultText],
      ["unterm onUpdate", JSON.stringify(unterminatedUpdates)],
      ["unterm error", untermRes.error || ""],
    ];
    for (const [sinkName, content] of untermAll) {
      assert.equal(content.includes(customSecret), false, `${sinkName} leaked customSecret`);
      assert.equal(content.includes("BEGIN PRIVATE KEY"), false, `${sinkName} leaked PEM header`);
      assert.equal(
        content.includes("UnterminatedSecretBodyAlpha999"),
        false,
        `${sinkName} leaked unterminated PEM alpha`
      );
      assert.equal(
        content.includes("UnterminatedSecretBodyBeta888"),
        false,
        `${sinkName} leaked unterminated PEM beta`
      );
    }
    assert.ok(untermOutLog.includes("[REDACTED]"));
    assert.ok((untermRes.error || "").includes("[REDACTED]"));
  });

  it("maintains isolated concurrent ephemeral invocations (Goldfish parallel simulation)", async () => {
    const tmp = makeTempDir();
    const serverPath = writeFakeAcpServer(tmp);

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();

    setTimeout(() => ac2.abort(), 80);

    const [r1, r2, r3] = await Promise.all([
      runAcpInvocation({
        binaryPath: process.execPath,
        args: [serverPath, "slow_echo", JSON.stringify({ tag: "lens-1", delayMs: 220 })],
        cwd: tmp,
        promptText: "Lens 1",
        signal: ac1.signal,
      }),
      runAcpInvocation({
        binaryPath: process.execPath,
        args: [serverPath, "slow_echo", JSON.stringify({ tag: "lens-2", delayMs: 500 })],
        cwd: tmp,
        promptText: "Lens 2",
        signal: ac2.signal,
      }),
      runAcpInvocation({
        binaryPath: process.execPath,
        args: [serverPath, "slow_echo", JSON.stringify({ tag: "lens-3", delayMs: 220 })],
        cwd: tmp,
        promptText: "Lens 3",
        signal: ac3.signal,
      }),
    ]);

    assert.equal(r1.status, "ok");
    assert.equal(r2.status, "aborted");
    assert.equal(r3.status, "ok");

    assert.match(r1.resultText, /^echo:lens-1:pid=\d+$/);
    assert.match(r3.resultText, /^echo:lens-3:pid=\d+$/);
    assert.notEqual(r1.metrics.pid, r3.metrics.pid);
    assert.notEqual(r1.metrics.pid, r2.metrics.pid);
  });
});

describe("ACP Benchmark Runner (tools/bench-acp.mjs)", () => {
  it("parses CLI arguments and rejects invalid flags/values", () => {
    const defaults = parseBenchArgs([]);
    assert.deepEqual(defaults.modes, ["print-json", "print-stream-json", "acp"]);
    assert.equal(defaults.runs, 1);
    assert.equal(defaults.timeoutSec, 120);
    assert.equal(defaults.permissionMode, "read_only");
    assert.equal(defaults.dryRun, false);

    const custom = parseBenchArgs([
      "--modes=print-json,acp,acp",
      "--runs",
      "3",
      "--timeout-sec",
      "45",
      "--model",
      "gemini-2.5-pro",
      "--effort=medium",
      "--permission-mode",
      "workspace_write",
      "--dry-run",
    ]);
    assert.deepEqual(custom.modes, ["print-json", "acp"]);
    assert.equal(custom.runs, 3);
    assert.equal(custom.timeoutSec, 45);
    assert.equal(custom.model, "gemini-2.5-pro");
    assert.equal(custom.effort, "medium");
    assert.equal(custom.permissionMode, "workspace_write");
    assert.equal(custom.dryRun, true);

    assert.throws(() => parseBenchArgs(["--modes", "bogus"]), /Invalid mode/);
    assert.throws(() => parseBenchArgs(["--runs", "0"]), /Invalid --runs/);
    assert.throws(() => parseBenchArgs(["--permission-mode", "sudo"]), /Invalid --permission-mode/);
    assert.throws(() => parseBenchArgs(["--unknown-flag"]), /Unknown CLI argument/);
  });

  it("parses print-stream-json NDJSON lines and detects unsupported transport errors", () => {
    const parsed = parseStreamJsonLines(
      [
        { line: JSON.stringify({ type: "init", sessionId: "s1" }), elapsedMs: 40 },
        { line: JSON.stringify({ type: "delta", delta: '{"verdict":"APPROVE",' }), elapsedMs: 110 },
        { line: JSON.stringify({ type: "delta", delta: '"summary":"All good","findings":[]}' }), elapsedMs: 160 },
        {
          line: JSON.stringify({
            type: "result",
            status: "OK",
            usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 },
          }),
          elapsedMs: 210,
        },
      ],
      { expectStructured: true }
    );

    assert.equal(parsed.ok, true);
    assert.equal(parsed.eventCount, 4);
    assert.equal(parsed.timeToFirstEventMs, 40);
    assert.equal(parsed.timeToFirstTokenMs, 110);
    assert.deepEqual(parsed.structuredOutput, {
      verdict: "APPROVE",
      summary: "All good",
      findings: [],
    });
    assert.equal(parsed.usage?.totalTokens, 250);

    assert.equal(
      isUnsupportedTransportError("Error: invalid value 'stream-json' for --output-format"),
      true
    );
    assert.equal(isUnsupportedTransportError("unknown command 'acp'"), true);
    assert.equal(isUnsupportedTransportError("normal network timeout"), false);
  });

  it("supports --dry-run without spawning agent turns or leaking secrets", async () => {
    const tmp = makeTempDir();
    const fakeSecret = "super-secret-bench-dryrun-999";
    const res = await runBenchmark({
      cwd: tmp,
      guildRoot: tmp,
      modes: ["print-json", "acp"],
      runs: 2,
      binary: process.execPath,
      dryRun: true,
      baseEnv: {
        ...process.env,
        GH_TOKEN: fakeSecret,
        AGY_ACCOUNT: "bench-acct",
      },
    });

    assert.equal(res.dryRun, true);
    assert.equal(res.runs.length, 0);
    assert.equal(res.plan.binaryPath, process.execPath);
    assert.deepEqual(res.plan.modes, ["print-json", "acp"]);
    assert.equal(res.markdown.includes(fakeSecret), false);
    assert.equal(JSON.stringify(res.plan).includes(fakeSecret), false);
    assert.ok(res.plan.isolatedEnvVars.includes("AGY_ACCOUNT"));
    assert.equal(res.plan.isolatedEnvVars.includes("GH_TOKEN"), false);
  });

  it("summarizes runs with graceful unsupported skip and honest structured JSON vs schema validation rates", async () => {
    const tmp = makeTempDir();
    const outJson = path.join(tmp, "bench-report.json");

    // 1. Known Guild schema (`review-report.schema.json`) -> validates with validateReviewReport
    const reviewRes = await runBenchmark({
      cwd: tmp,
      guildRoot: tmp,
      modes: ["print-json", "print-stream-json", "acp"],
      runs: 2,
      schema: REVIEW_SCHEMA_PATH,
      out: outJson,
      runners: {
        "print-json": async ({ runIndex }) => ({
          status: "ok",
          durationMs: 1000 + runIndex * 100,
          handshakeMs: null,
          timeToFirstEventMs: null,
          timeToFirstTokenMs: null,
          eventCount: 1,
          usage: { inputTokens: 100, outputTokens: 40, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 140, estimated: false },
          structuredOutput: { verdict: "APPROVE", summary: "Clean", findings: [] },
          cleanExit: true,
        }),
        "print-stream-json": async () => ({
          status: "unsupported",
          skipped: true,
          reason: "invalid output-format stream-json",
          durationMs: 25,
          cleanExit: false,
        }),
        acp: async ({ runIndex }) => ({
          status: "ok",
          durationMs: 1200 + runIndex * 100,
          handshakeMs: 85,
          timeToFirstEventMs: 140,
          timeToFirstTokenMs: 190,
          eventCount: 5,
          usage: { inputTokens: 120, outputTokens: 50, thinkingTokens: 10, cacheReadTokens: 0, totalTokens: 180, estimated: false },
          // Run 1 valid review report; Run 2 valid JSON syntax but invalid against review-report schema!
          structuredOutput:
            runIndex === 1
              ? { verdict: "APPROVE", summary: "Clean", findings: [] }
              : { verdict: "INVALID_ENUM", summary: "Bad schema", findings: [] },
          cleanExit: true,
        }),
      },
    });

    assert.equal(reviewRes.dryRun, false);
    assert.ok(fs.existsSync(outJson));
    // print-stream-json broke out after run 1 because it was skipped
    assert.equal(reviewRes.runs.filter((r) => r.transport === "print-stream-json").length, 1);

    const byTransport = Object.fromEntries(
      reviewRes.summary.transports.map((t) => [t.transport, t])
    );
    assert.equal(byTransport["print-json"].structuredJsonParsedRate, 1);
    assert.equal(byTransport["print-json"].schemaValidRate, 1);
    assert.equal(byTransport["print-stream-json"].skipped, true);
    assert.equal(byTransport.acp.structuredJsonParsedRate, 1);
    assert.equal(byTransport.acp.schemaValidRate, 0.5);

    const md = formatBenchmarkMarkdown(reviewRes.summary);
    assert.ok(md.includes("| `print-json` |"));
    assert.ok(md.includes("skipped (invalid output-format stream-json)"));
    assert.ok(md.includes("| `acp` |"));
    assert.ok(md.includes("50%"));

    // 2. Arbitrary custom schema -> reports schemaValidRate: null ("n/a (JSON syntax only)")
    const customSchema = path.join(tmp, "custom.schema.json");
    fs.writeFileSync(customSchema, '{"type":"object"}', "utf8");
    const customRes = await runBenchmark({
      cwd: tmp,
      guildRoot: tmp,
      modes: ["acp"],
      runs: 1,
      schema: customSchema,
      runners: {
        acp: async () => ({
          status: "ok",
          durationMs: 500,
          handshakeMs: 50,
          timeToFirstEventMs: 90,
          timeToFirstTokenMs: 120,
          eventCount: 2,
          usage: null,
          structuredOutput: { hello: "world" },
          cleanExit: true,
        }),
      },
    });
    assert.equal(customRes.summary.transports[0].structuredJsonParsedRate, 1);
    assert.equal(customRes.summary.transports[0].schemaValidRate, null);
    assert.ok(customRes.markdown.includes("n/a (JSON syntax only)"));

    // 3. Verify wave-plan schema validator integration end-to-end via runBenchmark and summarizeBenchmarkRuns
    const waveBench = await runBenchmark({
      cwd: tmp,
      guildRoot: tmp,
      modes: ["acp"],
      runs: 1,
      schema: WAVE_SCHEMA_PATH,
      runners: {
        acp: async () => ({
          status: "ok",
          durationMs: 400,
          handshakeMs: 40,
          timeToFirstEventMs: 80,
          timeToFirstTokenMs: 100,
          eventCount: 3,
          usage: null,
          structuredOutput: {
            mode: "single",
            rationale: "Single small change",
            waves: [],
          },
          cleanExit: true,
        }),
      },
    });
    assert.equal(waveBench.summary.transports[0].structuredJsonParsedRate, 1);
    assert.equal(waveBench.summary.transports[0].schemaValidRate, 1);
    const waveSummary = summarizeBenchmarkRuns(waveBench.runs);
    assert.equal(waveSummary.transports[0].schemaValidRate, 1);
  });
});
