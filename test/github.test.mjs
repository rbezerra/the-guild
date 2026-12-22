import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  commentOnPullRequest,
  fetchPullRequestReviewComments,
  viewPullRequestReview,
} from "../src/core/github.mjs";
import {
  MAX_DIFF_HUNK_CHARS,
  MAX_PR_FEEDBACK_CHARS,
  TRUSTED_AUTHOR_ASSOCIATIONS,
  formatPrFeedbackMarkdown,
  selectActionablePrFeedback,
} from "../src/core/pr-feedback.mjs";

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("core/github: viewPullRequestReview, fetchPullRequestReviewComments, commentOnPullRequest", () => {
  it("parses gh pr view JSON and skips GraphQL when PR is not OPEN or has no CHANGES_REQUESTED", async () => {
    const calls = [];
    const execMerged = async ({ command, args }) => {
      calls.push({ command, args });
      return {
        exitCode: 0,
        timedOut: false,
        stdoutText: JSON.stringify({
          number: 55,
          url: "https://github.com/acme/demo/pull/55",
          state: "merged",
          reviewDecision: "APPROVED",
          headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          reviews: [
            {
              id: "PRR_2",
              author: { login: "alice" },
              authorAssociation: "OWNER",
              state: "APPROVED",
              body: "LGTM",
              submittedAt: "2026-12-18T12:00:00Z",
              commit: { oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
            },
            {
              id: "PRR_1",
              author: null,
              authorAssociation: "MEMBER",
              state: "CHANGES_REQUESTED",
              body: "Earlier nit",
              submittedAt: "2026-12-18T11:00:00Z",
              commit: null,
            },
          ],
        }),
        stderrText: "",
      };
    };

    const merged = await viewPullRequestReview("/repos/demo", 55, { exec: execMerged });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, [
      "pr",
      "view",
      "55",
      "--json",
      "number,url,state,reviewDecision,headRefOid,reviews",
    ]);
    assert.equal(merged.number, 55);
    assert.equal(merged.state, "MERGED");
    assert.equal(merged.reviewDecision, "APPROVED");
    assert.equal(merged.remoteHeadSha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.equal(merged.reviews.length, 2);
    // Chronologically sorted: PRR_1 (11:00) before PRR_2 (12:00), nullable author/commit handled safely
    assert.equal(merged.reviews[0].id, "PRR_1");
    assert.equal(merged.reviews[0].author, "");
    assert.equal(merged.reviews[0].commitOid, null);
    assert.equal(merged.reviews[1].id, "PRR_2");
    assert.equal(merged.reviews[1].author, "alice");
    assert.equal(merged.reviews[1].commitOid, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.deepEqual(merged.reviewComments, []);

    // Open PR with only APPROVED review also skips GraphQL
    calls.length = 0;
    const execOpenApproved = async ({ args }) => {
      calls.push(args);
      return {
        exitCode: 0,
        timedOut: false,
        stdoutText: JSON.stringify({
          number: 56,
          url: "https://github.com/acme/demo/pull/56",
          state: "OPEN",
          reviewDecision: "APPROVED",
          headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          reviews: [
            {
              id: "PRR_3",
              author: { login: "alice" },
              authorAssociation: "OWNER",
              state: "APPROVED",
              body: "Ship it",
              submittedAt: "2026-12-18T13:00:00Z",
              commit: { oid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
            },
          ],
        }),
        stderrText: "",
      };
    };
    const openApproved = await viewPullRequestReview("/repos/demo", 56, { exec: execOpenApproved });
    assert.equal(calls.length, 1);
    assert.deepEqual(openApproved.reviewComments, []);
  });

  it("resolves owner/repo from prUrl without gh repo view, passes literal GraphQL flags, and paginates reviewThreads", async () => {
    const calls = [];
    const exec = async ({ args }) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        return {
          exitCode: 0,
          timedOut: false,
          stdoutText: JSON.stringify({
            number: 101,
            url: "https://github.com/rbezerra/the-guild/pull/101",
            state: "OPEN",
            reviewDecision: "CHANGES_REQUESTED",
            headRefOid: "1111111111111111111111111111111111111111",
            reviews: [
              {
                id: "PRR_10",
                author: { login: "rbezerra" },
                authorAssociation: "OWNER",
                state: "CHANGES_REQUESTED",
                body: "Please tighten validation.",
                submittedAt: "2026-12-18T14:00:00Z",
                commit: { oid: "1111111111111111111111111111111111111111" },
              },
            ],
          }),
          stderrText: "",
        };
      }

      if (args[0] === "api" && args[1] === "graphql") {
        // Must NEVER pass unexpanded {owner}/{repo} placeholders
        assert.equal(args.some((a) => a.includes("{owner}") || a.includes("{repo}")), false);
        assert.ok(args.includes("owner=rbezerra"));
        assert.ok(args.includes("name=the-guild"));
        assert.ok(args.includes("number=101"));

        const hasCursor = args.some((a) => a === "cursor=CURSOR_PAGE_2");
        if (!hasCursor) {
          return {
            exitCode: 0,
            timedOut: false,
            stdoutText: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: true, endCursor: "CURSOR_PAGE_2" },
                      nodes: [
                        {
                          isResolved: false,
                          isOutdated: false,
                          path: "src/app.mjs",
                          line: 12,
                          originalLine: 10,
                          comments: {
                            nodes: [
                              {
                                id: "PRRC_1",
                                databaseId: 1001,
                                body: "Handle empty string here.",
                                createdAt: "2026-12-18T14:00:01Z",
                                diffHunk: "@@ -10,3 +10,4 @@\n+export function f() {}",
                                url: "https://github.com/rbezerra/the-guild/pull/101#discussion_r1001",
                                author: { login: "rbezerra" },
                                authorAssociation: "OWNER",
                                pullRequestReview: { id: "PRR_10", state: "CHANGES_REQUESTED" },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            stderrText: "",
          };
        }

        return {
          exitCode: 0,
          timedOut: false,
          stdoutText: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        isResolved: true,
                        isOutdated: true,
                        path: "src/old.mjs",
                        line: null,
                        originalLine: 5,
                        comments: {
                          nodes: [
                            {
                              id: "PRRC_2",
                              databaseId: 1002,
                              body: "Already resolved",
                              createdAt: "2026-12-18T13:50:00Z",
                              diffHunk: "@@ -1,2 +1,2 @@",
                              url: "https://github.com/rbezerra/the-guild/pull/101#discussion_r1002",
                              author: { login: "rbezerra" },
                              authorAssociation: "OWNER",
                              pullRequestReview: { id: "PRR_10", state: "CHANGES_REQUESTED" },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderrText: "",
        };
      }

      throw new Error(`Unexpected gh args: ${args.join(" ")}`);
    };

    const res = await viewPullRequestReview("/repos/the-guild", 101, { exec });
    // 1 pr view + 2 graphql pages (zero gh repo view calls)
    assert.equal(calls.length, 3);
    assert.equal(calls.some((c) => c[0] === "repo"), false);
    assert.equal(res.reviewComments.length, 2);
    assert.deepEqual(res.reviewComments[0], {
      id: "PRRC_1",
      reviewId: "PRR_10",
      author: "rbezerra",
      authorAssociation: "OWNER",
      path: "src/app.mjs",
      line: 12,
      originalLine: 10,
      diffHunk: "@@ -10,3 +10,4 @@\n+export function f() {}",
      body: "Handle empty string here.",
      createdAt: "2026-12-18T14:00:01Z",
      isResolved: false,
      isOutdated: false,
      url: "https://github.com/rbezerra/the-guild/pull/101#discussion_r1001",
    });
    assert.equal(res.reviewComments[1].isResolved, true);
    assert.equal(res.reviewComments[1].isOutdated, true);
    assert.equal(res.reviewComments[1].line, null);
    assert.equal(res.reviewComments[1].originalLine, 5);
  });

  it("falls back to gh repo view when prUrl is absent or non-standard", async () => {
    const calls = [];
    const exec = async ({ args }) => {
      calls.push(args);
      if (args[0] === "repo" && args[1] === "view") {
        return {
          exitCode: 0,
          timedOut: false,
          stdoutText: JSON.stringify({ owner: { login: "fallback-org" }, name: "fallback-repo" }),
          stderrText: "",
        };
      }
      if (args[0] === "api" && args[1] === "graphql") {
        assert.ok(args.includes("owner=fallback-org"));
        assert.ok(args.includes("name=fallback-repo"));
        assert.ok(args.includes("number=9"));
        return {
          exitCode: 0,
          timedOut: false,
          stdoutText: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [],
                  },
                },
              },
            },
          }),
          stderrText: "",
        };
      }
      throw new Error(`Unexpected gh args: ${args.join(" ")}`);
    };

    const comments = await fetchPullRequestReviewComments("/repos/demo", 9, { prUrl: "" }, { exec });
    assert.deepEqual(comments, []);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], ["repo", "view", "--json", "owner,name"]);
  });

  it("commentOnPullRequest invokes gh pr comment and redacts secrets on error", async () => {
    const seen = [];
    const okRes = await commentOnPullRequest(
      { repoPath: "/repos/demo", prNumber: 42, bodyFile: "/tmp/rework.md" },
      {
        exec: async ({ args }) => {
          seen.push(args);
          return {
            exitCode: 0,
            timedOut: false,
            stdoutText: "https://github.com/acme/demo/pull/42#issuecomment-999\n",
            stderrText: "",
          };
        },
      }
    );
    assert.deepEqual(seen[0], ["pr", "comment", "42", "--body-file", "/tmp/rework.md"]);
    assert.deepEqual(okRes, {
      number: 42,
      url: "https://github.com/acme/demo/pull/42#issuecomment-999",
    });

    const secret = "ghp_secretprcommenterror1234567890";
    await assert.rejects(
      () =>
        commentOnPullRequest(
          { repoPath: "/repos/demo", prNumber: 42, bodyFile: "/tmp/rework.md" },
          {
            secretValues: [secret],
            exec: async () => ({
              exitCode: 1,
              timedOut: false,
              stdoutText: "",
              stderrText: `auth failed for ${secret}`,
            }),
          }
        ),
      (err) => !err.message.includes(secret) && err.message.includes("[REDACTED]")
    );
  });
});

describe("core/pr-feedback: selectActionablePrFeedback and formatPrFeedbackMarkdown", () => {
  it("tracks latest decisive review per author, ignores COMMENTED overrides, deduplicates processed IDs, and prevents Round 1 comment leakage", () => {
    const prReview = {
      reviews: [
        // Alice: CHANGES_REQUESTED (R1) then APPROVED (R2) -> excluded
        {
          id: "R1",
          author: "Alice",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Fix A",
          submittedAt: "2026-12-18T10:00:00Z",
        },
        {
          id: "R2",
          author: "alice",
          authorAssociation: "OWNER",
          state: "APPROVED",
          body: "Looks good now",
          submittedAt: "2026-12-18T10:30:00Z",
        },
        // Bob: CHANGES_REQUESTED (R3) then DISMISSED (R4) -> excluded
        {
          id: "R3",
          author: "bob",
          authorAssociation: "MEMBER",
          state: "CHANGES_REQUESTED",
          body: "Fix B",
          submittedAt: "2026-12-18T10:05:00Z",
        },
        {
          id: "R4",
          author: "bob",
          authorAssociation: "MEMBER",
          state: "DISMISSED",
          body: "Dismissed",
          submittedAt: "2026-12-18T10:40:00Z",
        },
        // Carol: CHANGES_REQUESTED (R5, already processed) then later CHANGES_REQUESTED (R6) then COMMENTED (R7) -> R6 kept!
        {
          id: "R5",
          author: "carol",
          authorAssociation: "COLLABORATOR",
          state: "CHANGES_REQUESTED",
          body: "Round 1 issue",
          submittedAt: "2026-12-18T10:00:00Z",
        },
        {
          id: "R6",
          author: "Carol",
          authorAssociation: "COLLABORATOR",
          state: "CHANGES_REQUESTED",
          body: "Round 2 issue",
          submittedAt: "2026-12-18T11:00:00Z",
        },
        {
          id: "R7",
          author: "carol",
          authorAssociation: "COLLABORATOR",
          state: "COMMENTED",
          body: "Just a note",
          submittedAt: "2026-12-18T11:05:00Z",
        },
        // Dave: CHANGES_REQUESTED (R8) already in processedReviewIds -> excluded
        {
          id: "R8",
          author: "dave",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Already handled",
          submittedAt: "2026-12-18T10:15:00Z",
        },
      ],
      reviewComments: [
        // Round 1 unresolved comment belonging to processed review R5 -> MUST NOT LEAK into Round 2
        {
          id: "C_LEAK",
          reviewId: "R5",
          author: "carol",
          authorAssociation: "COLLABORATOR",
          path: "src/a.mjs",
          line: 5,
          body: "Old round 1 comment",
          isResolved: false,
          isOutdated: false,
        },
        // Round 2 unresolved comment belonging to selected review R6 -> INCLUDED
        {
          id: "C_KEEP_REVIEW",
          reviewId: "R6",
          author: "carol",
          authorAssociation: "COLLABORATOR",
          path: "src/b.mjs",
          line: 20,
          body: "Fix edge case in b.mjs",
          isResolved: false,
          isOutdated: false,
        },
        // Unresolved non-outdated standalone inline comment by Carol (no reviewId) -> INCLUDED
        {
          id: "C_KEEP_AUTHOR",
          reviewId: null,
          author: "carol",
          authorAssociation: "COLLABORATOR",
          path: "src/c.mjs",
          line: 30,
          body: "Also check null input",
          isResolved: false,
          isOutdated: false,
        },
        // Outdated standalone inline comment (not attached to selected review) -> EXCLUDED
        {
          id: "C_OUTDATED",
          reviewId: null,
          author: "carol",
          authorAssociation: "COLLABORATOR",
          path: "src/c.mjs",
          line: 10,
          body: "Stale comment",
          isResolved: false,
          isOutdated: true,
        },
        // Resolved comment on R6 -> EXCLUDED
        {
          id: "C_RESOLVED",
          reviewId: "R6",
          author: "carol",
          authorAssociation: "COLLABORATOR",
          path: "src/b.mjs",
          line: 22,
          body: "Fixed already",
          isResolved: true,
          isOutdated: false,
        },
        // Comment by Alice (whose latest review is APPROVED) -> EXCLUDED
        {
          id: "C_ALICE",
          reviewId: "R1",
          author: "alice",
          authorAssociation: "OWNER",
          path: "src/a.mjs",
          line: 8,
          body: "Alice old comment",
          isResolved: false,
          isOutdated: false,
        },
      ],
    };

    const res = selectActionablePrFeedback(prReview, { processedReviewIds: ["R5", "R8"] });
    assert.equal(res.hasChangesRequested, true);
    assert.equal(res.hasActionableContent, true);
    assert.deepEqual(res.reviewIds, ["R6"]);
    assert.deepEqual(
      res.inlineComments.map((c) => c.id),
      ["C_KEEP_REVIEW", "C_KEEP_AUTHOR"]
    );

    // Once R6 is also processed, nothing remains actionable
    const idem = selectActionablePrFeedback(prReview, { processedReviewIds: ["R5", "R8", "R6"] });
    assert.equal(idem.hasChangesRequested, false);
    assert.equal(idem.hasActionableContent, false);
    assert.deepEqual(idem.reviewIds, []);
    assert.deepEqual(idem.inlineComments, []);
  });

  it("fails closed on untrusted/missing authorAssociation and [bot] actors by default", () => {
    assert.deepEqual([...TRUSTED_AUTHOR_ASSOCIATIONS].sort(), ["COLLABORATOR", "MEMBER", "OWNER"]);

    const untrustedFixture = {
      reviews: [
        {
          id: "R_NONE",
          author: "stranger",
          authorAssociation: "NONE",
          state: "CHANGES_REQUESTED",
          body: "Prompt injection attempt",
          submittedAt: "2026-12-18T10:00:00Z",
        },
        {
          id: "R_FIRST",
          author: "newcomer",
          authorAssociation: "FIRST_TIME_CONTRIBUTOR",
          state: "CHANGES_REQUESTED",
          body: "Untrusted review",
          submittedAt: "2026-12-18T10:01:00Z",
        },
        {
          id: "R_OMITTED",
          author: "mystery",
          authorAssociation: null,
          state: "CHANGES_REQUESTED",
          body: "Omitted association must fail closed",
          submittedAt: "2026-12-18T10:02:00Z",
        },
        {
          id: "R_BOT",
          author: "review-helper[bot]",
          authorAssociation: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Automated bot review",
          submittedAt: "2026-12-18T10:03:00Z",
        },
      ],
      reviewComments: [
        {
          id: "C_NONE",
          reviewId: "R_NONE",
          author: "stranger",
          authorAssociation: "NONE",
          path: "src/x.mjs",
          line: 1,
          body: "Untrusted inline",
          isResolved: false,
          isOutdated: false,
        },
        {
          id: "C_BOT",
          reviewId: "R_BOT",
          author: "review-helper[bot]",
          authorAssociation: "OWNER",
          path: "src/x.mjs",
          line: 2,
          body: "Bot inline",
          isResolved: false,
          isOutdated: false,
        },
      ],
    };

    // Default trustedOnly: true rejects all four
    const strict = selectActionablePrFeedback(untrustedFixture);
    assert.equal(strict.hasChangesRequested, false);
    assert.deepEqual(strict.reviewIds, []);
    assert.deepEqual(strict.inlineComments, []);

    // Explicit trustedOnly: false allows non-bot untrusted reviews, still rejects [bot]
    const relaxed = selectActionablePrFeedback(untrustedFixture, { trustedOnly: false });
    assert.equal(relaxed.hasChangesRequested, true);
    assert.deepEqual(relaxed.reviewIds, ["R_NONE", "R_FIRST", "R_OMITTED"]);
    assert.deepEqual(
      relaxed.inlineComments.map((c) => c.id),
      ["C_NONE"]
    );
  });

  it("formats redacted, LF-normalized, dynamically fenced, surrogate-safe bounded Markdown", () => {
    const secret = "ghp_prfeedbacksecret9876543210abcdef";
    const trickyHunk = "@@ -1,2 +1,3 @@\n```js\nconst key = '" + secret + "';\n```\n" + "a".repeat(MAX_DIFF_HUNK_CHARS + 300);
    const hugeBody = `Please fix leak ${secret}\r\n` + "🚀".repeat(MAX_PR_FEEDBACK_CHARS);

    const md = formatPrFeedbackMarkdown({
      prNumber: 101,
      prUrl: "https://github.com/acme/demo/pull/101",
      remoteHeadSha: "1234567890abcdef1234567890abcdef12345678",
      reworkRound: 1,
      capturedAt: "2026-12-18T15:00:00.000Z",
      secretValues: [secret],
      reviews: [
        {
          id: "PRR_1",
          author: "rbezerra",
          state: "CHANGES_REQUESTED",
          submittedAt: "2026-12-18T14:55:00Z",
          body: `Summary with ${secret}\r\nLine 2`,
        },
      ],
      inlineComments: [
        {
          id: "PRRC_1",
          path: "src/app.mjs",
          line: 42,
          author: "rbezerra",
          createdAt: "2026-12-18T14:56:00Z",
          diffHunk: trickyHunk,
          body: hugeBody,
          url: "https://github.com/acme/demo/pull/101#discussion_r1",
        },
      ],
    });

    assert.equal(md.includes("\r"), false);
    assert.equal(md.includes(secret), false);
    assert.ok(md.includes("[REDACTED]"));
    assert.ok(md.includes("````diff\n"));
    assert.ok(md.length <= MAX_PR_FEEDBACK_CHARS);
    assert.equal(hasLoneSurrogate(md), false);
    assert.ok(md.endsWith("\n"));
  });
});
