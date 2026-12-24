const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fsp = require('fs/promises');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { Client, InMemoryTransport } = require('@modelcontextprotocol/client');

const { createServer, journeyEnvironment, newRunId } = require('../src/mcp/server');
const { structured, textOf } = require('./helpers');

// Stands in for the browser: records what the adapter asked for and writes the
// summary.json the real engine would.
function fakeEngine(summaryFor = (_options) => ({})) {
  const calls = [];
  const runQA = async (options) => {
    calls.push(options);
    const summary = {
      baseUrl: options.baseUrl,
      passed: true,
      issueCount: 0,
      results: options.paths.map((p) => ({
        path: p,
        url: options.baseUrl + p,
        status: 'PASSED',
        issues: [],
        screenshot: true,
      })),
      journeys: [],
      ...(await summaryFor(options)),
    };
    await fsp.mkdir(options.outDir, { recursive: true });
    await fsp.writeFile(path.join(options.outDir, 'summary.json'), JSON.stringify(summary));
    return { outDir: options.outDir, summary };
  };
  return { runQA, calls };
}

async function connect(t, deps = {}) {
  const runsDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pr-qa-mcp-test-'));
  const server = createServer({ env: {}, cwd: runsDir, runsDir, ...deps });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await fsp.rm(runsDir, { recursive: true, force: true });
  });
  return { client, runsDir };
}

const errorText = (result) => {
  assert.equal(result.isError, true);
  return textOf(result);
};

test('the server lists three tools with schemas and honest annotations', async (t) => {
  const { client } = await connect(t, fakeEngine());
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  assert.deepEqual(Object.keys(byName).sort(), ['get_pr_qa_report', 'get_qa_report', 'run_qa']);
  assert.deepEqual(byName.run_qa.inputSchema.required, ['base_url']);
  assert.equal(byName.run_qa.annotations?.readOnlyHint, false);
  assert.equal(byName.run_qa.annotations?.destructiveHint, true);
  assert.equal(byName.get_qa_report.annotations?.readOnlyHint, true);
  assert.equal(byName.get_pr_qa_report.annotations?.readOnlyHint, true);
  for (const tool of tools) {
    assert.equal(tool.outputSchema?.type, 'object');
    assert.ok(tool.description && tool.description.length > 40);
  }
});

test('run_qa passes normalized options to the engine and returns a structured report', async (t) => {
  const engine = fakeEngine();
  const { client, runsDir } = await connect(t, {
    ...engine,
    env: { VERCEL_AUTOMATION_BYPASS_SECRET: 'bypass', QA_EMAIL: 'qa@example.com', HOME: '/home/me' },
  });

  const result = await client.callTool({
    name: 'run_qa',
    arguments: {
      base_url: 'http://localhost:3000/',
      paths: ['/', 'pricing'],
      viewport: '390x844',
      concurrency: 2,
      journeys: [
        {
          name: 'Sign in',
          startPath: '/login',
          steps: [{ action: 'fill', selector: '#email', value: '${QA_EMAIL}' }],
        },
      ],
    },
  });

  assert.notEqual(result.isError, true);
  const [call] = engine.calls;
  assert.equal(call.baseUrl, 'http://localhost:3000');
  assert.deepEqual(call.paths, ['/', '/pricing']);
  assert.deepEqual(call.viewport, { width: 390, height: 844 });
  assert.equal(call.concurrency, 2);
  assert.equal(call.journeys[0].name, 'Sign in');
  assert.deepEqual(call.journeyEnv, { QA_EMAIL: 'qa@example.com' });
  assert.equal(call.requestHeaders['x-vercel-protection-bypass'], 'bypass');
  assert.ok(call.signal instanceof AbortSignal);
  assert.equal(path.dirname(call.outDir), runsDir);

  const report = structured(result);
  assert.equal(report.passed, true);
  assert.equal(report.routes.length, 2);
  assert.equal(report.routes[1].screenshotFile, path.join(call.outDir, 'screenshots', 'pricing.png'));
  assert.equal(report.artifactDir, call.outDir);
  assert.deepEqual(JSON.parse(textOf(result)), report);
});

test('run_qa rejects bad input with a tool error and never starts the engine', async (t) => {
  const engine = fakeEngine();
  const { client } = await connect(t, engine);
  const call = (args) => client.callTool({ name: 'run_qa', arguments: args });

  assert.match(errorText(await call({ base_url: 'file:///etc/passwd' })), /http:\/\/ or https:\/\//);
  assert.match(errorText(await call({})), /base_url/);
  assert.match(errorText(await call({ base_url: 'http://x.test', paths: [] })), /Nothing to run/);
  assert.match(
    errorText(
      await call({
        base_url: 'http://x.test',
        journeys: [{ name: 'A', startPath: 'https://evil.test', steps: [{ action: 'click', selector: 'a' }] }],
      }),
    ),
    /Invalid journeys: .*startPath must be a relative path/,
  );
  assert.match(
    errorText(
      await call({
        base_url: 'http://x.test',
        journeys: [{ name: 'A', startPath: '/', steps: [{ action: 'click' }] }],
      }),
    ),
    /Invalid journeys: .*selector/,
  );
  assert.match(
    errorText(await call({ base_url: 'http://x.test', journey_file: '../outside.json' })),
    /must resolve inside the server's working directory/,
  );
  assert.equal(engine.calls.length, 0);
});

test('journeys can only read allow-listed environment variables', async (t) => {
  const engine = fakeEngine();
  const { client } = await connect(t, { ...engine, env: { GITHUB_TOKEN: 'ghp_secret', QA_USER: 'u' } });

  const result = await client.callTool({
    name: 'run_qa',
    arguments: {
      base_url: 'http://x.test',
      journeys: [
        {
          name: 'Leak',
          startPath: '/',
          steps: [{ action: 'fill', selector: 'input', value: '${GITHUB_TOKEN}' }],
        },
      ],
    },
  });

  const text = errorText(result);
  assert.match(text, /\$\{GITHUB_TOKEN\}, which the server does not expose/);
  assert.doesNotMatch(text, /ghp_secret/);
  assert.equal(engine.calls.length, 0);

  assert.deepEqual(
    journeyEnvironment({ QA_A: '1', STAGING_PASSWORD: '2', PATH: '/bin', PR_QA_JOURNEY_ENV: 'STAGING_PASSWORD, NOPE' }),
    { QA_A: '1', STAGING_PASSWORD: '2' },
  );
});

test('run_qa reports progress when the client asks for it', async (t) => {
  const engine = fakeEngine(async (options) => {
    options.onProgress({ completed: 1, total: 2, label: '/' });
    options.onProgress({ completed: 2, total: 2, label: '/pricing' });
    await nextTurn();
  });
  const { client } = await connect(t, engine);
  const updates = [];

  await client.callTool(
    { name: 'run_qa', arguments: { base_url: 'http://x.test', paths: ['/', '/pricing'] } },
    { onprogress: (update) => updates.push(update) },
  );

  assert.deepEqual(
    updates.map(({ progress, total, message }) => ({ progress, total, message })),
    [
      { progress: 1, total: 2, message: 'Checked /' },
      { progress: 2, total: 2, message: 'Checked /pricing' },
    ],
  );
});

test('a run that outlives timeout_seconds comes back as a tool error naming the partial run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = fakeEngine(
    (options) =>
      new Promise((resolve) => {
        options.signal.addEventListener('abort', () => resolve({ aborted: true, passed: false, results: [] }));
        setImmediate(() => t.mock.timers.tick(10_000));
      }),
  );
  const { client } = await connect(t, engine);

  const result = await client.callTool({
    name: 'run_qa',
    arguments: { base_url: 'http://x.test', paths: ['/', '/a'], timeout_seconds: 10 },
  });

  assert.match(errorText(result), /^Timed out after 10s; 0 of 2 paths and 0 of 0 journeys finished\. The partial report is run \d{8}-\d{6}-[0-9a-f]{6}/);
});

test('a missing browser produces an instruction, not a stack trace', async (t) => {
  const { client } = await connect(t, {
    runQA: async () => {
      throw new Error("browserType.launch: Executable doesn't exist at /cache/chromium\nRun npx playwright install");
    },
  });
  const result = await client.callTool({ name: 'run_qa', arguments: { base_url: 'http://x.test' } });
  assert.match(errorText(result), /npx playwright install chromium/);
});

test('get_qa_report re-reads the latest run and can filter to failures with screenshot links', async (t) => {
  const engine = fakeEngine((options) => ({
    passed: false,
    issueCount: 2,
    results: [
      { path: '/', url: `${options.baseUrl}/`, status: 'PASSED', issues: [], screenshot: true },
      {
        path: '/cart',
        url: `${options.baseUrl}/cart`,
        status: 'RUNTIME_ISSUES',
        issues: [{ type: 'http', severity: 'error', message: '500 /api/cart' }],
        screenshot: true,
      },
    ],
    journeys: [
      {
        name: 'Checkout',
        startPath: '/cart',
        url: `${options.baseUrl}/cart`,
        status: 'ERROR',
        issues: [],
        stepsCompleted: 0,
        stepCount: 2,
        failedStep: { number: 1, action: 'click', selector: '#pay' },
        error: 'locator.click: Timeout 10000ms exceeded.',
        screenshot: true,
        screenshotFile: 'journeys/01-Checkout.png',
      },
    ],
  }));
  const { client } = await connect(t, engine);

  const run = await client.callTool({ name: 'run_qa', arguments: { base_url: 'http://x.test' } });
  const { runId, artifactDir } = structured(run);

  const full = await client.callTool({ name: 'get_qa_report', arguments: {} });
  assert.equal(structured(full).runId, runId);
  assert.equal(structured(full).routes.length, 2);

  const failures = await client.callTool({
    name: 'get_qa_report',
    arguments: { run_id: runId, failures_only: true },
  });
  const report = structured(failures);
  assert.deepEqual(report.routes.map((route) => route.path), ['/cart']);
  assert.equal(report.routes[0].issues[0].message, '500 /api/cart');
  assert.equal(report.journeys[0].failedStep.selector, '#pay');
  assert.equal(report.journeys[0].screenshotFile, path.join(artifactDir, 'journeys', '01-Checkout.png'));

  const links = failures.content.filter((item) => item.type === 'resource_link');
  assert.deepEqual(links.map((link) => link.name), ['cart.png', '01-Checkout.png']);
  assert.ok(links.every((link) => link.uri.startsWith('file://') && link.mimeType === 'image/png'));
});

test('get_qa_report explains missing runs and refuses path-shaped ids', async (t) => {
  const { client } = await connect(t, fakeEngine());
  const call = (args) => client.callTool({ name: 'get_qa_report', arguments: args });

  assert.match(errorText(await call({})), /No finished runs .* Call run_qa first/);
  assert.match(errorText(await call({ run_id: '20260101-000000-abcdef' })), /No finished run with id/);
  assert.match(errorText(await call({ run_id: '../../etc' })), /run_id/);
});

test('get_pr_qa_report reads the PR comment through the injected fetch', async (t) => {
  const seen = [];
  const { client } = await connect(t, {
    env: { GH_TOKEN: 'tok' },
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      if (url.includes('/issues/404/')) return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            body: '<!-- pr-qa-copilot -->\n**1 QA issue detected.**\n\nBase URL: `https://p.example`',
            updated_at: '2026-01-01T00:00:00Z',
            html_url: 'https://github.com/acme/app/pull/5#issuecomment-1',
          },
        ],
      };
    },
  });

  const found = await client.callTool({
    name: 'get_pr_qa_report',
    arguments: { repo: 'acme/app', pr_number: 5 },
  });
  assert.equal(seen[0].auth, 'Bearer tok');
  assert.equal(structured(found).passed, false);
  assert.equal(structured(found).issueCount, 1);
  assert.equal(structured(found).detail, 'verdict-only');

  const missing = await client.callTool({
    name: 'get_pr_qa_report',
    arguments: { repo: 'acme/app', pr_number: 404 },
  });
  assert.match(errorText(missing), /404 for acme\/app#404/);

  const invalid = await client.callTool({
    name: 'get_pr_qa_report',
    arguments: { repo: 'not a repo', pr_number: 1 },
  });
  assert.match(errorText(invalid), /repo/);
});

test('run ids sort by time', () => {
  const earlier = newRunId(new Date('2026-01-02T03:04:05Z'));
  const later = newRunId(new Date('2026-01-02T03:04:06Z'));
  assert.match(earlier, /^20260102-030405-[0-9a-f]{6}$/);
  assert.ok(earlier < later);
});
