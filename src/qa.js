/**
 * The QA engine: drives Chromium over routes and journeys and writes the
 * evidence to disk. Nothing in here knows about GitHub Actions or MCP; both
 * entry points (src/run.js and src/mcp/server.js) call runQA.
 */

const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const pixelmatch = require('pixelmatch');
const { PNG } = require('pngjs');

const { safeFileStem, parseJourneyConfig, resolveJourneyValue } = require('./lib');
const { renderGalleryHtml } = require('./gallery');
const { attachScopedRequestHeaders, assertNoVercelProtectionRedirect } = require('./request-headers');

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function readPng(filePath) {
  const buf = await fsp.readFile(filePath);
  return PNG.sync.read(buf);
}

async function writePng(filePath, png) {
  const buf = PNG.sync.write(png);
  await fsp.writeFile(filePath, buf);
}

function buildRunUrl(owner, repo) {
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId) return null;
  return `https://github.com/${owner}/${repo}/actions/runs/${runId}`;
}

function matchesPattern(value, patterns) {
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern, 'i').test(value);
    } catch {
      return value.toLowerCase().includes(pattern.toLowerCase());
    }
  });
}

function sameOrigin(candidate, baseUrl) {
  try {
    return new URL(candidate).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}
// Playwright colours its call logs for terminals. The message ends up in a PR
// comment and in JSON, so the escape codes go.
const ANSI = /\u001b\[[0-9;]*m/g;

function safeErrorMessage(error) {
  return (error instanceof Error ? error.message : String(error))
    .replace(ANSI, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function attachRuntimeIssueCollector({ page, issues, baseUrl, ignoreConsolePatterns }) {
  const onConsole = (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // Chromium mirrors HTTP failures to the console; the response handler below
    // records the useful status and URL without adding a duplicate issue.
    if (text.startsWith('Failed to load resource: the server responded with a status of')) {
      return;
    }
    if (!matchesPattern(text, ignoreConsolePatterns)) {
      issues.push({ type: 'console', severity: 'error', message: text.slice(0, 500) });
    }
  };
  const onPageError = (error) => {
    issues.push({
      type: 'page',
      severity: 'error',
      message: safeErrorMessage(error),
    });
  };
  const onResponse = (response) => {
    const request = response.request();
    const resourceType = request.resourceType();
    if (
      response.status() >= 400 &&
      ['document', 'fetch', 'xhr'].includes(resourceType) &&
      sameOrigin(response.url(), baseUrl)
    ) {
      issues.push({
        type: 'http',
        severity: 'error',
        message: `${response.status()} ${response.url()}`.slice(0, 500),
      });
    }
  };
  const onRequestFailed = (request) => {
    if (
      ['document', 'fetch', 'xhr'].includes(request.resourceType()) &&
      sameOrigin(request.url(), baseUrl)
    ) {
      issues.push({
        type: 'network',
        severity: 'error',
        message: `${request.failure()?.errorText || 'request failed'} ${request.url()}`.slice(0, 500),
      });
    }
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  return () => {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    page.off('response', onResponse);
    page.off('requestfailed', onRequestFailed);
  };
}

async function loadJourneys({ workspace, journeyFile, rootLabel = 'GITHUB_WORKSPACE' }) {
  if (!journeyFile) return [];
  const resolved = path.resolve(workspace, journeyFile);
  const relative = path.relative(workspace, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`journey_file must resolve inside ${rootLabel}.`);
  }

  let raw;
  try {
    raw = await fsp.readFile(resolved, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Journey file not found: ${journeyFile}`);
    }
    throw error;
  }
  return parseJourneyConfig(raw);
}

async function runJourneyStep(page, step, environment = process.env) {
  const value = () => resolveJourneyValue(step.value, environment);
  const timeout = step.timeoutMs || 10_000;
  const locator = () => page.locator(step.selector).first();

  switch (step.action) {
    case 'click':
      await locator().click({ timeout });
      return;
    case 'fill':
      await locator().fill(value(), { timeout });
      return;
    case 'check':
      await locator().check({ timeout });
      return;
    case 'select':
      await locator().selectOption(value(), { timeout });
      return;
    case 'press':
      await locator().press(value(), { timeout });
      return;
    case 'waitFor':
      await locator().waitFor({ state: 'visible', timeout });
      return;
    case 'expectText': {
      const expected = value();
      try {
        await page
          .locator(step.selector)
          .filter({ hasText: expected })
          .first()
          .waitFor({ state: 'visible', timeout });
      } catch {
        throw new Error(`Expected text was not found in selector "${step.selector}".`);
      }
      return;
    }
    case 'expectUrl': {
      const expected = value();
      await page.waitForURL(
        (url) => `${url.pathname}${url.search}${url.hash}` === expected,
        { timeout },
      );
      return;
    }
    default:
      throw new Error(`Unsupported journey action: ${step.action}`);
  }
}
function compareToBaseline({ baseline, shot }) {
  const width = Math.min(baseline.width, shot.width);
  const height = Math.min(baseline.height, shot.height);

  // Crop both images to their common size. Pages that change height will
  // under-report; normalizing layout is the real fix.
  const a = new PNG({ width, height });
  const b = new PNG({ width, height });
  PNG.bitblt(baseline, a, 0, 0, width, height, 0, 0);
  PNG.bitblt(shot, b, 0, 0, width, height, 0, 0);

  const diff = new PNG({ width, height });
  const diffPixels = pixelmatch(a.data, b.data, diff.data, width, height, { threshold: 0.12 });
  return { mismatch: diffPixels / (width * height), diff };
}

/**
 * One issue per runtime problem, plus one for each route or journey that
 * errored outright. A visual diff alone is reported but not counted.
 */
function countIssues({ results = [], journeys = [] }) {
  const count = (entries) =>
    entries.reduce(
      (total, entry) => total + (entry.issues?.length || 0) + (entry.status === 'ERROR' ? 1 : 0),
      0,
    );
  return count(results) + count(journeys);
}

/**
 * @param {object} options
 * @param {string} options.baseUrl
 * @param {string[]} options.paths
 * @param {object[]} options.journeys parsed with parseJourneyConfig
 * @param {{width:number,height:number}} options.viewport
 * @param {string} options.outDir where screenshots, summary.json and index.html go
 * @param {string} [options.baselineDir] committed baseline PNGs, used when enableDiffs is set
 * @param {Record<string,string|undefined>} [options.journeyEnv] variables `${NAME}` placeholders may read
 * @param {AbortSignal} [options.signal] closes the browser and returns what finished
 * @param {(progress:{completed:number,total:number,label:string})=>void} [options.onProgress]
 * @param {() => Promise<import('playwright').Browser>} [options.launch]
 */
async function runQA({
  baseUrl,
  paths = [],
  journeys = [],
  viewport,
  outDir,
  baselineDir = null,
  enableDiffs = false,
  waitAfterLoadMs = 750,
  ignoreConsolePatterns = [],
  requestHeaders = {},
  journeyEnv = process.env,
  signal,
  onProgress = () => {},
  launch = () => require('playwright').chromium.launch(),
}) {
  const screenshotsDir = path.join(outDir, 'screenshots');
  const diffsDir = path.join(outDir, 'diffs');
  const journeysDir = path.join(outDir, 'journeys');
  const startedAt = new Date();

  await ensureDir(screenshotsDir);
  await ensureDir(diffsDir);
  await ensureDir(journeysDir);

  const results = [];
  const journeyResults = [];
  const total = paths.length + journeys.length;
  const aborted = () => Boolean(signal?.aborted);
  const report = (label) =>
    onProgress({ completed: results.length + journeyResults.length, total, label });

  signal?.throwIfAborted();
  const browser = await launch();
  // Closing the browser is the one cancellation Playwright always honours:
  // every pending navigation, wait and click rejects immediately.
  const onAbort = () => {
    browser.close().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (aborted()) return await finish();
    const page = await browser.newPage({ viewport });
    await attachScopedRequestHeaders({ page, baseUrl, requestHeaders });

    for (const p of paths) {
      if (aborted()) break;
      const url = baseUrl.replace(/\/$/, '') + p;
      const stem = safeFileStem(p);
      const shotPath = path.join(screenshotsDir, `${stem}.png`);
      const diffPath = path.join(diffsDir, `${stem}.png`);
      const baselinePath = baselineDir ? path.join(baselineDir, `${stem}.png`) : null;

      const issues = [];
      const detachRuntimeIssues = attachRuntimeIssueCollector({
        page,
        issues,
        baseUrl,
        ignoreConsolePatterns,
      });

      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
        assertNoVercelProtectionRedirect(page.url(), baseUrl);
        await page.waitForTimeout(waitAfterLoadMs);
        await page.screenshot({ path: shotPath, fullPage: true });

        let mismatch = null;
        if (enableDiffs && baselinePath && fs.existsSync(baselinePath)) {
          const compared = compareToBaseline({
            baseline: await readPng(baselinePath),
            shot: await readPng(shotPath),
          });
          mismatch = compared.mismatch;
          await writePng(diffPath, compared.diff);
        }

        const status = issues.length
          ? 'RUNTIME_ISSUES'
          : typeof mismatch === 'number' && mismatch > 0
            ? 'VISUAL_DIFF'
            : 'PASSED';
        results.push({ path: p, url, status, mismatch, issues, screenshot: true });
      } catch (e) {
        if (aborted()) break;
        results.push({
          path: p,
          url,
          status: 'ERROR',
          mismatch: null,
          issues,
          screenshot: false,
          error: safeErrorMessage(e),
        });
      } finally {
        detachRuntimeIssues();
      }
      report(p);
    }

    for (const [index, journey] of journeys.entries()) {
      if (aborted()) break;
      const journeyPage = await browser.newPage({ viewport });
      await attachScopedRequestHeaders({ page: journeyPage, baseUrl, requestHeaders });
      const issues = [];
      const stem = `${String(index + 1).padStart(2, '0')}-${safeFileStem(journey.name)}`;
      const screenshotPath = path.join(journeysDir, `${stem}.png`);
      let stepsCompleted = 0;
      let reachedSteps = false;
      let screenshot = false;
      const detachRuntimeIssues = attachRuntimeIssueCollector({
        page: journeyPage,
        issues,
        baseUrl,
        ignoreConsolePatterns,
      });

      try {
        const startUrl = new URL(journey.startPath, baseUrl).toString();
        await journeyPage.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await journeyPage.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
        assertNoVercelProtectionRedirect(journeyPage.url(), baseUrl);
        await journeyPage.waitForTimeout(waitAfterLoadMs);
        reachedSteps = true;

        for (const step of journey.steps) {
          await runJourneyStep(journeyPage, step, journeyEnv);
          stepsCompleted += 1;
        }

        await journeyPage.waitForTimeout(waitAfterLoadMs);
        await journeyPage.screenshot({ path: screenshotPath, fullPage: true });
        screenshot = true;
        journeyResults.push({
          name: journey.name,
          startPath: journey.startPath,
          url: journeyPage.url(),
          status: issues.length ? 'RUNTIME_ISSUES' : 'PASSED',
          issues,
          stepsCompleted,
          stepCount: journey.steps.length,
          screenshot,
          screenshotFile: `journeys/${stem}.png`,
        });
      } catch (error) {
        if (aborted()) break;
        await journeyPage
          .screenshot({ path: screenshotPath, fullPage: true })
          .then(() => {
            screenshot = true;
          })
          .catch(() => {});
        // stepsCompleted is also the zero-based index of the step that threw.
        // failedStep stays null when the start navigation itself failed.
        const failed = reachedSteps ? journey.steps[stepsCompleted] : null;
        journeyResults.push({
          name: journey.name,
          startPath: journey.startPath,
          url: journeyPage.url(),
          status: 'ERROR',
          issues,
          stepsCompleted,
          stepCount: journey.steps.length,
          failedStep: failed
            ? {
                number: stepsCompleted + 1,
                action: failed.action,
                ...(failed.selector ? { selector: failed.selector } : {}),
              }
            : null,
          screenshot,
          screenshotFile: screenshot ? `journeys/${stem}.png` : null,
          error: safeErrorMessage(error),
        });
      } finally {
        detachRuntimeIssues();
        await journeyPage.close().catch(() => {});
      }
      report(journey.name);
    }

    return await finish();
  } catch (error) {
    // A browser closed by the abort handler surfaces here as a Playwright
    // "target closed" error; that is a cancellation, not a failure.
    if (aborted()) return await finish();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await browser.close().catch(() => {});
  }

  async function finish() {
    const issueCount = countIssues({ results, journeys: journeyResults });
    const summary = {
      baseUrl,
      viewport,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      passed: issueCount === 0 && !aborted(),
      issueCount,
      ...(aborted() ? { aborted: true } : {}),
      results,
      journeys: journeyResults,
    };

    await fsp.writeFile(
      path.join(outDir, 'index.html'),
      renderGalleryHtml({ baseUrl, results, journeyResults }),
      'utf8',
    );
    await fsp.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

    return { outDir, results, journeys: journeyResults, summary };
  }
}

module.exports = {
  runQA,
  runJourneyStep,
  loadJourneys,
  countIssues,
  attachRuntimeIssueCollector,
};
