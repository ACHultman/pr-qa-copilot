# Contributing

Thanks for helping.

## How to contribute
- **Bugs**: open an issue with reproduction steps + expected/actual behavior.
- **Features**: open an issue first so we can align on scope.
- **PRs**: keep changes small and focused.

## Local development
```bash
npm ci
npm test                          # unit tests, no browser needed
npx playwright install chromium
npm run test:integration          # real Chromium against tests/fixtures/site.js
```

The engine lives in `src/qa.js`. The GitHub Action (`src/run.js`) and the MCP server (`src/mcp/server.js`) are adapters over it, so behaviour changes usually belong in the engine and get an integration test.

## What we care about
- Deterministic output (stable PR comments)
- Low flake rate in Playwright (timeouts, waits, retries)
- Clear docs for pilots

## Code of Conduct
By participating, you agree to follow `CODE_OF_CONDUCT.md`.
