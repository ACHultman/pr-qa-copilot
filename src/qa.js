/**
 * The QA engine: drives Chromium over routes and journeys and writes the
 * evidence to disk. Nothing in here knows about GitHub Actions or MCP; both
 * entry points (src/run.js and src/mcp/server.js) call runQA.
 */

const path = require('path');
const fsp = require('fs/promises');
const { PNG } = require('pngjs');

const { safeFileStem, parseJourneyConfig, resolveJourneyValue } = require('./lib');
const { mapPool } = require('./pool');
const { renderGalleryHtml } = require('./gallery');
const { attachScopedRequestHeaders, assertNoVercelProtectionRedirect } = require('./request-headers');

/**
 * @typedef {import('playwright').Browser} Browser
 * @typedef {import('playwright').Page} Page
 * @typedef {import('./types').Issue} Issue
 * @typedef {import('./types').Journey} Journey
 * @typedef {import('./types').JourneyStep} JourneyStep
 * @typedef {import('./types').JourneyResult} JourneyResult
 * @typedef {import('./types').RouteResult} RouteResult
 * @typedef {import('./types').Environment} Environment
 * @typedef {import('./types').QAOptions} QAOptions
 * @typedef {import('./types').QARun} QARun
 */

/**
 * Routes loaded at once unless the caller says otherwise. Each one is a
 * separate browser context in the same Chromium, so the cost is memory and
 * load on the preview rather than CPU. Three finishes eight routes in about
 * 40% of the serial time (see scripts/bench.js) and is still gentle on a
 * hobby-tier preview.
 */
const DEFAULT_CONCURRENCY = 3;
const MAX_CONCURRENCY = 8;

const NAVIGATION_TIMEOUT_MS = 45_000;
const NETWORK_IDLE_TIMEOUT_MS = 8_000;
const DEFAULT_STEP_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_CHARS = 500;

/**
 * @param {unknown} value a number or numeric string; anything else means the default
 */
function clampConcurrency(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_CONCURRENCY;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(parsed)));
}

/** @param {string} filePath */
async function fileExists(filePath) {
  return fsp.access(filePath).then(
    () => true,
    () => false,
  );
}

/** @param {string} filePath */
async function readPng(filePath) {
  return PNG.sync.read(await fsp.readFile(filePath));
}

/**
 * @param {string} filePath
 * @param {PNG} png
 */
async function writePng(filePath, png) {
  await fsp.writeFile(filePath, PNG.sync.write(png));
}

/**
 * @param {string} value
 * @param {readonly string[]} patterns each tried as a case-insensitive regex, then as plain text
 */
function matchesPattern(value, patterns) {
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern, 'i').test(value);
    } catch {
      return value.toLowerCase().includes(pattern.toLowerCase());
    }
  });
}

/**
 * @param {string} candidate
 * @param {string} baseUrl
 */
function sameOrigin(candidate, baseUrl) {
  try {
    return new URL(candidate).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

// Playwright colours its call logs for terminals. The message ends up in a PR
// comment and in JSON, so the escape codes go.
// eslint-disable-next-line no-control-regex -- matching the escape character is the point
const ANSI = /\u001b\[[0-9;]*m/g;

/** @param {unknown} error */
function safeErrorMessage(error) {
  return (error instanceof Error ? error.message : String(error))
    .replace(ANSI, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MESSAGE_CHARS);
}

const REPORTED_RESOURCE_TYPES = ['document', 'fetch', 'xhr'];

/**
 * Records console errors, uncaught exceptions, and failed same-origin
 * document and API requests into `issues` until the returned function is
 * called.
 *
 * @param {object} options
 * @param {Page} options.page
 * @param {Issue[]} options.issues appended to in place
 * @param {string} options.baseUrl
 * @param {readonly string[]} options.ignoreConsolePatterns
 * @returns {() => void} detaches the listeners
 */
function attachRuntimeIssueCollector({ page, issues, baseUrl, ignoreConsolePatterns }) {
  /** @param {import('playwright').ConsoleMessage} message */
  const onConsole = (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // Chromium mirrors HTTP failures to the console; the response handler below
    // records the useful status and URL without adding a duplicate issue.
    if (text.startsWith('Failed to load resource: the server responded with a status of')) {
      return;
    }
    if (!matchesPattern(text, ignoreConsolePatterns)) {
      issues.push({ type: 'console', severity: 'error', message: text.slice(0, MAX_MESSAGE_CHARS) });
    }
  };
  /** @param {Error} error */
  const onPageError = (error) => {
    issues.push({ type: 'page', severity: 'error', message: safeErrorMessage(error) });
  };
  /** @param {import('playwright').Response} response */
  const onResponse = (response) => {
    if (
      response.status() >= 400 &&
      REPORTED_RESOURCE_TYPES.includes(response.request().resourceType()) &&
      sameOrigin(response.url(), baseUrl)
    ) {
      issues.push({
        type: 'http',
        severity: 'error',
        message: `${response.status()} ${response.url()}`.slice(0, MAX_MESSAGE_CHARS),
      });
    }
  };
  /** @param {import('playwright').Request} request */
  const onRequestFailed = (request) => {
    if (REPORTED_RESOURCE_TYPES.includes(request.resourceType()) && sameOrigin(request.url(), baseUrl)) {
      issues.push({
        type: 'network',
        severity: 'error',
        message: `${request.failure()?.errorText || 'request failed'} ${request.url()}`.slice(0, MAX_MESSAGE_CHARS),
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

/**
 * Reads and validates a journey file, refusing paths that leave `workspace`.
 *
 * @param {object} options
 * @param {string} options.workspace
 * @param {string} options.journeyFile relative to workspace; empty means no journeys
 * @param {string} [options.rootLabel] how the workspace is named in the error message
 * @returns {Promise<Journey[]>}
 */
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
    if (isNodeError(error) && error.code === 'ENOENT') {
      throw new Error(`Journey file not found: ${journeyFile}`, { cause: error });
    }
    throw error;
  }
  return parseJourneyConfig(raw);
}

/**
 * @param {unknown} error
 * @returns {error is NodeJS.ErrnoException}
 */
function isNodeError(error) {
  return error instanceof Error && 'code' in error;
}

/**
 * parseJourneyConfig guarantees the selector and value each action needs, but
 * the step type cannot say which action has which, so this states it once.
 *
 * @param {JourneyStep} step
 * @param {'selector' | 'value'} field
 */
function required(step, field) {
  const value = step[field];
  if (value === undefined) throw new Error(`Journey action ${step.action} needs a ${field}.`);
  return value;
}

/**
 * @param {Pick<Page, 'locator' | 'waitForURL'>} page
 * @param {JourneyStep} step
 * @param {Environment} [environment]
 */
async function runJourneyStep(page, step, environment = process.env) {
  const value = () => resolveJourneyValue(required(step, 'value'), environment);
  const timeout = step.timeoutMs || DEFAULT_STEP_TIMEOUT_MS;
  const locator = () => page.locator(required(step, 'selector')).first();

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
      const selector = required(step, 'selector');
      try {
        await page.locator(selector).filter({ hasText: value() }).first().waitFor({ state: 'visible', timeout });
      } catch (error) {
        throw new Error(`Expected text was not found in selector "${selector}".`, { cause: error });
      }
      return;
    }
    case 'expectUrl': {
      const expected = value();
      await page.waitForURL((url) => `${url.pathname}${url.search}${url.hash}` === expected, { timeout });
      return;
    }
    default:
      // Unreachable for a parsed journey; here for callers that skipped parsing.
      throw new Error(`Unsupported journey action: ${/** @type {JourneyStep} */ (step).action}`);
  }
}

/**
 * pixelmatch has been an ES module since version 6. `import()` loads it from
 * CommonJS on every Node this package supports; `require()` of an ES module
 * needs Node 20.19 or later. Loaded once, on the first comparison.
 *
 * @type {Promise<typeof import('pixelmatch').default> | undefined}
 */
let pixelmatchLoading;

function loadPixelmatch() {
  pixelmatchLoading ??= import('pixelmatch').then((module) => module.default);
  return pixelmatchLoading;
}

// How far apart two pixels must be to count, on pixelmatch's scale of 0 (any
// difference) to 1 (black against white). pixelmatch 8 measures the distance
// in OKLab, which is closer to what an eye sees than the YIQ measure before
// it. tests/visual-diff.test.js pins what this value does and does not flag.
const DIFF_THRESHOLD = 0.12;

/**
 * @param {object} images
 * @param {PNG} images.baseline
 * @param {PNG} images.shot
 */
async function compareToBaseline({ baseline, shot }) {
  const pixelmatch = await loadPixelmatch();
  const width = Math.min(baseline.width, shot.width);
  const height = Math.min(baseline.height, shot.height);

  // Crop both images to their common size. Pages that change height will
  // under-report; normalizing layout is the real fix.
  const a = new PNG({ width, height });
  const b = new PNG({ width, height });
  PNG.bitblt(baseline, a, 0, 0, width, height, 0, 0);
  PNG.bitblt(shot, b, 0, 0, width, height, 0, 0);

  const diff = new PNG({ width, height });
  const diffPixels = pixelmatch(a.data, b.data, diff.data, width, height, { threshold: DIFF_THRESHOLD });
  return { mismatch: diffPixels / (width * height), diff };
}

/**
 * One issue per runtime problem, plus one for each route or journey that
 * errored outright. A visual diff alone is reported but not counted.
 *
 * @param {object} run
 * @param {readonly Pick<RouteResult, 'issues' | 'status'>[]} [run.results]
 * @param {readonly Pick<JourneyResult, 'issues' | 'status'>[]} [run.journeys]
 */
function countIssues({ results = [], journeys = [] }) {
  /** @param {readonly { issues?: readonly unknown[], status: string }[]} entries */
  const count = (entries) =>
    entries.reduce(
      (total, entry) => total + (entry.issues?.length || 0) + (entry.status === 'ERROR' ? 1 : 0),
      0,
    );
  return count(results) + count(journeys);
}

/**
 * What every route and journey needs from the run it belongs to.
 *
 * @typedef {object} RunContext
 * @property {Browser} browser
 * @property {string} baseUrl
 * @property {import('./types').Viewport} viewport
 * @property {string} outDir
 * @property {string | null} baselineDir
 * @property {boolean} enableDiffs
 * @property {number} waitAfterLoadMs
 * @property {readonly string[]} ignoreConsolePatterns
 * @property {Record<string, string>} requestHeaders
 * @property {Environment} journeyEnv
 * @property {() => boolean} aborted
 */

/**
 * Opens a page in a browser context of its own, so cookies, storage and
 * service workers from one route or journey never reach another.
 *
 * @param {RunContext} run
 */
async function openIsolatedPage(run) {
  const context = await run.browser.newContext({ viewport: run.viewport });
  try {
    const page = await context.newPage();
    await attachScopedRequestHeaders({ page, baseUrl: run.baseUrl, requestHeaders: run.requestHeaders });
    return { page, close: () => context.close().catch(() => {}) };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

/**
 * @param {Page} page
 * @param {string} url
 * @param {RunContext} run
 */
async function loadAndSettle(page, url, run) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
  // Pages that poll never go idle; that is not a failure.
  await page.waitForLoadState('networkidle', { timeout: NETWORK_IDLE_TIMEOUT_MS }).catch(() => {});
  assertNoVercelProtectionRedirect(page.url(), run.baseUrl);
  await page.waitForTimeout(run.waitAfterLoadMs);
}

/**
 * Where a route path or a journey's startPath lives under the base URL. The
 * path is appended, not resolved against the origin, so a base URL with a
 * sub-path (a GitHub Pages project site) keeps it.
 *
 * @param {string} baseUrl
 * @param {string} targetPath begins with "/"
 */
function targetUrl(baseUrl, targetPath) {
  return baseUrl.replace(/\/$/, '') + targetPath;
}

/**
 * Loads one route and reports what went wrong on it.
 *
 * @param {RunContext} run
 * @param {string} routePath
 * @returns {Promise<RouteResult | undefined>} undefined when the run was aborted first
 */
async function checkRoute(run, routePath) {
  const url = targetUrl(run.baseUrl, routePath);
  const stem = safeFileStem(routePath);
  const shotPath = path.join(run.outDir, 'screenshots', `${stem}.png`);
  const baselinePath = run.baselineDir ? path.join(run.baselineDir, `${stem}.png`) : null;
  /** @type {Issue[]} */
  const issues = [];

  let opened;
  try {
    opened = await openIsolatedPage(run);
  } catch (error) {
    // The abort handler closed the browser under us.
    if (run.aborted()) return undefined;
    throw error;
  }
  const { page, close } = opened;
  const detach = attachRuntimeIssueCollector({
    page,
    issues,
    baseUrl: run.baseUrl,
    ignoreConsolePatterns: run.ignoreConsolePatterns,
  });

  try {
    await loadAndSettle(page, url, run);
    await page.screenshot({ path: shotPath, fullPage: true });

    /** @type {number | null} */
    let mismatch = null;
    if (run.enableDiffs && baselinePath && (await fileExists(baselinePath))) {
      const compared = await compareToBaseline({
        baseline: await readPng(baselinePath),
        shot: await readPng(shotPath),
      });
      mismatch = compared.mismatch;
      await writePng(path.join(run.outDir, 'diffs', `${stem}.png`), compared.diff);
    }

    /** @type {RouteResult['status']} */
    let status = 'PASSED';
    if (issues.length) status = 'RUNTIME_ISSUES';
    else if (mismatch !== null && mismatch > 0) status = 'VISUAL_DIFF';
    return { path: routePath, url, status, mismatch, issues, screenshot: true };
  } catch (error) {
    if (run.aborted()) return undefined;
    return {
      path: routePath,
      url,
      status: 'ERROR',
      mismatch: null,
      issues,
      screenshot: false,
      error: safeErrorMessage(error),
    };
  } finally {
    detach();
    await close();
  }
}

/**
 * Runs one journey to its end or to its first failing step.
 *
 * @param {RunContext} run
 * @param {Journey} journey
 * @param {number} index position in the journey list, used in the screenshot name
 * @returns {Promise<JourneyResult | undefined>} undefined when the run was aborted first
 */
async function runJourney(run, journey, index) {
  const stem = `${String(index + 1).padStart(2, '0')}-${safeFileStem(journey.name)}`;
  const screenshotFile = `journeys/${stem}.png`;
  const screenshotPath = path.join(run.outDir, screenshotFile);
  /** @type {Issue[]} */
  const issues = [];
  let stepsCompleted = 0;
  let reachedSteps = false;

  let opened;
  try {
    opened = await openIsolatedPage(run);
  } catch (error) {
    if (run.aborted()) return undefined;
    throw error;
  }
  const { page, close } = opened;
  const detach = attachRuntimeIssueCollector({
    page,
    issues,
    baseUrl: run.baseUrl,
    ignoreConsolePatterns: run.ignoreConsolePatterns,
  });
  const identity = { name: journey.name, startPath: journey.startPath };
  const stepCount = journey.steps.length;

  try {
    await loadAndSettle(page, targetUrl(run.baseUrl, journey.startPath), run);
    reachedSteps = true;

    for (const step of journey.steps) {
      await runJourneyStep(page, step, run.journeyEnv);
      stepsCompleted += 1;
    }

    await page.waitForTimeout(run.waitAfterLoadMs);
    await page.screenshot({ path: screenshotPath, fullPage: true });
    return {
      ...identity,
      url: page.url(),
      status: issues.length ? 'RUNTIME_ISSUES' : 'PASSED',
      issues,
      stepsCompleted,
      stepCount,
      screenshot: true,
      screenshotFile,
    };
  } catch (error) {
    if (run.aborted()) return undefined;
    const screenshot = await page.screenshot({ path: screenshotPath, fullPage: true }).then(
      () => true,
      () => false,
    );
    // stepsCompleted is also the zero-based index of the step that threw.
    // failedStep stays null when the start navigation itself failed.
    const failed = reachedSteps ? journey.steps[stepsCompleted] : undefined;
    return {
      ...identity,
      url: page.url(),
      status: 'ERROR',
      issues,
      stepsCompleted,
      stepCount,
      failedStep: failed
        ? {
            number: stepsCompleted + 1,
            action: failed.action,
            ...(failed.selector ? { selector: failed.selector } : {}),
          }
        : null,
      screenshot,
      screenshotFile: screenshot ? screenshotFile : null,
      error: safeErrorMessage(error),
    };
  } finally {
    detach();
    await close();
  }
}

/** @returns {Promise<Browser>} */
function launchChromium() {
  // Required here, not at the top, so reading a report never loads Playwright.
  return require('playwright').chromium.launch();
}

/**
 * Loads every path, then runs every journey, and writes screenshots,
 * summary.json and an HTML gallery to `outDir`.
 *
 * Routes are loaded `concurrency` at a time, each in a browser context of its
 * own, and reported in the order they were given. Journeys run one at a time
 * in the order given, because they act on the target (signing in, submitting
 * forms) and two at once could trip over each other's server-side state.
 *
 * @param {QAOptions} options
 * @returns {Promise<QARun>}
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
  concurrency = DEFAULT_CONCURRENCY,
  signal,
  onProgress = () => {},
  launch = launchChromium,
}) {
  const startedAt = new Date();
  await Promise.all(
    ['screenshots', 'diffs', 'journeys'].map((dir) => fsp.mkdir(path.join(outDir, dir), { recursive: true })),
  );

  /** @type {(RouteResult | undefined)[]} one slot per path; a route that never finished stays undefined */
  let routeSlots = [];
  /** @type {JourneyResult[]} */
  const journeyResults = [];
  let completed = 0;
  const total = paths.length + journeys.length;
  const aborted = () => Boolean(signal?.aborted);
  /** @param {string} label */
  const report = (label) => {
    completed += 1;
    onProgress({ completed, total, label });
  };
  const finishedRoutes = () => routeSlots.filter((result) => result !== undefined);

  signal?.throwIfAborted();
  const browser = await launch();
  // Closing the browser is the one cancellation Playwright always honours:
  // every pending navigation, wait and click rejects immediately.
  const onAbort = () => {
    browser.close().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  /** @type {RunContext} */
  const run = {
    browser,
    baseUrl,
    viewport,
    outDir,
    baselineDir,
    enableDiffs,
    waitAfterLoadMs,
    ignoreConsolePatterns,
    requestHeaders,
    journeyEnv,
    aborted,
  };

  try {
    routeSlots = await mapPool(
      paths,
      clampConcurrency(concurrency),
      async (routePath) => {
        const result = await checkRoute(run, routePath);
        if (result) report(routePath);
        return result;
      },
      aborted,
    );

    for (const [index, journey] of journeys.entries()) {
      if (aborted()) break;
      const result = await runJourney(run, journey, index);
      if (!result) break;
      journeyResults.push(result);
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
    const results = finishedRoutes();
    const issueCount = countIssues({ results, journeys: journeyResults });
    /** @type {import('./types').Summary} */
    const summary = {
      baseUrl,
      viewport,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      passed: issueCount === 0 && !aborted(),
      issueCount,
      ...(aborted() ? { aborted: /** @type {const} */ (true) } : {}),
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
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  runQA,
  runJourneyStep,
  loadJourneys,
  countIssues,
  compareToBaseline,
  clampConcurrency,
  targetUrl,
  attachRuntimeIssueCollector,
};
