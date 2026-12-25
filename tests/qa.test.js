const test = require('node:test');
const assert = require('node:assert/strict');

const { clampConcurrency, countIssues, targetUrl, DEFAULT_CONCURRENCY, MAX_CONCURRENCY } = require('../src/qa');

test('clampConcurrency keeps a sane number and falls back to the default for anything else', () => {
  assert.equal(clampConcurrency('1'), 1);
  assert.equal(clampConcurrency(4), 4);
  assert.equal(clampConcurrency('2.9'), 2);
  assert.equal(clampConcurrency('0'), 1);
  assert.equal(clampConcurrency('-5'), 1);
  assert.equal(clampConcurrency('500'), MAX_CONCURRENCY);
  for (const unset of ['', '  ', undefined, null, 'many', Number.NaN]) {
    assert.equal(clampConcurrency(unset), DEFAULT_CONCURRENCY);
  }
});

test('countIssues counts each runtime issue and each outright error once', () => {
  const issue = { type: /** @type {const} */ ('console'), severity: /** @type {const} */ ('error'), message: 'x' };
  assert.equal(countIssues({}), 0);
  assert.equal(
    countIssues({
      results: [
        { status: 'PASSED', issues: [] },
        { status: 'RUNTIME_ISSUES', issues: [issue, issue] },
        { status: 'ERROR', issues: [issue] },
        // Reported, not counted.
        { status: 'VISUAL_DIFF', issues: [] },
      ],
      journeys: [{ status: 'ERROR', issues: [] }],
    }),
    5,
  );
});

test('targetUrl appends the path to the base URL, keeping any sub-path', () => {
  assert.equal(targetUrl('https://preview.example', '/login'), 'https://preview.example/login');
  assert.equal(targetUrl('https://preview.example/', '/'), 'https://preview.example/');
  assert.equal(targetUrl('https://user.github.io/repo', '/login'), 'https://user.github.io/repo/login');
  assert.equal(targetUrl('https://user.github.io/repo/', '/login?next=%2F#form'), 'https://user.github.io/repo/login?next=%2F#form');
  assert.equal(targetUrl('https://user.github.io/repo', '/'), 'https://user.github.io/repo/');
});
