import { spawnProcess } from "./process.mjs";
import { collectSecretValues, redact } from "./redactor.mjs";

const DEFAULT_GH_TIMEOUT_MS = 30000;
const AUTH_GH_TIMEOUT_MS = 15000;

function getSecretValues(opts = {}) {
  const env = opts?.env ?? process.env;
  const fromEnv = collectSecretValues(env);
  const extra = Array.isArray(opts?.secretValues) ? opts.secretValues : [];
  return [...new Set([...fromEnv, ...extra])];
}

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) {
    return [];
  }
  return labels
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter((name) => typeof name === "string" && name.trim().length > 0);
}

function formatGhError(action, result, secretValues) {
  if (result?.timedOut) {
    return new Error(`gh ${action} timed out`);
  }
  const detail = redact(
    [result?.stderrText, result?.stdoutText].filter(Boolean).join("\n").trim(),
    secretValues
  );
  const code = result?.exitCode ?? "unknown";
  return new Error(`gh ${action} failed (exit ${code})${detail ? `: ${detail}` : ""}`);
}

async function runGh(args, { cwd = process.cwd(), timeoutMs = DEFAULT_GH_TIMEOUT_MS, opts = {} } = {}) {
  const env = opts?.env ?? process.env;
  const secretValues = getSecretValues(opts);
  const command = opts?.ghBin ?? "gh";

  if (typeof opts?.exec === "function") {
    const result = await opts.exec({
      command,
      args,
      cwd,
      env,
      timeoutMs: opts?.timeoutMs ?? timeoutMs,
      secretValues,
    });
    return { result, secretValues };
  }

  const result = await spawnProcess({
    command,
    args,
    cwd,
    env,
    timeoutMs: opts?.timeoutMs ?? timeoutMs,
    secretValues,
  });
  return { result, secretValues };
}

function parseJsonOutput(action, stdoutText, secretValues) {
  try {
    return JSON.parse(stdoutText);
  } catch (err) {
    const preview = redact((stdoutText ?? "").slice(0, 500).trim(), secretValues);
    throw new Error(
      `gh ${action} returned invalid JSON (${err.message})${preview ? `: ${preview}` : ""}`
    );
  }
}

function assertRepoPath(repoPath) {
  if (typeof repoPath !== "string" || repoPath.trim().length === 0) {
    throw new TypeError("repoPath must be a non-empty string.");
  }
}

/**
 * Checks GitHub CLI authentication status (`gh auth status`).
 */
export async function checkAuth(opts = {}) {
  const secretValues = getSecretValues(opts);
  let res;
  try {
    res = await runGh(["auth", "status"], {
      cwd: opts?.cwd ?? process.cwd(),
      timeoutMs: AUTH_GH_TIMEOUT_MS,
      opts,
    });
  } catch (err) {
    return {
      ok: false,
      details: redact(err?.message || String(err), secretValues),
    };
  }

  const { result } = res;
  const combined = redact(
    [result?.stdoutText, result?.stderrText].filter(Boolean).join("\n").trim(),
    res.secretValues
  );

  if (result?.timedOut) {
    return {
      ok: false,
      details: combined || "gh auth status timed out",
    };
  }

  if (result?.exitCode === 0) {
    return {
      ok: true,
      details: combined || "Authenticated",
    };
  }

  return {
    ok: false,
    details: combined || `gh auth status exited with code ${result?.exitCode ?? "unknown"}`,
  };
}

/**
 * Lists up to 50 open GitHub Issues for `repoPath`.
 */
export async function listOpenIssues(repoPath, opts = {}) {
  assertRepoPath(repoPath);
  const { result, secretValues } = await runGh(
    [
      "issue",
      "list",
      "--state",
      "open",
      "--limit",
      "50",
      "--json",
      "number,title,labels,state,url,updatedAt",
    ],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError("issue list", result, secretValues);
  }

  const parsed = parseJsonOutput("issue list", result.stdoutText, secretValues);
  if (!Array.isArray(parsed)) {
    throw new Error("gh issue list did not return a JSON array.");
  }

  return parsed.map((item) => ({
    number: Number(item.number),
    title: String(item.title ?? ""),
    labels: normalizeLabels(item.labels),
    state: String(item.state ?? ""),
    url: String(item.url ?? ""),
    updatedAt: String(item.updatedAt ?? ""),
  }));
}

/**
 * Fetches full details for a single GitHub Issue.
 */
export async function viewIssue(repoPath, issueNumber, opts = {}) {
  assertRepoPath(repoPath);
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new TypeError(`issueNumber must be a positive integer, got: ${String(issueNumber)}`);
  }

  const { result, secretValues } = await runGh(
    [
      "issue",
      "view",
      String(num),
      "--json",
      "number,title,body,labels,state,url",
    ],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError(`issue view ${num}`, result, secretValues);
  }

  const item = parseJsonOutput(`issue view ${num}`, result.stdoutText, secretValues);
  return {
    number: Number(item.number),
    title: String(item.title ?? ""),
    body: String(item.body ?? ""),
    labels: normalizeLabels(item.labels),
    state: String(item.state ?? ""),
    url: String(item.url ?? ""),
  };
}

/**
 * Finds an open Pull Request whose head branch matches `headBranch`, or returns null.
 */
export async function findOpenPullRequest(repoPath, headBranch, opts = {}) {
  assertRepoPath(repoPath);
  if (typeof headBranch !== "string" || headBranch.trim().length === 0) {
    throw new TypeError("headBranch must be a non-empty string.");
  }

  const { result, secretValues } = await runGh(
    [
      "pr",
      "list",
      "--state",
      "open",
      "--head",
      headBranch,
      "--json",
      "number,url",
    ],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError("pr list", result, secretValues);
  }

  const parsed = parseJsonOutput("pr list", result.stdoutText, secretValues);
  if (!Array.isArray(parsed)) {
    throw new Error("gh pr list did not return a JSON array.");
  }

  if (parsed.length === 0) {
    return null;
  }

  const first = parsed[0];
  return {
    number: Number(first.number),
    url: String(first.url ?? ""),
  };
}

/**
 * Creates a GitHub Pull Request via `gh pr create` and returns `{ number, url }`.
 */
export async function createPullRequest({ repoPath, base, head, title, bodyFile }, opts = {}) {
  assertRepoPath(repoPath);
  for (const [label, val] of [
    ["base", base],
    ["head", head],
    ["title", title],
    ["bodyFile", bodyFile],
  ]) {
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new TypeError(`${label} must be a non-empty string.`);
    }
  }

  const { result, secretValues } = await runGh(
    [
      "pr",
      "create",
      "--base",
      base,
      "--head",
      head,
      "--title",
      title,
      "--body-file",
      bodyFile,
    ],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError("pr create", result, secretValues);
  }

  const rawOut = (result.stdoutText ?? "").trim();
  if (rawOut.startsWith("{")) {
    const parsed = parseJsonOutput("pr create", rawOut, secretValues);
    if (parsed && Number.isInteger(Number(parsed.number)) && parsed.url) {
      return {
        number: Number(parsed.number),
        url: String(parsed.url),
      };
    }
  }

  const urlMatch = rawOut.match(/https?:\/\/\S+/);
  const prUrl = urlMatch ? urlMatch[0] : "";
  const numMatch = prUrl.match(/\/pull\/(\d+)(?:[/?#]|$)/);
  if (prUrl && numMatch) {
    return {
      number: Number(numMatch[1]),
      url: prUrl,
    };
  }

  const existing = await findOpenPullRequest(repoPath, head, opts);
  if (existing && Number.isInteger(existing.number) && existing.number > 0) {
    return existing;
  }

  throw new Error(
    `Unable to determine created PR number and URL from gh pr create output: ${redact(rawOut, secretValues)}`
  );
}

/**
 * Retrieves the current state (`OPEN`, `MERGED`, `CLOSED`) of a Pull Request.
 */
export async function viewPullRequestState(repoPath, prNumber, opts = {}) {
  assertRepoPath(repoPath);
  const num = Number(prNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new TypeError(`prNumber must be a positive integer, got: ${String(prNumber)}`);
  }

  const { result, secretValues } = await runGh(
    ["pr", "view", String(num), "--json", "number,url,state"],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError(`pr view ${num}`, result, secretValues);
  }

  const item = parseJsonOutput(`pr view ${num}`, result.stdoutText, secretValues);
  return {
    number: Number(item.number),
    url: String(item.url ?? ""),
    state: String(item.state ?? ""),
  };
}

/**
 * Posts a Markdown comment on a GitHub Issue via `gh issue comment <N> --body-file <path>`.
 */
export async function commentOnIssue({ repoPath, issueNumber, bodyFile } = {}, opts = {}) {
  assertRepoPath(repoPath);
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new TypeError(`issueNumber must be a positive integer, got: ${String(issueNumber)}`);
  }
  if (typeof bodyFile !== "string" || bodyFile.trim().length === 0) {
    throw new TypeError("bodyFile must be a non-empty string.");
  }

  const { result, secretValues } = await runGh(
    ["issue", "comment", String(num), "--body-file", bodyFile],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError(`issue comment ${num}`, result, secretValues);
  }

  const rawOut = (result.stdoutText ?? "").trim();
  const urlMatch = rawOut.match(/https?:\/\/\S+/);
  return {
    number: num,
    url: urlMatch ? urlMatch[0] : "",
  };
}
