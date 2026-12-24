// Entry point for action.yml.
// @actions/core is ESM-only, so it is loaded with a dynamic import.
const { main } = require('../src/run');

main().catch(async (e) => {
  const message = e instanceof Error ? e.message : String(e);
  try {
    // setFailed prints an ::error:: annotation, so the reason shows on the
    // workflow summary instead of only in the step log.
    (await import('@actions/core')).setFailed(message);
  } catch {
    console.error(message);
    process.exitCode = 1;
  }
});
