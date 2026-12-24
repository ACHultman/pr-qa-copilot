const assert = require('node:assert/strict');

/**
 * Marks a deliberately partial stand-in for a larger interface, such as a
 * Playwright page that only implements `locator`. A fake provides just what
 * the code under test touches, so it cannot satisfy the full type; this is the
 * one place that says so.
 *
 * @param {unknown} partial
 * @returns {any}
 */
function fake(partial) {
  return partial;
}

/**
 * The structured content of a tool call that must have succeeded.
 *
 * @param {{ isError?: boolean, content?: unknown, structuredContent?: unknown }} result
 * @returns {Record<string, any>}
 */
function structured(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.ok(result.structuredContent && typeof result.structuredContent === 'object');
  return result.structuredContent;
}

/**
 * The first text block of a tool result.
 *
 * @param {{ content?: unknown }} result
 * @returns {string}
 */
function textOf(result) {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  assert.equal(first?.type, 'text');
  return first.text;
}

module.exports = { fake, structured, textOf };
