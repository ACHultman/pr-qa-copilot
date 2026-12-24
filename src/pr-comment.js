/**
 * The PR comment as a data format: the marker that makes it idempotent, a
 * machine-readable summary embedded for tools, and a reader for both.
 */

const { toReport } = require('./report');

/**
 * @typedef {import('./types').Report} Report
 * @typedef {import('./types').CommentsClient} CommentsClient
 */

const COMMENT_MARKER = '<!-- pr-qa-copilot -->';
const SUMMARY_PATTERN = /<!-- pr-qa-copilot:summary:v1 ([A-Za-z0-9_-]+) -->/;
// GitHub rejects comment bodies over 65,536 characters.
const MAX_COMMENT_CHARS = 60_000;
const MAX_EMBED_CHARS = 20_000;

/**
 * Appends the run's report as base64url JSON inside an HTML comment, so the
 * rendered comment is unchanged. Base64 keeps "--" and ">" in URLs and error
 * text from ending the HTML comment early. If it would not fit, the body is
 * returned as is.
 *
 * @param {string} body
 * @param {import('./types').StoredSummary} summary
 */
function embedSummary(body, summary) {
  const report = toReport(summary, { maxIssues: 10, maxMessage: 300 });
  const encoded = Buffer.from(JSON.stringify(report), 'utf8').toString('base64url');
  const block = `\n\n<!-- pr-qa-copilot:summary:v1 ${encoded} -->`;
  if (block.length > MAX_EMBED_CHARS || body.length + block.length > MAX_COMMENT_CHARS) return body;
  return body + block;
}

/**
 * @param {unknown} body a comment body
 * @returns {Report | null} null when there is no embedded summary or it does not decode
 */
function extractSummary(body) {
  const match = String(body || '').match(SUMMARY_PATTERN);
  if (!match) return null;
  try {
    const parsed = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.routes) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Fallback for comments written before the embedded summary existed.
 *
 * @param {unknown} body
 * @returns {{ passed: boolean | null, issueCount: number | null, baseUrl: string | null }}
 */
function parseVerdict(body) {
  const text = String(body || '');
  const baseUrl = text.match(/Base URL: `([^`]+)`/)?.[1] || null;
  if (/\*\*No QA issues detected\.\*\*/.test(text)) return { passed: true, issueCount: 0, baseUrl };
  const failed = text.match(/\*\*(\d+) QA issues? detected\.\*\*/);
  if (failed) return { passed: false, issueCount: Number(failed[1]), baseUrl };
  return { passed: null, issueCount: null, baseUrl };
}

/**
 * True for a comment this Action wrote. Every release has put the marker at
 * the very start of the body, so that is what is matched: a comment that only
 * mentions the marker somewhere (a quote, a bug report) is not ours.
 *
 * @param {unknown} body
 */
function isReportComment(body) {
  return String(body || '').trimStart().startsWith(COMMENT_MARKER);
}

/**
 * Creates the report comment, or updates the one already on the pull request.
 *
 * The comment is recognised by its marker alone. Who wrote it is deliberately
 * not checked: github_token may be the workflow token (author type "Bot"), a
 * personal access token (type "User"), or a GitHub App, and a check on any one
 * of those posts a fresh comment on every run for the others.
 *
 * The newest matching comment is updated. If the token is not allowed to edit
 * it (a comment left by a different identity), the next newest is tried, and
 * a new comment is created only when none can be edited.
 *
 * @param {object} options
 * @param {CommentsClient} options.comments
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number} options.prNumber
 * @param {string} options.body without the marker; it is added here
 * @returns {Promise<{ mode: 'created' | 'updated', commentId: number }>}
 */
async function upsertComment({ comments, owner, repo, prNumber, body }) {
  const fullBody = `${COMMENT_MARKER}\n${body}`;

  const existing = await comments.list({ owner, repo, issue_number: prNumber });
  const newestFirst = existing.filter((comment) => isReportComment(comment.body)).reverse();
  for (const candidate of newestFirst) {
    try {
      await comments.update({ owner, repo, comment_id: candidate.id, body: fullBody });
      return { mode: 'updated', commentId: candidate.id };
    } catch (error) {
      // 403: not ours to edit. 404: deleted since it was listed.
      const status = httpStatus(error);
      if (status !== 403 && status !== 404) throw error;
    }
  }

  const created = await comments.create({ owner, repo, issue_number: prNumber, body: fullBody });
  return { mode: 'created', commentId: created.data.id };
}

/**
 * @param {unknown} error
 * @returns {number | undefined} the HTTP status Octokit attaches to a failed request
 */
function httpStatus(error) {
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

/** @param {unknown} body */
function stripHidden(body) {
  return String(body || '')
    .replace(SUMMARY_PATTERN, '')
    .replace(COMMENT_MARKER, '')
    .trim();
}

/**
 * @param {number} status
 * @param {string} repo
 * @param {number} prNumber
 * @param {boolean} authenticated
 */
function githubError(status, repo, prNumber, authenticated) {
  if (status === 404) {
    return `GitHub returned 404 for ${repo}#${prNumber}. The pull request does not exist${
      authenticated ? ', or the token cannot read it.' : ', or the repository is private and no GITHUB_TOKEN is set.'
    }`;
  }
  if (status === 401) return 'GitHub rejected the token in GITHUB_TOKEN (401).';
  if (status === 403 || status === 429) {
    return `GitHub refused the request (${status}), most likely a rate limit.${
      authenticated ? '' : ' Set GITHUB_TOKEN to raise it.'
    }`;
  }
  return `GitHub returned HTTP ${status} while listing comments on ${repo}#${prNumber}.`;
}

/**
 * The fields read from GitHub's "list issue comments" response.
 *
 * @typedef {object} GitHubComment
 * @property {string | null} [body]
 * @property {string} updated_at
 * @property {string} html_url
 */

/**
 * @typedef {object} PrReport
 * @property {boolean} found
 * @property {string} repo
 * @property {number} prNumber
 * @property {string} [commentUrl]
 * @property {string} [updatedAt]
 * @property {'structured' | 'verdict-only'} [detail] verdict-only: the comment predates the embedded summary
 * @property {boolean | null} [passed]
 * @property {number | null} [issueCount]
 * @property {string | null} [baseUrl]
 * @property {Report['routes'] | null} [routes]
 * @property {Report['journeys'] | null} [journeys]
 * @property {string} [markdown] the comment without its hidden blocks
 */

/**
 * Reads the newest PR QA Copilot comment on a pull request.
 * Public repositories work without a token, within GitHub's anonymous rate limit.
 *
 * @param {object} options
 * @param {string} options.repo owner/name
 * @param {number} options.prNumber
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxPages] of 100 comments each
 * @returns {Promise<PrReport>}
 */
async function fetchPrReport({ repo, prNumber, token = '', fetchImpl = fetch, signal, maxPages = 10 }) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'pr-qa-copilot-mcp',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };

  /** @type {GitHubComment | null} */
  let newest = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`;
    const response = await fetchImpl(url, { headers, signal });
    if (!response.ok) throw new Error(githubError(response.status, repo, prNumber, Boolean(token)));
    /** @type {unknown} */
    const comments = await response.json();
    if (!Array.isArray(comments)) throw new Error('GitHub returned an unexpected response body.');
    // An array from this endpoint is a list of comments; the fields read below
    // are all treated as possibly missing or malformed.
    for (const comment of /** @type {GitHubComment[]} */ (comments)) {
      if (!isReportComment(comment.body)) continue;
      if (!newest || Date.parse(comment.updated_at) >= Date.parse(newest.updated_at)) newest = comment;
    }
    if (comments.length < 100) break;
  }

  if (!newest) return { found: false, repo, prNumber };

  const embedded = extractSummary(newest.body);
  const verdict = embedded || parseVerdict(newest.body);
  return {
    found: true,
    repo,
    prNumber,
    commentUrl: newest.html_url,
    updatedAt: newest.updated_at,
    detail: embedded ? 'structured' : 'verdict-only',
    passed: verdict.passed,
    issueCount: verdict.issueCount,
    baseUrl: verdict.baseUrl || null,
    routes: embedded ? embedded.routes : null,
    journeys: embedded ? embedded.journeys : null,
    markdown: stripHidden(newest.body),
  };
}

module.exports = {
  COMMENT_MARKER,
  isReportComment,
  upsertComment,
  embedSummary,
  extractSummary,
  parseVerdict,
  fetchPrReport,
};
