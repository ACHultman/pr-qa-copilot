#!/usr/bin/env node
/**
 * MCP server over stdio. A coding agent starts this as a child process, so the
 * browser runs on the developer's machine, can reach localhost, and writes
 * screenshots where the agent can open them.
 *
 * stdout carries the protocol. Anything meant for a human goes to stderr.
 */

const { serveStdio } = require('@modelcontextprotocol/server/stdio');
const { createServer } = require('../src/mcp/server');

const handle = serveStdio(() => createServer());
console.error('pr-qa-copilot MCP server listening on stdio');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    handle.close().finally(() => process.exit(0));
  });
}
