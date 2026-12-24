# PR QA Copilot: Pilot Onboarding Guide

## What this is
PR QA Copilot is a GitHub Action that, on every PR:
1) posts a PR summary comment (deterministic, or OpenAI-enhanced), and
2) runs Playwright against a preview URL, reports runtime failures route by route, and uploads screenshots plus an HTML gallery (with optional pixel diffs if you provide baselines).

## What we need from you (pilot customer)
### 1) Repo access
- Add **@ACHultman** to the GitHub org/repo with permissions to:
  - read code
  - create PRs (optional)
  - read Actions logs
  - comment on PRs

### 2) Preview deployment
The action automatically uses a successful GitHub Deployment attached to the pull request's head commit. The workflow token needs `deployments: read`.

If your host does not publish a GitHub Deployment with an environment URL, we can wire a known preview or staging URL into the `base_url` override.

For Vercel Authentication, store the project's Protection Bypass for Automation value in GitHub Actions and pass it through `vercel_protection_bypass`. The action masks the value and scopes the header to the preview origin.

### 3) Core routes
A short list of routes that represent your main user journeys, e.g.:
- `/` (home)
- `/pricing`
- `/login`
- `/dashboard`
- `/settings/billing`

Start with **5–15** routes. Static Next.js routes changed in a pull request are added automatically.

### 4) Pro features (license key)
Pixel diffs (and other Pro-only features) require a license key:
- You'll set `license_key` in the action inputs (usually wired from a repo secret like `PR_QA_LICENSE_KEY`).
- Without a valid key, the action still captures screenshots + uploads the gallery artifact, but skips diffs.

### 5) Auth requirements (if any)
If your app requires login, we need a dedicated test user whose credentials live in GitHub Secrets. Journeys sign in through the login form and read the credentials from environment variables.

Magic-link logins and cookie or token injection are not supported by the action today. If your app needs one of those, say so up front and we will scope it before the pilot starts.

## What we do during onboarding
1) Add a workflow file (you review + approve).
2) Set up required secrets/vars.
3) Run the demo on a PR.
4) Tune timeouts, expected console patterns, and the core route list.
5) (Optional) Add baseline screenshots for key routes to enable diffs.
6) Turn on merge blocking once the signal is trusted.

## Support + iteration
- First week: quick iteration on flaky routes/timeouts.
- Ongoing: monthly tuning is included in the pilot price.

## Pricing
- **$399/month** for up to 3 repositories
- **$999/month** for agencies with up to 10 repositories
- Month to month. Cancel anytime; service ends at the end of the paid period.

## Pilot agreement, in plain English
What I do:
- Set up the action on one repository and get a first successful run with its artifact
- Iterate on flaky routes (timeouts, waits, expected console noise) within the pilot scope
- Answer pilot issues promptly, best effort

What you do:
- Provide repository access and a preview or staging URL strategy
- Provide a route list and, if needed, test credentials
- Tell me what was useful and what was a false positive

## Contact
- Email: adam@hultman.dev
- Telegram: https://t.me/achultman
