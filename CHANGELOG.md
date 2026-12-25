# Changelog

All notable changes to this project will be documented in this file.

## Unreleased

- Fixed: a journey's `startPath` was resolved against the origin of `base_url`, while routes were appended to the whole of it. With a `base_url` that has a sub-path, such as a GitHub Pages project site at `https://user.github.io/repo`, routes loaded `/repo/login` and a journey starting at `/login` opened `https://user.github.io/login`. Both are now appended to `base_url`. If you had worked around this by writing the sub-path into `startPath`, take it out. `expectUrl` is unchanged and still compares the full path the browser is on, sub-path included

## 0.6.0

No inputs or outputs were removed or renamed, so a workflow pinned to `@v0` keeps working without edits. Three things behave differently and are worth knowing before the next run:

- Each route now starts with clean cookies and storage, and routes load three at a time. If a route only worked because an earlier one had left state behind, it will now fail. Sign in with a journey instead, or set `concurrency: 1` if the preview cannot take parallel loads.
- With a personal access token as `github_token`, the Action now updates its one comment instead of adding a new one on each run.
- Pixel diff percentages can move slightly for the same screenshots, because `pixelmatch` 8 measures colour difference differently.

Everything in this release:

- Added an MCP server (`bin/pr-qa-copilot-mcp.js`, stdio) with `run_qa`, `get_qa_report`, and `get_pr_qa_report`, so a coding agent can run the same checks locally
- Extracted the browser engine into `src/qa.js`; the Action and the MCP server both call it
- PR comments now embed a machine-readable copy of the report in a hidden HTML comment
- Journey failures record which step failed (`failedStep`), and `summary.json` gains `passed`, `issueCount`, `startedAt`, and `durationMs`
- Fixed: a page deleted by the PR was added to the routes under test and reported as a 404
- Fixed: Playwright's terminal colour codes leaked into journey failure messages in the PR comment
- Fixed: `github_token` was documented as defaulting to `github.token` but was required
- Fixed: a run that threw (for example, no preview found) exited 1 without an error annotation
- The self-demo workflow now tests a fixture site served on the runner instead of example.com, which no longer has the heading the demo journey asserted
- CI runs integration tests against real Chromium
- Removed the `lint` script that printed "no lint configured", the unused `.pr-qa-copilotrc` example, and the mock screenshots from the README
- Routes now load through a bounded worker pool, three at a time by default, each in its own browser context. New `concurrency` input (1 to 8) and `run_qa` argument. Results keep the order the paths were given. Journeys still run one at a time
- Changed: each route starts with clean cookies and storage. Before, every route shared one page, so state left by one route was still there for the next
- Fixed: with a personal access token as `github_token` the Action posted a new comment on every run, because it only recognised its own comment when the author was a bot. It now matches on the hidden marker, which every release has written, so existing comments keep being updated
- Fixed: the license endpoint built its Stripe search query by string concatenation and escaped only single quotes. Keys must now be version 4 UUIDs, values are quoted as Stripe's search syntax documents, and the returned subscription must carry the key
- A `license_key` the server rejects and a license server that cannot answer now log different warnings and get different sentences in the PR comment. Before, both were silent and the comment said to add a valid key
- The Action downloads only the Chromium headless shell, not the full browser build it never launched
- `npm run typecheck` now checks something: `strict` type checking of the JavaScript source through JSDoc, zero errors, in CI
- Added ESLint (flat config) with zero warnings allowed, in CI
- `licensing/` has tests and its own CI job
- `licensing/` moves to `stripe` 23 (from 16). The SDK now sends its own pinned API version instead of `2024-06-20`, and new tests drive the real SDK against a local server to check the checkout and subscription-search requests
- Visual diffs use `pixelmatch` 8 (from 5), which measures colour difference in OKLab instead of YIQ. The threshold is unchanged; a diff percentage for the same pair of screenshots can differ slightly from earlier releases, mostly by catching low-contrast changes in dark themes that were missed before. The comparison now has unit tests and a real-browser test
- Removed leftovers nothing referenced: `playwright/visual.spec.ts`, `playwright.config.ts`, `examples/nextjs`, `.env.example`, the `ncc build` script, and `renovate.json` (Dependabot stays)

## 0.5.2
- Make `expectText` wait and retry across client-side navigation before failing

## 0.5.1
- Normalize visible whitespace in `expectText` journey assertions
- Show journey failure details directly in the pull request report

## 0.5.0
- Added protected Vercel preview access through `vercel_protection_bypass`
- Scoped bypass headers to the preview origin and masked the secret in Actions logs
- Added an actionable error for unconfigured Vercel Authentication redirects

## 0.4.0
- Added automatic preview discovery from successful GitHub Deployments attached to the pull request head commit
- Prefer transient and non-production deployments, and reject stale environment URLs when the latest deployment status is not successful
- Made `base_url` an optional override and added a bounded `preview_wait_seconds` input
- Added a `tested_url` output and an end-to-end self-test for deployment discovery

## 0.3.0
- Added declarative Playwright journeys for critical multi-step flows
- Added environment-backed journey values for nonproduction test credentials
- Added journey verdicts and final-state screenshots to PR comments and artifacts

## 0.2.0
- Added route-level console, page, request, and HTTP failure detection
- Added automatic coverage for changed static Next.js routes
- Added report-first and merge-blocking modes with durable evidence artifacts
- Added action outputs for pass/fail state, issue count, and routes tested
- Repaired manual self-demo runs and moved the action runtime to Node.js 24
- Launched the paid-pilot product site and aligned pricing and onboarding material

## 0.1.0
- Pilot-readiness docs (onboarding, pricing, agreement)
- Added unit tests for core markdown/path helpers
- Added workflow_dispatch self-demo and `scripts/demo.sh`
- MVP composite action:
  - deterministic PR summary
  - optional OpenAI PR summary
  - Playwright screenshot pack + optional pixel diffs
  - artifact upload with HTML gallery
