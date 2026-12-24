#!/usr/bin/env node
/**
 * Drives the MCP server the way an agent would and prints what comes back.
 *
 *   node scripts/mcp-smoke.js                         fixture site with a healthy page, a broken page, a journey
 *   node scripts/mcp-smoke.js https://example.com     one page load against any URL
 *   node scripts/mcp-smoke.js --pr owner/repo#12      read the Action's report from a pull request
 */

const path = require('path');
const { Client } = require('@modelcontextprotocol/client');
const { StdioClientTransport, getDefaultEnvironment } = require('@modelcontextprotocol/client/stdio');
const { startFixtureSite } = require('../tests/fixtures/site');

/**
 * @param {string} label
 * @param {unknown} value
 */
const print = (label, value) => console.log(`\n# ${label}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`);

/**
 * @param {string} label
 * @param {Awaited<ReturnType<Client['callTool']>>} result
 * @returns {Record<string, any> | null} the structured content, or null for a tool error
 */
function show(label, result) {
  if (result.isError) {
    const [first] = result.content;
    print(`${label} (tool error)`, first?.type === 'text' ? first.text : first);
    process.exitCode = 1;
    return null;
  }
  print(label, result.structuredContent);
  const links = result.content.filter((item) => item.type === 'resource_link').map((item) => item.uri);
  if (links.length) print('resource links', links.join('\n'));
  return result.structuredContent ?? null;
}

async function main() {
  const args = process.argv.slice(2);
  const prFlag = args.indexOf('--pr');
  const pr = prFlag >= 0 ? args[prFlag + 1]?.match(/^([^#]+)#(\d+)$/) : null;
  if (prFlag >= 0 && !pr) throw new Error('--pr expects owner/repo#number');
  const target = prFlag >= 0 ? null : args.find((arg) => /^https?:\/\//.test(arg));

  const client = new Client({ name: 'mcp-smoke', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, '..', 'bin', 'pr-qa-copilot-mcp.js')],
      env: { ...getDefaultEnvironment(), QA_EMAIL: 'qa@example.com', ...passThrough(['GITHUB_TOKEN', 'GH_TOKEN', 'PR_QA_OUTPUT_DIR']) },
      stderr: 'inherit',
    }),
  );
  let site = null;

  try {
    const { tools } = await client.listTools();
    print('tools/list', tools.map((tool) => `${tool.name}  ${JSON.stringify(tool.annotations)}`).join('\n'));

    if (pr) {
      show(`get_pr_qa_report ${pr[1]}#${pr[2]}`, await client.callTool({
        name: 'get_pr_qa_report',
        arguments: { repo: pr[1], pr_number: Number(pr[2]) },
      }));
      return;
    }

    let runArgs;
    if (target) {
      runArgs = { base_url: target, paths: ['/'] };
    } else {
      site = await startFixtureSite();
      runArgs = {
        base_url: site.url,
        paths: ['/', '/broken'],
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
          {
            name: 'Reach billing',
            startPath: '/',
            steps: [
              { action: 'click', selector: 'a[href="/login"]' },
              { action: 'click', selector: 'a[href="/billing"]', timeoutMs: 2000 },
            ],
          },
        ],
      };
    }

    print('run_qa arguments', runArgs);
    const report = show(
      'run_qa',
      await client.callTool(
        { name: 'run_qa', arguments: runArgs },
        {
          timeout: 300_000,
          resetTimeoutOnProgress: true,
          onprogress: (update) => console.log(`progress ${update.progress}/${update.total} ${update.message}`),
        },
      ),
    );
    if (report && !report.passed) {
      show('get_qa_report failures_only', await client.callTool({
        name: 'get_qa_report',
        arguments: { run_id: report.runId, failures_only: true },
      }));
    }
  } finally {
    await client.close();
    if (site) await site.close();
  }
}

/** @param {string[]} names environment variables to hand to the server when they are set */
function passThrough(names) {
  return Object.fromEntries(names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
