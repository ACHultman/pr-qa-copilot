# Contributing

Thanks for helping.

## How to contribute
- **Bugs**: open an issue with reproduction steps + expected/actual behavior.
- **Features**: open an issue first so we can align on scope.
- **PRs**: keep changes small and focused.

## Local development
```bash
npm ci
npm run lint                      # ESLint, zero warnings allowed
npm run typecheck                 # tsc --checkJs under strict, zero errors
npm test                          # unit tests, no browser needed
npx playwright install chromium
npm run test:integration          # real Chromium against tests/fixtures/site.js
```

CI runs all five. `licensing/` is a separate package with its own `npm run lint` (typecheck) and `npm test`.

The engine lives in `src/qa.js`. The GitHub Action (`src/run.js`) and the MCP server (`src/mcp/server.js`) are adapters over it, so behaviour changes usually belong in the engine and get an integration test.

## Types

The source is plain CommonJS with JSDoc types, and `tsc` checks it under `strict`. Nothing is compiled: the Action runs `src/` directly, so there is no `dist/` to keep in step.

- Shapes used by more than one module go in `src/types.d.ts`. Anything local is a `@typedef` next to the code.
- Do not add `@ts-ignore` or `@ts-expect-error`. If the checker is wrong, a cast with a comment saying why is the exception, and there are very few.
- Code that talks to GitHub takes a narrow client interface (`CommentsClient`, `DeploymentsClient`), not the whole Octokit type, so tests can pass a small fake.
- Tests are checked too (`tests/tsconfig.json`) with `noImplicitAny` off, so an inline fake does not need annotations. `fake()` in `tests/helpers.js` marks a deliberately partial stand-in.
- `@types/node` stays on the oldest Node the package supports (`engines` in `package.json`), so the checker rejects APIs that version does not have.

## What we care about
- Deterministic output (stable PR comments)
- Low flake rate in Playwright (timeouts, waits, retries)
- Clear docs for pilots

## Code of Conduct
By participating, you agree to follow `CODE_OF_CONDUCT.md`.
