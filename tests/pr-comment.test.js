const test = require('node:test');
const assert = require('node:assert/strict');

const {
  COMMENT_MARKER,
  upsertComment,
  embedSummary,
  extractSummary,
  parseVerdict,
  fetchPrReport,
} = require('../src/pr-comment');

/** @type {import('../src/types').StoredSummary} */
const summary = {
  baseUrl: 'https://app-git-feat--x.vercel.app',
  passed: false,
  issueCount: 2,
  results: [
    {
      path: '/',
      url: 'https://app-git-feat--x.vercel.app/',
      status: 'RUNTIME_ISSUES',
      mismatch: null,
      issues: [{ type: 'console', severity: 'error', message: 'a --> b <!-- c' }],
      screenshot: true,
    },
  ],
  journeys: [
    {
      name: 'Sign in',
      startPath: '/login',
      url: 'https://app-git-feat--x.vercel.app/login',
      status: 'ERROR',
      issues: [],
      stepsCompleted: 1,
      stepCount: 3,
      failedStep: { number: 2, action: 'click', selector: 'button' },
      error: 'locator.click: Timeout 10000ms exceeded.',
      screenshot: true,
      screenshotFile: 'journeys/01-Sign_in.png',
    },
  ],
};

/**
 * @param {number} status
 * @param {unknown} body
 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status });
}

test('embedded summaries survive a round trip and cannot close the HTML comment early', () => {
  const body = embedSummary('## PR QA Copilot', summary);
  const hidden = body.slice('## PR QA Copilot'.length);
  assert.equal(hidden.match(/-->/g)?.length, 1);
  assert.doesNotMatch(hidden.replace(/^\s*<!--/, '').replace(/-->$/, ''), /--|[<>]/);

  const parsed = extractSummary(body);
  assert.ok(parsed);
  assert.equal(parsed.passed, false);
  assert.equal(parsed.issueCount, 2);
  assert.equal(parsed.routes[0].issues[0].message, 'a --> b <!-- c');
  assert.deepEqual(parsed.journeys[0].failedStep, { number: 2, action: 'click', selector: 'button' });
  assert.equal(parsed.journeys[0].screenshotFile, undefined);
});

test('embedSummary leaves the body alone when the summary would not fit', () => {
  /** @type {import('../src/types').StoredSummary} */
  const huge = {
    ...summary,
    results: Array.from({ length: 400 }, (_, index) => ({
      path: `/route-${index}`,
      url: `https://example.com/route-${index}`,
      status: 'RUNTIME_ISSUES',
      mismatch: null,
      screenshot: true,
      issues: Array.from({ length: 10 }, () => ({
        type: /** @type {const} */ ('console'),
        severity: /** @type {const} */ ('error'),
        message: 'x'.repeat(300),
      })),
    })),
  };
  assert.equal(embedSummary('body', huge), 'body');
  assert.equal(embedSummary('y'.repeat(59_990), summary), 'y'.repeat(59_990));
});

test('extractSummary ignores missing or corrupt blocks', () => {
  assert.equal(extractSummary('no block here'), null);
  assert.equal(extractSummary('<!-- pr-qa-copilot:summary:v1 bm90IGpzb24 -->'), null);
});

test('parseVerdict reads comments written before the embedded summary', () => {
  assert.deepEqual(parseVerdict('**No QA issues detected.**\n\nBase URL: `https://example.com`'), {
    passed: true,
    issueCount: 0,
    baseUrl: 'https://example.com',
  });
  assert.deepEqual(parseVerdict('**3 QA issues detected.**'), { passed: false, issueCount: 3, baseUrl: null });
  assert.deepEqual(parseVerdict('**1 QA issue detected.**'), { passed: false, issueCount: 1, baseUrl: null });
  assert.deepEqual(parseVerdict('unrelated'), { passed: null, issueCount: null, baseUrl: null });
});

test('fetchPrReport returns the newest marked comment with structured detail', async () => {
  const requests = [];
  const report = await fetchPrReport({
    repo: 'acme/app',
    prNumber: 7,
    token: 'secret-token',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(200, [
        { body: 'LGTM', updated_at: '2026-01-03T00:00:00Z', html_url: 'https://github.com/c/0' },
        {
          body: `${COMMENT_MARKER}\n**No QA issues detected.**`,
          updated_at: '2026-01-01T00:00:00Z',
          html_url: 'https://github.com/c/1',
        },
        {
          body: embedSummary(`${COMMENT_MARKER}\n**2 QA issues detected.**`, summary),
          updated_at: '2026-01-02T00:00:00Z',
          html_url: 'https://github.com/c/2',
        },
      ]);
    },
  });

  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /repos\/acme\/app\/issues\/7\/comments\?per_page=100&page=1$/);
  assert.equal(requests[0].init.headers.authorization, 'Bearer secret-token');
  assert.equal(report.found, true);
  assert.equal(report.commentUrl, 'https://github.com/c/2');
  assert.equal(report.detail, 'structured');
  assert.equal(report.passed, false);
  assert.equal(report.journeys?.[0].failedStep?.number, 2);
  assert.equal(report.markdown, '**2 QA issues detected.**');
});

test('fetchPrReport degrades to the verdict for older comments and sends no auth header without a token', async () => {
  let headers;
  const report = await fetchPrReport({
    repo: 'acme/app',
    prNumber: 7,
    fetchImpl: async (_url, init) => {
      headers = init?.headers;
      return jsonResponse(200, [
        {
          body: `${COMMENT_MARKER}\n**No QA issues detected.**\nBase URL: \`https://p.example\``,
          updated_at: '2026-01-01T00:00:00Z',
          html_url: 'https://github.com/c/1',
        },
      ]);
    },
  });

  assert.ok(headers);
  assert.equal('authorization' in headers, false);
  assert.equal(report.detail, 'verdict-only');
  assert.equal(report.passed, true);
  assert.equal(report.baseUrl, 'https://p.example');
  assert.equal(report.routes, null);
});

test('fetchPrReport reports a missing comment and explains GitHub failures', async () => {
  const none = await fetchPrReport({
    repo: 'acme/app',
    prNumber: 7,
    fetchImpl: async () => jsonResponse(200, []),
  });
  assert.deepEqual(none, { found: false, repo: 'acme/app', prNumber: 7 });

  await assert.rejects(
    fetchPrReport({ repo: 'acme/app', prNumber: 7, fetchImpl: async () => jsonResponse(404, {}) }),
    /private and no GITHUB_TOKEN is set/,
  );
  await assert.rejects(
    fetchPrReport({ repo: 'acme/app', prNumber: 7, token: 't', fetchImpl: async () => jsonResponse(403, {}) }),
    /rate limit/,
  );
});

/**
 * A stand-in for the comments API.
 *
 * @param {import('../src/types').IssueComment[]} existing
 * @param {{ uneditable?: number[] }} [options] comment ids whose update is refused with 403
 */
function fakeComments(existing, { uneditable = [] } = {}) {
  /** @type {[string, unknown][]} */
  const calls = [];
  /** @type {import('../src/types').CommentsClient} */
  const client = {
    list: async ({ issue_number }) => {
      calls.push(['list', issue_number]);
      return existing;
    },
    update: async ({ comment_id }) => {
      calls.push(['update', comment_id]);
      if (uneditable.includes(comment_id)) {
        throw Object.assign(new Error('Resource not accessible'), { status: 403 });
      }
    },
    create: async ({ body }) => {
      calls.push(['create', body.split('\n')[0]]);
      return { data: { id: 999 } };
    },
  };
  return { client, calls };
}

const target = { owner: 'acme', repo: 'app', prNumber: 7, body: 'report' };

test('upsertComment creates the comment when the pull request has none', async () => {
  const comments = fakeComments([{ id: 1, body: 'LGTM', user: { type: 'User' } }]);
  assert.deepEqual(await upsertComment({ comments: comments.client, ...target }), { mode: 'created', commentId: 999 });
  assert.deepEqual(comments.calls, [['list', 7], ['create', COMMENT_MARKER]]);
});

test('upsertComment updates its comment whoever the token belongs to', async () => {
  // The bug: only author type "Bot" matched, so a personal access token (type
  // "User") never found its own comment and posted a new one on every run.
  for (const type of ['Bot', 'User', 'Organization']) {
    const comments = fakeComments([
      { id: 1, body: 'LGTM', user: { type: 'User' } },
      { id: 2, body: `${COMMENT_MARKER}\n## PR QA Copilot`, user: { type } },
    ]);
    assert.deepEqual(await upsertComment({ comments: comments.client, ...target }), { mode: 'updated', commentId: 2 });
    assert.deepEqual(comments.calls, [['list', 7], ['update', 2]], `author type ${type}`);
  }
});

test('upsertComment recognises comments written by every earlier release', async () => {
  // v0.1.0 through v0.5.2 wrote the marker, a newline, then the heading, with
  // no embedded summary.
  const comments = fakeComments([
    { id: 5, body: '<!-- pr-qa-copilot -->\n## PR QA Copilot\n\n**No QA issues detected.**', user: { type: 'Bot' } },
  ]);
  assert.equal((await upsertComment({ comments: comments.client, ...target })).mode, 'updated');
});

test('upsertComment updates the newest report when earlier runs left duplicates', async () => {
  const comments = fakeComments([
    { id: 2, body: `${COMMENT_MARKER}\nfirst`, user: { type: 'Bot' } },
    { id: 3, body: `${COMMENT_MARKER}\nsecond`, user: { type: 'User' } },
    { id: 4, body: `${COMMENT_MARKER}\nthird`, user: { type: 'User' } },
  ]);
  assert.deepEqual(await upsertComment({ comments: comments.client, ...target }), { mode: 'updated', commentId: 4 });
});

test('upsertComment ignores a comment that only quotes the marker', async () => {
  const comments = fakeComments([
    { id: 2, body: `Why does the bot comment start with \`${COMMENT_MARKER}\`?`, user: { type: 'User' } },
  ]);
  assert.equal((await upsertComment({ comments: comments.client, ...target })).mode, 'created');
});

test('upsertComment falls back when the token may not edit the comment it found', async () => {
  const older = { id: 2, body: `${COMMENT_MARKER}\nours`, user: { type: 'Bot' } };
  const newer = { id: 3, body: `${COMMENT_MARKER}\nsomeone else's token`, user: { type: 'User' } };

  const one = fakeComments([older, newer], { uneditable: [3] });
  assert.deepEqual(await upsertComment({ comments: one.client, ...target }), { mode: 'updated', commentId: 2 });
  assert.deepEqual(one.calls, [['list', 7], ['update', 3], ['update', 2]]);

  const none = fakeComments([older, newer], { uneditable: [2, 3] });
  assert.deepEqual(await upsertComment({ comments: none.client, ...target }), { mode: 'created', commentId: 999 });
});

test('upsertComment does not hide failures that are not about permissions', async () => {
  const comments = fakeComments([{ id: 2, body: `${COMMENT_MARKER}\nours`, user: { type: 'Bot' } }]);
  comments.client.update = async () => {
    throw Object.assign(new Error('Server Error'), { status: 500 });
  };
  await assert.rejects(upsertComment({ comments: comments.client, ...target }), /Server Error/);
});
