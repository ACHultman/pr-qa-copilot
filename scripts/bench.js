#!/usr/bin/env node
/**
 * Times runQA over the fixture site at several route concurrencies.
 *
 *   node scripts/bench.js                 concurrency 1, 2, 3, 4, three runs each
 *   node scripts/bench.js 1 3             only those
 *   LATENCY_MS=300 node scripts/bench.js  delay every fixture response, like a remote preview
 */

const os = require('os');
const path = require('path');
const fsp = require('fs/promises');
const { runQA } = require('../src/qa');
const { startFixtureSite } = require('../tests/fixtures/site');

const PATHS = ['/', '/login', '/account', '/account?user=a', '/account?user=b', '/account?user=c', '/broken', '/missing'];
const RUNS = 3;

async function main() {
  const requested = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const levels = requested.length ? requested : [1, 2, 3, 4];
  const latencyMs = Number(process.env.LATENCY_MS) || 0;
  const site = await startFixtureSite({ latencyMs });
  const outRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pr-qa-bench-'));

  console.log(`${PATHS.length} routes, default settle time, ${latencyMs}ms added latency, ${RUNS} runs each`);
  try {
    for (const concurrency of levels) {
      const times = [];
      for (let run = 0; run < RUNS; run += 1) {
        const started = performance.now();
        const { summary } = await runQA({
          baseUrl: site.url,
          paths: PATHS,
          viewport: { width: 1280, height: 720 },
          outDir: path.join(outRoot, `c${concurrency}-r${run}`),
          concurrency,
        });
        if (summary.results.length !== PATHS.length) throw new Error('run did not finish');
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      /** @param {number} ms */
      const seconds = (ms) => (ms / 1000).toFixed(2);
      console.log(
        `concurrency ${concurrency}: median ${seconds(times[Math.floor(RUNS / 2)])}s  (min ${seconds(times[0])}s, max ${seconds(times[RUNS - 1])}s)`,
      );
    }
  } finally {
    await site.close();
    await fsp.rm(outRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
