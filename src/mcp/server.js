/**
 * MCP adapter. Three tools over the same engine the GitHub Action uses:
 *
 *   run_qa             drive Chromium over routes and journeys, write evidence
 *   get_qa_report      re-read a finished local run, optionally failures only
 *   get_pr_qa_report   read the report the Action left on a pull request
 *
 * Everything protocol-shaped lives here. The engine (src/qa.js) and the
 * comment reader (src/pr-comment.js) know nothing about MCP.
 */

const os = require('os');
const path = require('path');
const fsp = require('fs/promises');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const z = require('zod/v4');
const { McpServer } = require('@modelcontextprotocol/server');

const { parseViewport, parseJourneyConfig } = require('../lib');
const { normalizeHttpUrl } = require('../preview');
const { buildVercelRequestHeaders } = require('../request-headers');
const { runQA: defaultRunQA, loadJourneys, DEFAULT_CONCURRENCY, MAX_CONCURRENCY } = require('../qa');
const { toReport, onlyFailures, isFailure } = require('../report');
const { fetchPrReport } = require('../pr-comment');
const { version } = require('../../package.json');

const MAX_PATHS = 25;
const MAX_SCREENSHOT_LINKS = 10;
const GITHUB_TIMEOUT_MS = 20_000;
const PLACEHOLDER = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

const INSTRUCTIONS = [
  'Runs browser QA against a web app you can reach from this machine: a local dev server, a preview deployment, or staging.',
  'Call run_qa with a base_url, the paths to load, and optional journeys (multi-step flows with assertions).',
  'A route or journey fails on uncaught page errors, console errors, failed same-origin requests, same-origin HTTP 4xx/5xx, or an unmet journey step.',
  'Reports include absolute screenshot paths you can open. Use get_qa_report to re-read a run and get_pr_qa_report to read what the GitHub Action posted on a pull request.',
].join(' ');

const issueSchema = z.object({
  type: z.string().describe('console, page, http, or network'),
  message: z.string(),
});

const routeSchema = z.object({
  path: z.string(),
  url: z.string().optional(),
  status: z.string().describe('PASSED, RUNTIME_ISSUES, VISUAL_DIFF, or ERROR (navigation failed)'),
  issues: z.array(issueSchema),
  error: z.string().optional(),
  visualMismatch: z.number().optional(),
  screenshotFile: z.string().optional().describe('Absolute path to the full-page PNG'),
});

const journeyResultSchema = z.object({
  name: z.string(),
  startPath: z.string().optional(),
  url: z.string().optional().describe('URL the journey ended on'),
  status: z.string().describe('PASSED, RUNTIME_ISSUES, or ERROR (a step or the start navigation failed)'),
  stepsCompleted: z.number(),
  stepCount: z.number(),
  issues: z.array(issueSchema),
  error: z.string().optional(),
  failedStep: z
    .object({ number: z.number(), action: z.string(), selector: z.string().optional() })
    .optional()
    .describe('1-based step that threw. Absent when the start navigation failed.'),
  screenshotFile: z
    .string()
    .optional()
    .describe('Absolute path to the PNG of the final state, or of the failure state'),
});

const localReportSchema = z.object({
  runId: z.string(),
  baseUrl: z.string(),
  passed: z.boolean(),
  issueCount: z.number(),
  aborted: z.boolean().optional().describe('True when the run was cancelled or timed out before finishing'),
  startedAt: z.string().optional(),
  durationMs: z.number().optional(),
  artifactDir: z.string(),
  galleryFile: z.string().describe('index.html gallery of every screenshot'),
  routes: z.array(routeSchema),
  journeys: z.array(journeyResultSchema),
});

const prReportSchema = z.object({
  found: z.boolean(),
  repo: z.string(),
  prNumber: z.number(),
  commentUrl: z.string().optional(),
  updatedAt: z.string().optional(),
  detail: z
    .enum(['structured', 'verdict-only'])
    .optional()
    .describe('verdict-only: the comment predates the embedded summary, so routes and journeys are null'),
  passed: z.boolean().nullable().optional(),
  issueCount: z.number().nullable().optional(),
  baseUrl: z.string().nullable().optional(),
  routes: z.array(routeSchema).nullable().optional(),
  journeys: z.array(journeyResultSchema).nullable().optional(),
  markdown: z.string().optional().describe('The comment as posted'),
});

const journeyInputSchema = z.object({
  name: z.string().describe('Unique name, used in the report and the screenshot filename'),
  startPath: z.string().describe('Path to open first, beginning with "/"'),
  steps: z
    .array(
      z.object({
        action: z.enum(['click', 'fill', 'check', 'select', 'press', 'waitFor', 'expectText', 'expectUrl']),
        selector: z
          .string()
          .optional()
          .describe('Playwright selector. Required for every action except expectUrl.'),
        value: z
          .string()
          .optional()
          .describe(
            'Text to fill, option to select, key to press, text to expect inside the selector, or for expectUrl the exact path+query+hash. ${NAME} reads an environment variable the server allows.',
          ),
        timeoutMs: z.number().int().min(1000).max(30000).optional().describe('Default 10000'),
      }),
    )
    .describe('1 to 30 steps, run in order. The journey stops at the first step that fails.'),
});

/**
 * @typedef {import('@modelcontextprotocol/server').CallToolResult} CallToolResult
 * @typedef {import('@modelcontextprotocol/server').ResourceLink} ResourceLink
 * @typedef {import('../types').Environment} Environment
 * @typedef {import('../types').Journey} Journey
 * @typedef {import('../types').Report} Report
 */

/**
 * A local run as the tools return it: the report plus where its files are.
 *
 * @typedef {Report & { runId: string, artifactDir: string, galleryFile: string }} LocalReport
 */

/**
 * A tool-level failure the model can read and act on, as opposed to a
 * protocol error.
 *
 * @param {string} text
 * @returns {CallToolResult}
 */
function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * @param {Record<string, unknown>} report
 * @param {ResourceLink[]} [links]
 * @returns {CallToolResult}
 */
function ok(report, links = []) {
  return {
    content: [{ type: 'text', text: JSON.stringify(report) }, ...links],
    structuredContent: report,
  };
}

function newRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Journeys arrive from a model, and a journey can type ${NAME} into any page.
 * So the server exposes only variables named QA_* plus any listed in
 * PR_QA_JOURNEY_ENV, never the whole environment.
 *
 * @param {Environment} env
 * @returns {Record<string, string>}
 */
function journeyEnvironment(env) {
  const extra = String(env.PR_QA_JOURNEY_ENV || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  /** @type {Record<string, string>} */
  const allowed = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (name.startsWith('QA_') || extra.includes(name))) allowed[name] = value;
  }
  return allowed;
}

/**
 * @param {readonly Journey[]} journeys
 * @param {Environment} allowedEnv
 * @returns {string[]} names used in a `${NAME}` placeholder that journeys may not read
 */
function missingPlaceholders(journeys, allowedEnv) {
  /** @type {Set<string>} */
  const missing = new Set();
  for (const journey of journeys) {
    for (const step of journey.steps) {
      for (const match of String(step.value || '').matchAll(PLACEHOLDER)) {
        if (!Object.prototype.hasOwnProperty.call(allowedEnv, match[1])) missing.add(match[1]);
      }
    }
  }
  return [...missing];
}

/**
 * @param {Pick<Report, 'routes' | 'journeys'>} report
 * @returns {ResourceLink[]} one per failing route or journey that has a screenshot, capped
 */
function screenshotLinks(report) {
  /** @type {ResourceLink[]} */
  const links = [];
  /**
   * @param {string | undefined} file
   * @param {string} subject
   */
  const add = (file, subject) => {
    if (!file || links.length >= MAX_SCREENSHOT_LINKS) return;
    links.push({
      type: 'resource_link',
      uri: pathToFileURL(file).href,
      name: path.basename(file),
      description: `Screenshot for failing ${subject}`,
      mimeType: 'image/png',
    });
  };
  for (const route of report.routes) {
    if (isFailure(route)) add(route.screenshotFile, `route ${route.path}`);
  }
  for (const journey of report.journeys) {
    if (isFailure(journey)) add(journey.screenshotFile, `journey "${journey.name}"`);
  }
  return links;
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {unknown} error */
function launchFailure(error) {
  const message = messageOf(error);
  if (/Executable doesn't exist|playwright install/i.test(message)) {
    return 'Chromium is not installed for Playwright. Run `npx playwright install chromium` in the pr-qa-copilot checkout, then call run_qa again.';
  }
  return `The QA run failed before producing a report: ${message.replace(/\s+/g, ' ').slice(0, 500)}`;
}

/**
 * @param {object} [deps] injection points for tests
 * @param {typeof defaultRunQA} [deps.runQA]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {Environment} [deps.env]
 * @param {string} [deps.cwd] journey_file is resolved inside this directory
 * @param {string} [deps.runsDir] one subdirectory of evidence per run
 */
function createServer({
  runQA = defaultRunQA,
  fetchImpl = fetch,
  env = process.env,
  cwd = process.cwd(),
  runsDir = env.PR_QA_OUTPUT_DIR
    ? path.resolve(cwd, env.PR_QA_OUTPUT_DIR)
    : path.join(os.tmpdir(), 'pr-qa-copilot', 'runs'),
} = {}) {
  const server = new McpServer({ name: 'pr-qa-copilot', version }, { instructions: INSTRUCTIONS });

  /**
   * @param {string} runId
   * @returns {Promise<LocalReport>}
   */
  async function readRun(runId) {
    const artifactDir = path.join(runsDir, runId);
    const summary = JSON.parse(await fsp.readFile(path.join(artifactDir, 'summary.json'), 'utf8'));
    return {
      runId,
      ...toReport(summary, { artifactDir }),
      artifactDir,
      galleryFile: path.join(artifactDir, 'index.html'),
    };
  }

  async function latestRunId() {
    const entries = await fsp.readdir(runsDir, { withFileTypes: true }).catch(() => []);
    // Run ids start with a UTC timestamp, so the lexical maximum is the newest.
    const ids = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const id of ids) {
      const finished = await fsp
        .access(path.join(runsDir, id, 'summary.json'))
        .then(() => true)
        .catch(() => false);
      if (finished) return id;
    }
    return null;
  }

  server.registerTool(
    'run_qa',
    {
      title: 'Run browser QA',
      description:
        'Open a web app in headless Chromium, load each path, run each journey, and report runtime failures with screenshots. ' +
        'Works against anything reachable from this machine, including http://localhost. ' +
        'Journeys click, type, and submit forms on the target, so point them at preview or test environments. ' +
        'Expect a few seconds per path or journey. Progress notifications are sent when the client asks for them.',
      inputSchema: z.object({
        base_url: z.string().describe('Origin to test, http:// or https://, e.g. http://localhost:3000'),
        paths: z
          .array(z.string().min(1).max(500))
          .max(MAX_PATHS)
          .optional()
          .describe('Paths to load and check. Default ["/"]. Pass [] to run journeys only.'),
        journeys: z
          .array(journeyInputSchema)
          .max(10)
          .optional()
          .describe('Multi-step flows to run after the paths. Same format as the journey file.'),
        journey_file: z
          .string()
          .optional()
          .describe(
            'Path to a journey JSON file, relative to the directory the server was started in. Runs in addition to journeys.',
          ),
        viewport: z
          .string()
          .regex(/^\d{2,5}x\d{2,5}$/)
          .optional()
          .describe('WIDTHxHEIGHT. Default 1280x720.'),
        wait_after_load_ms: z
          .number()
          .int()
          .min(0)
          .max(10000)
          .optional()
          .describe('Settle time after load before checks and the screenshot. Default 750.'),
        concurrency: z
          .number()
          .int()
          .min(1)
          .max(MAX_CONCURRENCY)
          .optional()
          .describe(
            `How many paths to load at once, each in its own browser context. Default ${DEFAULT_CONCURRENCY}. Use 1 for a dev server that struggles under parallel requests. Journeys always run one at a time.`,
          ),
        ignore_console_patterns: z
          .array(z.string().max(500))
          .max(50)
          .optional()
          .describe('Console errors matching any of these (regex, case-insensitive) are not reported.'),
        timeout_seconds: z
          .number()
          .int()
          .min(10)
          .max(900)
          .optional()
          .describe('Budget for the whole run. Default 300. On expiry the browser is closed and the call returns an error.'),
      }),
      outputSchema: localReportSchema,
      annotations: {
        // Journeys act on the target and every run writes evidence to disk.
        readOnlyHint: false,
        // What a journey clicks is up to the caller, so this is not claimed safe.
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, ctx) => {
      const baseUrl = normalizeHttpUrl(args.base_url);
      if (!baseUrl) return fail('base_url must be a valid http:// or https:// URL.');

      const paths = (args.paths || ['/']).map((p) => (p.startsWith('/') ? p : `/${p}`));

      let journeys;
      try {
        const inline = args.journeys?.length ? parseJourneyConfig({ journeys: args.journeys }) : [];
        const fromFile = await loadJourneys({
          workspace: cwd,
          journeyFile: args.journey_file || '',
          rootLabel: `the server's working directory (${cwd})`,
        });
        journeys = parseJourneyConfig({ journeys: [...inline, ...fromFile] });
      } catch (error) {
        return fail(`Invalid journeys: ${messageOf(error)}`);
      }

      if (!paths.length && !journeys.length) {
        return fail('Nothing to run: paths is empty and no journeys were given.');
      }

      const journeyEnv = journeyEnvironment(env);
      const missing = missingPlaceholders(journeys, journeyEnv);
      if (missing.length) {
        return fail(
          `Journey values reference ${missing.map((name) => `\${${name}}`).join(', ')}, which the server does not expose. ` +
            'Only environment variables named QA_* or listed in PR_QA_JOURNEY_ENV are available to journeys, and they must be set where the server is started.',
        );
      }

      const timeoutSeconds = args.timeout_seconds ?? 300;
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeoutSeconds * 1000);
      const timeout = deadline.signal;
      const signal = AbortSignal.any([ctx.mcpReq.signal, timeout]);
      const progressToken = ctx.mcpReq._meta?.progressToken;
      const runId = newRunId();
      const outDir = path.join(runsDir, runId);

      try {
        await runQA({
          baseUrl,
          paths,
          journeys,
          viewport: parseViewport(args.viewport || '1280x720'),
          outDir,
          waitAfterLoadMs: args.wait_after_load_ms ?? 750,
          concurrency: args.concurrency,
          ignoreConsolePatterns: args.ignore_console_patterns || [],
          requestHeaders: buildVercelRequestHeaders(env.VERCEL_AUTOMATION_BYPASS_SECRET),
          journeyEnv,
          signal,
          onProgress: ({ completed, total, label }) => {
            if (progressToken === undefined) return;
            ctx.mcpReq
              .notify({
                method: 'notifications/progress',
                params: { progressToken, progress: completed, total, message: `Checked ${label}` },
              })
              .catch(() => {});
          },
        });
      } catch (error) {
        if (timeout.aborted) return fail(`Timed out after ${timeoutSeconds}s before the browser started.`);
        return fail(launchFailure(error));
      } finally {
        clearTimeout(timer);
      }

      const report = await readRun(runId);
      if (report.aborted) {
        const done = `${report.routes.length} of ${paths.length} paths and ${report.journeys.length} of ${journeys.length} journeys finished`;
        return fail(
          timeout.aborted
            ? `Timed out after ${timeoutSeconds}s; ${done}. The partial report is run ${runId} (get_qa_report). Raise timeout_seconds or test fewer paths.`
            : `Cancelled; ${done}. The partial report is run ${runId}.`,
        );
      }
      return ok(report, screenshotLinks(report));
    },
  );

  server.registerTool(
    'get_qa_report',
    {
      title: 'Get a local QA report',
      description:
        'Re-read the report of a run_qa run from disk. Defaults to the most recent run. ' +
        'Set failures_only to get just the failing routes and journeys with their issues and screenshot paths.',
      inputSchema: z.object({
        run_id: z
          .string()
          .regex(/^[A-Za-z0-9-]{1,64}$/)
          .optional()
          .describe('runId from run_qa. Default: the most recent finished run.'),
        failures_only: z.boolean().optional().describe('Drop routes and journeys with status PASSED. Default false.'),
      }),
      outputSchema: localReportSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const runId = args.run_id || (await latestRunId());
      if (!runId) return fail(`No finished runs in ${runsDir}. Call run_qa first.`);

      let report;
      try {
        report = await readRun(runId);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          return fail(`No finished run with id ${runId} in ${runsDir}.`);
        }
        return fail(`Could not read run ${runId}: ${messageOf(error)}`);
      }
      const shaped = args.failures_only ? onlyFailures(report) : report;
      return ok(shaped, screenshotLinks(shaped));
    },
  );

  server.registerTool(
    'get_pr_qa_report',
    {
      title: 'Get the QA report from a pull request',
      description:
        'Read the report the PR QA Copilot GitHub Action posted on a pull request: verdict, tested URL, and per-route and per-journey results. ' +
        'Screenshots stay in the workflow artifact and are not returned. ' +
        'Public repositories need no credentials; for private ones start the server with GITHUB_TOKEN set.',
      inputSchema: z.object({
        repo: z
          .string()
          .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
          .describe('owner/name'),
        pr_number: z.number().int().positive(),
      }),
      outputSchema: prReportSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      const signal = AbortSignal.any([ctx.mcpReq.signal, AbortSignal.timeout(GITHUB_TIMEOUT_MS)]);
      try {
        const report = await fetchPrReport({
          repo: args.repo,
          prNumber: args.pr_number,
          token: env.GITHUB_TOKEN || env.GH_TOKEN || '',
          fetchImpl,
          signal,
        });
        return ok(report);
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          return fail(`GitHub did not answer within ${GITHUB_TIMEOUT_MS / 1000}s.`);
        }
        return fail(messageOf(error));
      }
    },
  );

  return server;
}

module.exports = { createServer, journeyEnvironment, missingPlaceholders, newRunId };
