# PR QA Copilot

[![CI](https://github.com/ACHultman/pr-qa-copilot/actions/workflows/ci.yml/badge.svg)](https://github.com/ACHultman/pr-qa-copilot/actions/workflows/ci.yml)

Browser QA for preview deployments. It opens the preview in headless Chromium, loads the routes you care about, runs your critical journeys (sign in, check out, whatever must not break), and reports what failed with screenshots.

It runs two ways over the same engine:

- **GitHub Action**: on every pull request it finds the preview deployment, tests it, and leaves one comment with the verdict.
- **MCP server**: a coding agent runs the same checks against `localhost` or a preview while it works, and reads the failures back as structured data.

A route or journey fails on any of: an uncaught page error, a console error, a failed same-origin request, a same-origin HTTP 4xx/5xx on a document or API call, or a journey step that could not complete.

- Install guide: [`docs/install.md`](./docs/install.md)
- A real report: [ACHultman/achultman-web#131](https://github.com/ACHultman/achultman-web/pull/131), where the Action found a protected Vercel preview and ran four routes and a three-step journey
- Site: [pr-qa-copilot.vercel.app](https://pr-qa-copilot.vercel.app)

## GitHub Action

Create `.github/workflows/pr-qa-copilot.yml`:

```yml
name: PR QA Copilot

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  deployments: read
  pull-requests: write
  actions: write # artifact upload

jobs:
  pr-qa:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: ACHultman/pr-qa-copilot@v0
        with:
          github_token: ${{ github.token }}
          paths: |
            /
            /pricing
          journey_file: .pr-qa-copilot/journeys.json
```

On each run the Action:

1. Finds the successful GitHub Deployment for the PR head commit and waits up to five minutes for its URL. Vercel's GitHub integration creates these. Pass `base_url` if your host does not.
2. Adds any static Next.js routes the PR changed to your `paths`.
3. Loads each path, three at a time by default and each in a clean browser context, then runs each journey in order. Collects runtime failures and full-page screenshots.
4. Creates or updates a single PR comment, whichever kind of token `github_token` is, and uploads the screenshots, `summary.json`, and an HTML gallery as a workflow artifact.

It starts in reporting mode. Set `fail_on_issues: true` once the signal is clean enough to gate merges.

This is the QA part of the comment the Action left on [the pull request that added the MCP server](https://github.com/ACHultman/pr-qa-copilot/pull/29), where it tested a fixture site served on the runner:

```
## PR QA Copilot

**No QA issues detected.**

### Runtime and visual QA

Base URL: `http://127.0.0.1:4173`

| Path | Result | Runtime issues | Visual change |
|---|---:|---:|---:|
| `/` | **PASSED** | None | None |

### Critical journeys

| Journey | Result | Steps | Runtime issues | Failure |
|---|---:|---:|---:|---|
| Sign in and reach the account page | **PASSED** | 4/4 | None | None |
```

### Inputs

| Input | Default | Notes |
|---|---|---|
| `github_token` | `github.token` | Reads deployments, writes the PR comment |
| `base_url` | discovered | Explicit preview or staging URL |
| `preview_wait_seconds` | `300` | How long to wait for the deployment, 0 to 900 |
| `vercel_protection_bypass` | | Secret for previews behind Vercel Authentication |
| `paths` | `/` | Newline-separated routes |
| `journey_file` | | JSON file of journeys, inside the repository |
| `auto_paths` | `true` | Add static Next.js routes changed by the PR |
| `viewport` | `1280x720` | `WIDTHxHEIGHT` |
| `wait_after_load_ms` | `750` | Settle time before checks and the screenshot, max 10000 |
| `concurrency` | `3` | Routes loaded at once, 1 to 8. Journeys always run one at a time |
| `ignore_console_patterns` | | Newline-separated regexes for console errors you expect |
| `fail_on_issues` | `false` | Fail the check when issues are found. The report is still posted |
| `artifact_name` | `pr-qa-copilot` | |
| `openai_api_key` | | If set, sends the truncated diff to OpenAI for a prose summary |
| `openai_model` | `gpt-4o-mini` | |
| `max_diff_chars` | `12000` | Diff truncation for the OpenAI summary |
| `license_key` | | Enables pixel diffs, see below |
| `license_server_url` | `https://pr-qa-copilot.vercel.app` | |

Outputs: `qa_passed`, `issue_count`, `paths_tested`, `journeys_tested`, `tested_url`, `artifact_name`, `artifact_id`, `artifact_url`.

### Journeys

A journey is a start path and a list of steps. Keep them in the repository and point `journey_file` at the file:

```json
{
  "journeys": [
    {
      "name": "Sign in and reach billing",
      "startPath": "/login",
      "steps": [
        { "action": "fill", "selector": "#email", "value": "${QA_EMAIL}" },
        { "action": "fill", "selector": "#password", "value": "${QA_PASSWORD}" },
        { "action": "click", "selector": "button[type=submit]" },
        { "action": "click", "selector": "a[href='/settings/billing']" },
        { "action": "expectText", "selector": "main", "value": "Current plan" },
        { "action": "expectUrl", "value": "/settings/billing" }
      ]
    }
  ]
}
```

Actions: `click`, `fill`, `check`, `select`, `press`, `waitFor`, `expectText`, `expectUrl`. Selectors are Playwright selectors. `startPath` is appended to the base URL the same way a route is, so with a `base_url` of `https://user.github.io/repo` a `startPath` of `/login` opens `/repo/login`. `expectUrl` compares the exact path, query, and hash the browser is on, which on that site includes `/repo`. Each step waits up to 10 seconds; set `timeoutMs` (1000 to 30000) to change that. A file holds at most 10 journeys of 30 steps each. A journey stops at its first failing step and the report names it.

`${NAME}` placeholders are read from the environment at run time, so credentials stay in secrets:

```yml
- uses: ACHultman/pr-qa-copilot@v0
  env:
    QA_EMAIL: ${{ secrets.PR_QA_TEST_EMAIL }}
    QA_PASSWORD: ${{ secrets.PR_QA_TEST_PASSWORD }}
  with:
    journey_file: .pr-qa-copilot/journeys.json
```

Use a dedicated test account. Journeys log in through your form like a user would; there is no stored-session or token injection.

### Protected Vercel previews

Leave Vercel Authentication on and pass the project's [Protection Bypass for Automation](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation) secret:

```yml
- uses: ACHultman/pr-qa-copilot@v0
  with:
    vercel_protection_bypass: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
```

The value is masked in logs and the bypass headers are attached only to requests on the preview origin. If the preview redirects to Vercel's login anyway, the run fails with that explanation instead of screenshotting the login wall.

### Pixel diffs

Commit baseline PNGs to `.pr-qa-baseline/<stem>.png` (`/` maps to `home.png`, `/pricing` to `pricing.png`) and the Action writes a diff image and a mismatch percentage per route. This is the rough part of the project: images are cropped to their common size before comparison, there are no ignore regions, and a diff is reported without counting as an issue. It needs a `license_key`, which I issue during a paid pilot. There is no self-serve checkout. Without a key the comment says diffs are off. With a key the license server rejects, or a license server that cannot answer, the run logs one warning saying which of the two it was and carries on without diffs.

## MCP server

The Action tells you a preview is broken after you push. The MCP server lets a coding agent find that out before it pushes: start the dev server, run the journeys, read the failures, fix, run again.

It speaks stdio, not HTTP, on purpose. The agent starts it as a child process on your machine, which is the only place that can reach `localhost:3000`, and the screenshots land on a disk the agent can read. A hosted server could do neither.

### Setup

```bash
git clone https://github.com/ACHultman/pr-qa-copilot
cd pr-qa-copilot
npm ci
npx playwright install chromium
```

Claude Code:

```bash
claude mcp add pr-qa-copilot -- node /absolute/path/to/pr-qa-copilot/bin/pr-qa-copilot-mcp.js
```

Any other client that takes a JSON config:

```json
{
  "mcpServers": {
    "pr-qa-copilot": {
      "command": "node",
      "args": ["/absolute/path/to/pr-qa-copilot/bin/pr-qa-copilot-mcp.js"],
      "env": {
        "QA_EMAIL": "qa@example.com"
      }
    }
  }
}
```

Requires Node 20 or newer.

### Tools

| Tool | What it does | Hints |
|---|---|---|
| `run_qa` | Loads `paths` and runs `journeys` against `base_url`. Returns the report and writes screenshots to disk. | not read-only, open world |
| `get_qa_report` | Re-reads a finished run, the latest by default. `failures_only: true` returns just the failing routes and journeys. | read-only |
| `get_pr_qa_report` | Reads the report the Action posted on a pull request, given `repo` and `pr_number`. | read-only, open world |

`run_qa` takes `base_url` (required), `paths`, `journeys` (inline, same format as the journey file), `journey_file`, `viewport`, `wait_after_load_ms`, `concurrency` (default 3), `ignore_console_patterns`, and `timeout_seconds` (default 300). All three tools declare an output schema and return `structuredContent`. Failing screenshots are also attached as `resource_link` items.

`run_qa` is annotated destructive. It only writes screenshots locally, but journeys click and submit forms on whatever you point them at, and I would rather a client ask first than have me promise your checkout button is harmless.

Things that are errors come back as tool errors (`isError: true`) with a sentence about what to do: an invalid journey, a `base_url` that is not http(s), Chromium not installed, a timeout. On timeout or cancellation the browser is closed immediately and the partial run is kept.

### Environment

| Variable | Purpose |
|---|---|
| `QA_*` | Readable by journeys as `${QA_NAME}` |
| `PR_QA_JOURNEY_ENV` | Comma-separated extra variable names journeys may read |
| `PR_QA_OUTPUT_DIR` | Where runs are written. Default is `pr-qa-copilot/runs` under the system temp directory |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | Sent to the `base_url` origin only, for protected previews |
| `GITHUB_TOKEN` or `GH_TOKEN` | Lets `get_pr_qa_report` read private repositories |

Journeys written by a model can type `${ANYTHING}` into any page, so the server does not hand them the whole environment. Only `QA_*` and the names you list are visible; a journey that references anything else is rejected before a browser starts. Secrets are configured on the server and never passed as tool arguments.

### Example

This is `npm run mcp:smoke`, which starts the server, connects the SDK client over stdio, and tests a fixture site in this repository that has one healthy page and one broken one. The agent asked for two paths and two journeys, then for the failures:

```json
{
  "runId": "20261224-063521-3e346d",
  "baseUrl": "http://127.0.0.1:65351",
  "passed": false,
  "issueCount": 4,
  "routes": [
    {
      "path": "/broken",
      "url": "http://127.0.0.1:65351/broken",
      "status": "RUNTIME_ISSUES",
      "issues": [
        { "type": "console", "message": "checkout widget failed to mount" },
        { "type": "http", "message": "500 http://127.0.0.1:65351/api/cart" },
        { "type": "page", "message": "cart total is undefined" }
      ],
      "screenshotFile": "/tmp/pr-qa-copilot/runs/20261224-063521-3e346d/screenshots/broken.png"
    }
  ],
  "journeys": [
    {
      "name": "Reach billing",
      "startPath": "/",
      "url": "http://127.0.0.1:65351/login",
      "status": "ERROR",
      "stepsCompleted": 1,
      "stepCount": 2,
      "issues": [],
      "error": "locator.click: Timeout 2000ms exceeded. Call log: - waiting for locator('a[href=\"/billing\"]').first()",
      "failedStep": { "number": 2, "action": "click", "selector": "a[href=\"/billing\"]" },
      "screenshotFile": "/tmp/pr-qa-copilot/runs/20261224-063521-3e346d/journeys/02-Reach_billing.png"
    }
  ],
  "startedAt": "2026-12-24T06:35:21.728Z",
  "durationMs": 9093,
  "artifactDir": "/tmp/pr-qa-copilot/runs/20261224-063521-3e346d",
  "galleryFile": "/tmp/pr-qa-copilot/runs/20261224-063521-3e346d/index.html"
}
```

That is the `get_qa_report` output with `failures_only: true`, reformatted to fit. The passing route and the passing sign-in journey are in the full report.

`get_pr_qa_report` returns per-route and per-journey detail for comments written by v0.6.0 of the Action or later, which embed the report as a hidden block. For older comments it returns the verdict, the tested URL, and the comment's markdown, and says so in `detail`.

## How it is put together

```
src/qa.js            the engine: Chromium, runtime issue collection, journeys, screenshots
src/pool.js          the bounded worker pool routes run through
src/lib.js           input parsing, journey validation, route inference, markdown
src/preview.js       GitHub Deployment discovery
src/pr-comment.js    the PR comment as a format: marker, upsert, embedded summary, reader
src/report.js        the report shape shared by the MCP tools and the PR comment
src/license.js       asks the license server whether pixel diffs are on
src/run.js           the GitHub Action
src/mcp/server.js    MCP tools
src/types.d.ts       shared types
bin/                 MCP stdio entry point
scripts/run.js       Action entry point
licensing/           the product site and license endpoint (Next.js, deployed separately)
```

`src/run.js` and `src/mcp/server.js` are both adapters over `runQA` in `src/qa.js`.

The source is CommonJS JavaScript with JSDoc types, checked by `tsc` under `strict`. There is no build step: the Action runs the files in `src/` as they are in the tag you pin. Moving to TypeScript would mean committing a `dist/` or compiling on every consumer's run, and JSDoc gets the same checker without either.

## Development

```bash
npm ci
npm run lint                      # ESLint, zero warnings allowed
npm run typecheck                 # tsc --checkJs, strict
npm test                          # unit tests, no browser
npx playwright install chromium
npm run test:integration          # real Chromium against tests/fixtures/site.js, plus the MCP server over stdio
npm run mcp:smoke                 # print a real MCP session
npm run bench                     # time the fixture site at several route concurrencies
```

`licensing/` is its own package: `cd licensing && npm ci && npm run lint && npm test`.

## Limitations

- Chromium only, one viewport per run.
- Route inference understands Next.js `app/` and `pages/` and skips dynamic segments.
- Routes load three at a time by default. Journeys run one at a time, because they sign in and submit forms and two at once could trip over each other's server-side state.
- The Action installs its dependencies and the Chromium headless shell on every run. In this repository's self-demo the whole step takes 25 to 45 seconds, and 10 to 17 of those are `apt` installing Chromium's system libraries. I tried caching the browser download and it saved under a second, so there is no cache.
- Journey steps are deliberately small. There are no conditionals, loops, or file uploads. If you need those you want Playwright Test, and this can sit next to it.

## Paid pilots

The Action and the MCP server are MIT licensed and free to use. I also set this up for teams: $399 a month for up to 3 repositories, $999 a month for agencies with up to 10, month to month. That pays for route and journey selection, auth and protected-preview setup, tuning out noise, and the pixel-diff license. Details are in [`docs/pilot-onboarding.md`](./docs/pilot-onboarding.md).

Adam Hultman, adam@hultman.dev

## Licence

MIT. See [`CHANGELOG.md`](./CHANGELOG.md) and [`CONTRIBUTING.md`](./CONTRIBUTING.md).
