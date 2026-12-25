// Drives real Chromium against tests/fixtures/site.js.
// Needs `npx playwright install chromium`.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');

const { runQA } = require('../../src/qa');
const { parseJourneyConfig } = require('../../src/lib');
const { startFixtureSite } = require('../fixtures/site');

let site;
let outRoot;

test.before(async () => {
  site = await startFixtureSite();
  outRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pr-qa-engine-'));
});

test.after(async () => {
  await site.close();
  await fsp.rm(outRoot, { recursive: true, force: true });
});

const run = (name, options) =>
  runQA({
    baseUrl: site.url,
    viewport: { width: 800, height: 600 },
    outDir: path.join(outRoot, name),
    waitAfterLoadMs: 50,
    ...options,
  });

test('a healthy route and a completed journey pass and leave evidence on disk', async () => {
  const progress = [];
  const { summary, outDir } = await run('healthy', {
    paths: ['/'],
    journeys: parseJourneyConfig({
      journeys: [
        {
          name: 'Sign in',
          startPath: '/login',
          steps: [
            { action: 'fill', selector: '#email', value: '${QA_EMAIL}' },
            { action: 'click', selector: 'button[type=submit]' },
            { action: 'expectUrl', value: '/account?user=qa%40example.com' },
            { action: 'expectText', selector: '#who', value: 'Signed in as qa@example.com' },
          ],
        },
      ],
    }),
    journeyEnv: { QA_EMAIL: 'qa@example.com' },
    onProgress: (update) => progress.push(update),
  });

  assert.equal(summary.passed, true);
  assert.equal(summary.issueCount, 0);
  assert.equal(summary.results[0].status, 'PASSED');
  assert.deepEqual(
    { status: summary.journeys[0].status, steps: summary.journeys[0].stepsCompleted },
    { status: 'PASSED', steps: 4 },
  );
  assert.deepEqual(progress, [
    { completed: 1, total: 2, label: '/' },
    { completed: 2, total: 2, label: 'Sign in' },
  ]);

  for (const file of ['screenshots/home.png', 'journeys/01-Sign_in.png', 'index.html', 'summary.json']) {
    assert.ok(fs.statSync(path.join(outDir, file)).size > 0, `${file} should exist`);
  }
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(outDir, 'summary.json'), 'utf8')), summary);
});

test('a base URL with a sub-path resolves routes and journey start paths the same way', async () => {
  // A GitHub Pages project site: everything lives under /repo, the origin root is a 404.
  const pages = await startFixtureSite({ basePath: '/repo' });
  try {
    for (const baseUrl of [pages.url, `${pages.url}/`]) {
      const { summary } = await run(`sub-path${baseUrl.endsWith('/') ? '-slash' : ''}`, {
        baseUrl,
        paths: ['/', '/login'],
        journeys: parseJourneyConfig({
          journeys: [
            {
              name: 'Sign in',
              startPath: '/login',
              steps: [
                { action: 'fill', selector: '#email', value: 'qa@example.com' },
                { action: 'click', selector: 'button[type=submit]' },
                { action: 'expectText', selector: '#who', value: 'Signed in as qa@example.com' },
              ],
            },
          ],
        }),
      });

      assert.deepEqual(
        summary.results.map((result) => [result.url, result.status]),
        [
          [`${pages.url}/`, 'PASSED'],
          [`${pages.url}/login`, 'PASSED'],
        ],
      );
      const [journey] = summary.journeys;
      assert.equal(journey.error, undefined);
      assert.deepEqual(
        { status: journey.status, steps: journey.stepsCompleted },
        { status: 'PASSED', steps: 3 },
      );
    }
  } finally {
    await pages.close();
  }
});

test('a broken page reports its console error, uncaught exception, and failed API call', async () => {
  const { summary } = await run('broken', { paths: ['/broken', '/missing'] });
  const [broken, missing] = summary.results;

  assert.equal(broken.status, 'RUNTIME_ISSUES');
  assert.deepEqual(
    broken.issues.map((issue) => `${issue.type}: ${issue.message}`).sort(),
    [
      'console: checkout widget failed to mount',
      `http: 500 ${site.url}/api/cart`,
      'page: cart total is undefined',
    ],
  );
  assert.equal(missing.status, 'RUNTIME_ISSUES');
  assert.deepEqual(missing.issues.map((issue) => issue.message), [`404 ${site.url}/missing`]);
  assert.equal(summary.passed, false);
  assert.equal(summary.issueCount, 4);
});

test('ignore_console_patterns silences only matching console errors', async () => {
  const { summary } = await run('ignored', {
    paths: ['/broken'],
    ignoreConsolePatterns: ['widget failed'],
  });
  assert.deepEqual(summary.results[0].issues.map((issue) => issue.type).sort(), ['http', 'page']);
});

test('a journey that cannot finish names the failing step and still captures a screenshot', async () => {
  const { summary, outDir } = await run('stuck', {
    journeys: parseJourneyConfig({
      journeys: [
        {
          name: 'Reach billing',
          startPath: '/',
          steps: [
            { action: 'click', selector: 'a[href="/login"]' },
            { action: 'click', selector: '#does-not-exist', timeoutMs: 1000 },
            { action: 'expectUrl', value: '/billing' },
          ],
        },
      ],
    }),
  });
  const [journey] = summary.journeys;

  assert.equal(journey.status, 'ERROR');
  assert.equal(journey.stepsCompleted, 1);
  assert.deepEqual(journey.failedStep, { number: 2, action: 'click', selector: '#does-not-exist' });
  assert.ok(journey.error && journey.screenshotFile);
  assert.match(journey.error, /Timeout 1000ms exceeded/);
  assert.equal(journey.error.includes('\u001b'), false, 'no terminal colour codes');
  assert.equal(journey.url, `${site.url}/login`);
  assert.ok(fs.statSync(path.join(outDir, journey.screenshotFile)).size > 0);
  assert.equal(summary.issueCount, 1);
});

test('aborting mid-run closes the browser promptly and keeps what finished', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const { summary } = await run('aborted', {
    paths: ['/', '/slow', '/login'],
    concurrency: 1,
    signal: controller.signal,
    onProgress: () => setTimeout(() => controller.abort(), 200),
  });

  assert.ok(Date.now() - started < 10_000, 'should not wait out the 45s navigation timeout');
  assert.equal(summary.aborted, true);
  assert.equal(summary.passed, false);
  assert.deepEqual(summary.results.map((result) => result.path), ['/']);
});

test('routes run concurrently but are reported in the order they were given', async () => {
  const progress = [];
  const paths = ['/?delay=700', '/login', '/account', '/broken'];
  const { summary } = await run('pooled', {
    paths,
    concurrency: 3,
    onProgress: (update) => progress.push(update),
  });

  assert.deepEqual(summary.results.map((result) => result.path), paths);
  assert.deepEqual(summary.results.map((result) => result.status), ['PASSED', 'PASSED', 'PASSED', 'RUNTIME_ISSUES']);
  // The slow first route finishes after routes that started later, which is
  // only possible if they overlapped.
  assert.notEqual(progress[0].label, '/?delay=700');
  assert.deepEqual(progress.map((update) => update.completed), [1, 2, 3, 4]);
  assert.deepEqual(progress.map((update) => update.label).sort(), [...paths].sort());
});

test('every route gets a clean browser context, at any concurrency', async () => {
  // /visits logs a console error if it finds a cookie or localStorage entry
  // left by an earlier load.
  const paths = ['/visits', '/visits?again=1', '/visits?again=2', '/visits?again=3'];
  for (const concurrency of [1, 3]) {
    const { summary } = await run(`isolated-${concurrency}`, { paths, concurrency });
    assert.deepEqual(
      summary.results.map((result) => [result.status, result.issues.length]),
      paths.map(() => ['PASSED', 0]),
      `concurrency ${concurrency}`,
    );
  }
});

test('aborting a concurrent run keeps the routes that finished, in order', async () => {
  const controller = new AbortController();
  let finished = 0;
  const { summary } = await run('aborted-pool', {
    paths: ['/slow', '/', '/login'],
    concurrency: 2,
    signal: controller.signal,
    onProgress: () => {
      finished += 1;
      if (finished === 2) controller.abort();
    },
  });

  assert.equal(summary.aborted, true);
  assert.deepEqual(summary.results.map((result) => result.path), ['/', '/login']);
});

test('with diffs enabled a route is compared to its committed baseline', async () => {
  // The baselines are what the engine itself captured: / as it is, and /login
  // filed under the name of /account so that route no longer matches.
  const first = await run('baseline-capture', { paths: ['/', '/login', '/account'] });
  const baselineDir = path.join(outRoot, 'baselines');
  await fsp.mkdir(baselineDir);
  const shots = path.join(first.outDir, 'screenshots');
  await fsp.copyFile(path.join(shots, 'home.png'), path.join(baselineDir, 'home.png'));
  await fsp.copyFile(path.join(shots, 'login.png'), path.join(baselineDir, 'account.png'));

  const { summary, outDir } = await run('compared', {
    paths: ['/', '/account', '/login'],
    baselineDir,
    enableDiffs: true,
  });
  const [home, account, login] = summary.results;

  assert.deepEqual({ status: home.status, mismatch: home.mismatch }, { status: 'PASSED', mismatch: 0 });
  assert.equal(account.status, 'VISUAL_DIFF');
  const differing = account.mismatch ?? 0;
  assert.ok(differing > 0 && differing < 0.2, `a few lines of text differ, got ${account.mismatch}`);
  assert.ok(fs.statSync(path.join(outDir, 'diffs', 'account.png')).size > 0);
  assert.deepEqual({ status: login.status, mismatch: login.mismatch }, { status: 'PASSED', mismatch: null }, 'no baseline, no comparison');
  assert.equal(summary.passed, true, 'a visual diff is reported, not counted as an issue');

  const withoutLicense = await run('not-compared', { paths: ['/account'], baselineDir });
  assert.equal(withoutLicense.summary.results[0].mismatch, null, 'baselines are ignored unless diffs are enabled');
});
