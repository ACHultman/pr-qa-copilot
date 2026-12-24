// Starts the real server as a child process and talks to it over stdio with
// the SDK client, the same way a coding agent does.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { Client } = require('@modelcontextprotocol/client');
const { StdioClientTransport, getDefaultEnvironment } = require('@modelcontextprotocol/client/stdio');

const { startFixtureSite } = require('../fixtures/site');

const serverPath = path.join(__dirname, '..', '..', 'bin', 'pr-qa-copilot-mcp.js');

test('run_qa and get_qa_report work end to end over stdio', async (t) => {
  const site = await startFixtureSite();
  const runsDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pr-qa-stdio-'));
  const client = new Client({ name: 'integration-test', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: { ...getDefaultEnvironment(), PR_QA_OUTPUT_DIR: runsDir, QA_EMAIL: 'qa@example.com' },
      stderr: 'ignore',
    }),
  );
  t.after(async () => {
    await client.close();
    await site.close();
    await fsp.rm(runsDir, { recursive: true, force: true });
  });

  const updates = [];
  const run = await client.callTool(
    {
      name: 'run_qa',
      arguments: {
        base_url: site.url,
        paths: ['/', '/broken'],
        wait_after_load_ms: 50,
        journeys: [
          {
            name: 'Sign in',
            startPath: '/login',
            steps: [
              { action: 'fill', selector: '#email', value: '${QA_EMAIL}' },
              { action: 'click', selector: 'button[type=submit]' },
              { action: 'expectText', selector: '#who', value: 'Signed in as qa@example.com' },
            ],
          },
        ],
      },
    },
    { onprogress: (update) => updates.push(update.progress), timeout: 120_000 },
  );

  assert.notEqual(run.isError, true, JSON.stringify(run.content));
  const report = run.structuredContent;
  assert.equal(report.passed, false);
  assert.equal(report.issueCount, 3);
  assert.deepEqual(report.routes.map((route) => route.status), ['PASSED', 'RUNTIME_ISSUES']);
  assert.equal(report.journeys[0].status, 'PASSED');
  assert.ok(fs.statSync(report.routes[1].screenshotFile).size > 0);
  assert.ok(fs.statSync(report.galleryFile).size > 0);
  assert.deepEqual(updates, [1, 2, 3]);

  const failures = await client.callTool({ name: 'get_qa_report', arguments: { failures_only: true } });
  assert.equal(failures.structuredContent.runId, report.runId);
  assert.deepEqual(failures.structuredContent.routes.map((route) => route.path), ['/broken']);
  assert.deepEqual(failures.structuredContent.journeys, []);
  assert.equal(failures.content.filter((item) => item.type === 'resource_link').length, 1);
});
