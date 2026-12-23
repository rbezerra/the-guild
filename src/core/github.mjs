// @ts-check
import { spawnProcess } from "./process.mjs";
import { collectSecretValues, redact } from "./redactor.mjs";

const DEFAULT_GH_TIMEOUT_MS = 30000;
const AUTH_GH_TIMEOUT_MS = 15000;
const MAX_REVIEW_THREAD_PAGES = 20;
const PR_URL_REPO_RE = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/\d+(?:[/?#]|$)/i;

const REVIEW_THREADS_GRAPHQL_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 50) {
            nodes {
              id
              databaseId
              body
              createdAt
              diffHunk
              url
              author {
                login
              }
              authorAssociation
              pullRequestReview {
                id
                state
              }
            }
          }
        }
      }
    }
  }
}
`.trim();

function compareReviewsChronologically(a, b) {
  const timeA = Date.parse(a?.submittedAt ?? "");
  const timeB = Date.parse(b?.submittedAt ?? "");
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  const strCompare = String(a?.submittedAt ?? "").localeCompare(String(b?.submittedAt ?? ""));
  if (strCompare !== 0) {
    return strCompare;
  }
  return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
}

async function resolveRepoOwnerAndName(repoPath, prUrl, opts = {}) {
  if (typeof prUrl === "string" && prUrl.trim().length > 0) {
    const match = prUrl.trim().match(PR_URL_REPO_RE);
    if (match && match[1] && match[2]) {
      return { owner: match[1], repo: match[2] };
    }
  }

  const { result, secretValues } = await runGh(["repo", "view", "--json", "owner,name"], {
    cwd: repoPath,
    opts,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError("repo view", result, secretValues);
  }

  const parsed = parseJsonOutput("repo view", result.stdoutText, secretValues);
  const owner = String(parsed?.owner?.login ?? "").trim();
  const repo = String(parsed?.name ?? "").trim();
  if (!owner || !repo) {
    throw new Error("gh repo view did not return valid owner.login and name.");
  }
  return { owner, repo };
}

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

/**
 * Formats a redacted `Error` for a failed or timed-out `gh` invocation.
 * @param {string} action
 * @param {{ exitCode?: number | null, timedOut?: boolean, stdoutText?: string, stderrText?: string } | null | undefined} result
 * @param {string[]} secretValues
 * @returns {Error}
 */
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

/**
 * Executes a GitHub CLI (`gh`) subcommand via `opts.exec` or `spawnProcess` with secret redaction.
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, opts?: import("./types.mjs").GhExecOptions }} [params]
 * @returns {Promise<{
 *   result: { exitCode: number | null, timedOut: boolean, stdoutText: string, stderrText: string },
 *   secretValues: string[],
 * }>}
 */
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
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").AuthStatus>}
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
 * @param {string} repoPath
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").GitHubIssueSummary[]>}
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
 * @param {string} repoPath
 * @param {number | string} issueNumber
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").IssueSnapshot>}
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
 * @param {string} repoPath
 * @param {string} headBranch
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").PullRequestRef | null>}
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
 * @param {{ repoPath: string, base: string, head: string, title: string, bodyFile: string }} params
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").PullRequestRef>}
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
 * @param {string} repoPath
 * @param {number | string} prNumber
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").PullRequestStateInfo>}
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
 * Fetches inline review thread comments for a Pull Request via GitHub GraphQL API.
 * @param {string} repoPath
 * @param {number | string} prNumber
 * @param {{ owner?: string, repo?: string, prUrl?: string }} [repoInfo]
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").PullRequestReviewComment[]>}
 */
export async function fetchPullRequestReviewComments(
  repoPath,
  prNumber,
  { owner, repo, prUrl } = {},
  opts = {}
) {
  assertRepoPath(repoPath);
  const num = Number(prNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new TypeError(`prNumber must be a positive integer, got: ${String(prNumber)}`);
  }

  let resolvedOwner = typeof owner === "string" ? owner.trim() : "";
  let resolvedRepo = typeof repo === "string" ? repo.trim() : "";
  if (!resolvedOwner || !resolvedRepo) {
    const resolved = await resolveRepoOwnerAndName(repoPath, prUrl, opts);
    resolvedOwner = resolved.owner;
    resolvedRepo = resolved.repo;
  }

  const comments = [];
  let cursor = null;

  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page += 1) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${REVIEW_THREADS_GRAPHQL_QUERY}`,
      "-f",
      `owner=${resolvedOwner}`,
      "-f",
      `name=${resolvedRepo}`,
      "-F",
      `number=${num}`,
    ];
    if (cursor) {
      args.push("-f", `cursor=${cursor}`);
    }

    const { result, secretValues } = await runGh(args, { cwd: repoPath, opts });
    if (result.timedOut || result.exitCode !== 0) {
      throw formatGhError(`api graphql reviewThreads (PR #${num})`, result, secretValues);
    }

    const parsed = parseJsonOutput(
      `api graphql reviewThreads (PR #${num})`,
      result.stdoutText,
      secretValues
    );
    if (
      Array.isArray(parsed?.errors) &&
      parsed.errors.length > 0 &&
      !parsed?.data?.repository?.pullRequest
    ) {
      const msg = redact(
        parsed.errors
          .map((e) => e?.message || JSON.stringify(e))
          .filter(Boolean)
          .join("; "),
        secretValues
      );
      throw new Error(`gh api graphql reviewThreads (PR #${num}) returned GraphQL errors: ${msg}`);
    }

    const reviewThreads = parsed?.data?.repository?.pullRequest?.reviewThreads;
    const threadNodes = Array.isArray(reviewThreads?.nodes) ? reviewThreads.nodes : [];
    for (const thread of threadNodes) {
      if (!thread || typeof thread !== "object") {
        continue;
      }
      const commentNodes = Array.isArray(thread?.comments?.nodes) ? thread.comments.nodes : [];
      for (const c of commentNodes) {
        if (!c || typeof c !== "object") {
          continue;
        }
        comments.push({
          id: String(c.id ?? c.databaseId ?? ""),
          reviewId: c.pullRequestReview?.id ? String(c.pullRequestReview.id) : null,
          author: String(c.author?.login ?? (typeof c.author === "string" ? c.author : "")),
          authorAssociation: String(c.authorAssociation ?? "").toUpperCase(),
          path: String(thread.path ?? ""),
          line: Number.isInteger(thread.line) ? thread.line : null,
          originalLine: Number.isInteger(thread.originalLine) ? thread.originalLine : null,
          diffHunk: String(c.diffHunk ?? ""),
          body: String(c.body ?? ""),
          createdAt: String(c.createdAt ?? ""),
          isResolved: Boolean(thread.isResolved),
          isOutdated: Boolean(thread.isOutdated),
          url: String(c.url ?? ""),
        });
      }
    }

    const pageInfo = reviewThreads?.pageInfo;
    if (pageInfo?.hasNextPage && typeof pageInfo.endCursor === "string" && pageInfo.endCursor.length > 0) {
      if (pageInfo.endCursor === cursor) {
        break;
      }
      cursor = pageInfo.endCursor;
    } else {
      break;
    }
  }

  return comments;
}

/**
 * Retrieves PR state, `reviewDecision`, `remoteHeadSha` (`headRefOid`), normalized reviews,
 * and (when open with `CHANGES_REQUESTED`) inline review comments.
 * @param {string} repoPath
 * @param {number | string} prNumber
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").PullRequestReviewSnapshot>}
 */
export async function viewPullRequestReview(repoPath, prNumber, opts = {}) {
  assertRepoPath(repoPath);
  const num = Number(prNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new TypeError(`prNumber must be a positive integer, got: ${String(prNumber)}`);
  }

  const { result, secretValues } = await runGh(
    [
      "pr",
      "view",
      String(num),
      "--json",
      "number,url,state,reviewDecision,headRefOid,reviews",
    ],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError(`pr view ${num}`, result, secretValues);
  }

  const item = parseJsonOutput(`pr view ${num}`, result.stdoutText, secretValues);
  const number = Number(item?.number ?? num);
  const url = String(item?.url ?? "");
  const state = String(item?.state ?? "").trim().toUpperCase();
  const rawDecision = String(item?.reviewDecision ?? "").trim().toUpperCase();
  const reviewDecision = rawDecision.length > 0 ? rawDecision : null;
  const rawHeadOid = String(item?.headRefOid ?? "").trim();
  const remoteHeadSha = rawHeadOid.length > 0 ? rawHeadOid : null;

  const rawReviews = Array.isArray(item?.reviews) ? item.reviews : [];
  const reviews = rawReviews
    .map((r) => ({
      id: String(r?.id ?? ""),
      author: String(r?.author?.login ?? (typeof r?.author === "string" ? r.author : "")),
      authorAssociation: String(r?.authorAssociation ?? "").toUpperCase(),
      state: String(r?.state ?? "").toUpperCase(),
      body: String(r?.body ?? ""),
      submittedAt: String(r?.submittedAt ?? ""),
      commitOid: String(r?.commit?.oid ?? r?.commitOid ?? "").trim() || null,
    }))
    .sort(compareReviewsChronologically);

  const shouldFetchComments =
    state === "OPEN" &&
    (reviewDecision === "CHANGES_REQUESTED" ||
      reviews.some((r) => r.state === "CHANGES_REQUESTED"));

  const reviewComments = shouldFetchComments
    ? await fetchPullRequestReviewComments(repoPath, number, { prUrl: url }, opts)
    : [];

  return {
    number,
    url,
    state,
    reviewDecision,
    remoteHeadSha,
    reviews,
    reviewComments,
  };
}

/**
 * Posts a Markdown comment on a GitHub Issue via `gh issue comment <N> --body-file <path>`.
 * @param {{ repoPath?: string, issueNumber?: number | string, bodyFile?: string }} [params]
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").GitHubCommentResult>}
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

/**
 * Posts a Markdown comment on a GitHub Pull Request via `gh pr comment <N> --body-file <path>`.
 * @param {{ repoPath?: string, prNumber?: number | string, bodyFile?: string }} [params]
 * @param {import("./types.mjs").GhExecOptions} [opts]
 * @returns {Promise<import("./types.mjs").GitHubCommentResult>}
 */
export async function commentOnPullRequest({ repoPath, prNumber, bodyFile } = {}, opts = {}) {
  assertRepoPath(repoPath);
  const num = Number(prNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new TypeError(`prNumber must be a positive integer, got: ${String(prNumber)}`);
  }
  if (typeof bodyFile !== "string" || bodyFile.trim().length === 0) {
    throw new TypeError("bodyFile must be a non-empty string.");
  }

  const { result, secretValues } = await runGh(
    ["pr", "comment", String(num), "--body-file", bodyFile],
    { cwd: repoPath, opts }
  );

  if (result.timedOut || result.exitCode !== 0) {
    throw formatGhError(`pr comment ${num}`, result, secretValues);
  }

  const rawOut = (result.stdoutText ?? "").trim();
  const urlMatch = rawOut.match(/https?:\/\/\S+/);
  return {
    number: num,
    url: urlMatch ? urlMatch[0] : "",
  };
}
