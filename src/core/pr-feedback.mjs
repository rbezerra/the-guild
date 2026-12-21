import { chooseFence, truncateText } from "./comments.mjs";
import { redact } from "./redactor.mjs";

export const MAX_PR_FEEDBACK_CHARS = 32768;
export const MAX_DIFF_HUNK_CHARS = 1200;
export const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const DECISIVE_REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

function isBotActor(author) {
  return String(author ?? "").trim().toLowerCase().endsWith("[bot]");
}

function isTrustedActor(author, authorAssociation, trustedOnly) {
  if (isBotActor(author)) {
    return false;
  }
  if (!trustedOnly) {
    return true;
  }
  const assoc = String(authorAssociation ?? "").trim().toUpperCase();
  return TRUSTED_AUTHOR_ASSOCIATIONS.has(assoc);
}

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

function compareComments(a, b) {
  const pathCmp = String(a?.path ?? "").localeCompare(String(b?.path ?? ""));
  if (pathCmp !== 0) return pathCmp;
  const lineA = Number.isInteger(a?.line)
    ? a.line
    : Number.isInteger(a?.originalLine)
      ? a.originalLine
      : Number.MAX_SAFE_INTEGER;
  const lineB = Number.isInteger(b?.line)
    ? b.line
    : Number.isInteger(b?.originalLine)
      ? b.originalLine
      : Number.MAX_SAFE_INTEGER;
  if (lineA !== lineB) return lineA - lineB;
  const timeA = Date.parse(a?.createdAt ?? "");
  const timeB = Date.parse(b?.createdAt ?? "");
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
}

/**
 * Selects unprocessed active `CHANGES_REQUESTED` review summaries and unresolved inline
 * diff review comments from trusted collaborators.
 */
export function selectActionablePrFeedback(
  prReview,
  { processedReviewIds = [], trustedOnly = true } = {}
) {
  const processedSet = new Set(
    (Array.isArray(processedReviewIds) ? processedReviewIds : [])
      .map((id) => String(id ?? "").trim())
      .filter((id) => id.length > 0)
  );

  const rawReviews = Array.isArray(prReview?.reviews) ? prReview.reviews : [];
  const normalizedReviews = rawReviews
    .map((r) => ({
      id: String(r?.id ?? "").trim(),
      author: String(r?.author?.login ?? (typeof r?.author === "string" ? r.author : "")).trim(),
      authorAssociation: String(r?.authorAssociation ?? "").trim().toUpperCase(),
      state: String(r?.state ?? "").trim().toUpperCase(),
      body: String(r?.body ?? ""),
      submittedAt: String(r?.submittedAt ?? ""),
      commitOid: String(r?.commitOid ?? r?.commit?.oid ?? "").trim() || null,
    }))
    .sort(compareReviewsChronologically);

  const latestDecisiveByAuthor = new Map();
  for (const review of normalizedReviews) {
    if (!isTrustedActor(review.author, review.authorAssociation, trustedOnly)) {
      continue;
    }
    if (!DECISIVE_REVIEW_STATES.has(review.state)) {
      continue;
    }
    const authorKey = review.author.toLowerCase() || (review.id ? `review:${review.id}` : "");
    if (!authorKey) {
      continue;
    }
    latestDecisiveByAuthor.set(authorKey, review);
  }

  const selectedReviews = [...latestDecisiveByAuthor.values()]
    .filter(
      (review) =>
        review.state === "CHANGES_REQUESTED" &&
        review.id.length > 0 &&
        !processedSet.has(review.id)
    )
    .sort(compareReviewsChronologically);

  const selectedReviewIdSet = new Set(selectedReviews.map((r) => r.id));
  const selectedAuthorSet = new Set(
    selectedReviews.map((r) => r.author.toLowerCase()).filter((a) => a.length > 0)
  );

  const rawComments = Array.isArray(prReview?.reviewComments) ? prReview.reviewComments : [];
  const inlineComments = [];

  if (selectedReviews.length > 0) {
    for (const raw of rawComments) {
      if (!raw || typeof raw !== "object") {
        continue;
      }
      if (raw.isResolved) {
        continue;
      }

      const reviewId = raw.reviewId ? String(raw.reviewId).trim() : null;
      if (reviewId && processedSet.has(reviewId)) {
        continue;
      }

      const body = String(raw.body ?? "");
      if (body.trim().length === 0) {
        continue;
      }

      const author = String(
        raw.author?.login ?? (typeof raw.author === "string" ? raw.author : "")
      ).trim();
      const authorAssociation = String(raw.authorAssociation ?? "").trim().toUpperCase();

      if (isBotActor(author)) {
        continue;
      }

      const linkedToSelectedReview = Boolean(reviewId && selectedReviewIdSet.has(reviewId));
      const actorTrusted =
        isTrustedActor(author, authorAssociation, trustedOnly) ||
        (trustedOnly && authorAssociation === "" && linkedToSelectedReview);
      if (!actorTrusted) {
        continue;
      }

      const matchesSelectedAuthor =
        !raw.isOutdated &&
        author.length > 0 &&
        selectedAuthorSet.has(author.toLowerCase());
      if (!linkedToSelectedReview && !matchesSelectedAuthor) {
        continue;
      }

      inlineComments.push({
        id: String(raw.id ?? "").trim(),
        reviewId,
        author,
        authorAssociation,
        path: String(raw.path ?? ""),
        line: Number.isInteger(raw.line) ? raw.line : null,
        originalLine: Number.isInteger(raw.originalLine) ? raw.originalLine : null,
        diffHunk: String(raw.diffHunk ?? ""),
        body,
        createdAt: String(raw.createdAt ?? ""),
        isResolved: Boolean(raw.isResolved),
        isOutdated: Boolean(raw.isOutdated),
        url: String(raw.url ?? ""),
      });
    }
  }

  inlineComments.sort(compareComments);

  const hasChangesRequested = selectedReviews.length > 0;
  const hasActionableContent =
    selectedReviews.some((r) => r.body.trim().length > 0) || inlineComments.length > 0;

  return {
    hasChangesRequested,
    hasActionableContent,
    reviewIds: selectedReviews.map((r) => r.id),
    reviews: selectedReviews,
    inlineComments,
  };
}

/**
 * Formats actionable PR review summaries and inline diff comments into a bounded,
 * LF-normalized, secret-redacted Markdown document for `artifacts/pr-feedback.md`.
 */
export function formatPrFeedbackMarkdown({
  prNumber,
  prUrl = "",
  remoteHeadSha = "",
  reworkRound = 1,
  reviews = [],
  inlineComments = [],
  capturedAt = new Date().toISOString(),
  secretValues = [],
} = {}) {
  const safeReviews = Array.isArray(reviews) ? reviews : [];
  const safeComments = Array.isArray(inlineComments) ? inlineComments : [];
  const prLabel = Number.isInteger(Number(prNumber)) && Number(prNumber) > 0 ? `#${Number(prNumber)}` : "PR";

  const lines = [
    `# Pull Request Review Feedback — PR ${prLabel}`,
    "",
    `- **PR:** ${prLabel}`,
    ...(prUrl ? [`- **URL:** ${String(prUrl).trim()}`] : []),
    `- **Remote Head SHA:** \`${String(remoteHeadSha || "unknown").trim()}\``,
    `- **Rework Round:** ${reworkRound}`,
    `- **Captured At:** ${capturedAt}`,
    "",
    "## Review Summaries",
    "",
  ];

  if (safeReviews.length === 0) {
    lines.push("_No top-level review summaries._", "");
  } else {
    for (const review of safeReviews) {
      const author = review?.author || "reviewer";
      const submittedAt = review?.submittedAt ? ` (${review.submittedAt})` : "";
      const reviewIdTag = review?.id ? ` [id: \`${review.id}\`]` : "";
      lines.push(`### @${author} — ${review?.state || "CHANGES_REQUESTED"}${submittedAt}${reviewIdTag}`);
      lines.push("");
      const trimmedBody = String(review?.body ?? "").replace(/\r\n/g, "\n").trim();
      if (trimmedBody.length > 0) {
        lines.push(trimmedBody, "");
      } else {
        lines.push("_No top-level review body; see inline comments below._", "");
      }
    }
  }

  lines.push("## Inline Review Comments", "");

  if (safeComments.length === 0) {
    lines.push("_No unresolved inline review comments._", "");
  } else {
    for (let i = 0; i < safeComments.length; i += 1) {
      const comment = safeComments[i];
      const filePath = comment?.path || "(unknown file)";
      const lineTag = Number.isInteger(comment?.line)
        ? `:${comment.line}`
        : Number.isInteger(comment?.originalLine)
          ? `:${comment.originalLine} (original)`
          : "";
      const outdatedTag = comment?.isOutdated ? " *(outdated)*" : "";
      const author = comment?.author || "reviewer";
      const createdAt = comment?.createdAt ? ` · ${comment.createdAt}` : "";

      lines.push(`### ${i + 1}. \`${filePath}${lineTag}\`${outdatedTag}`);
      lines.push(`- **Reviewer:** @${author}${createdAt}`);
      if (comment?.url) {
        lines.push(`- **Comment URL:** ${String(comment.url).trim()}`);
      }
      lines.push("");

      const rawHunk = String(comment?.diffHunk ?? "").replace(/\r\n/g, "\n").trim();
      if (rawHunk.length > 0) {
        const boundedHunk = truncateText(rawHunk, MAX_DIFF_HUNK_CHARS);
        const fence = chooseFence(boundedHunk);
        lines.push(`${fence}diff`, boundedHunk, fence, "");
      }

      const commentBody = String(comment?.body ?? "").replace(/\r\n/g, "\n").trim();
      lines.push(commentBody || "_No comment body._", "");
    }
  }

  const normalized = lines.join("\n").replace(/\r\n/g, "\n").trimEnd();
  const redacted = redact(normalized, secretValues);
  const bounded = truncateText(redacted, MAX_PR_FEEDBACK_CHARS - 1);
  return `${bounded}\n`;
}
