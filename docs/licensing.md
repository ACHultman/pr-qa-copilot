# PR QA Copilot: Stripe licensing

This repo includes a minimal licensing server under `licensing/`.

## What it does
- Creates a Stripe Checkout Session (subscription) and generates a **license key** (UUID).
- Stores `license_key` in **Stripe subscription metadata**.
- Exposes `GET /api/validate?key=...` so the GitHub Action can enable Pro-only features (starting with pixel diffs).

## Deploy (Vercel)
1. Create a new Vercel project.
2. Set the **Root Directory** to `licensing/`.
3. Set env vars:
   - `STRIPE_SECRET_KEY`
   - `STRIPE_PRICE_ID` (the recurring price for Pro)
   - `NEXT_PUBLIC_BASE_URL` (e.g. `https://prqacopilot.com`)

## Start a paid pilot
The public site currently routes pilot requests to email so onboarding and scope can be confirmed before billing. Once the correct Stripe account and recurring price are configured, the included checkout endpoint can be connected to a self-serve purchase form.

## Use the key in the Action
In the customer repo:
- Add a secret: `PR_QA_LICENSE_KEY` (the license key from the success page)
- Pass it into the action:

```yml
- uses: ACHultman/pr-qa-copilot@v0
  with:
    github_token: ${{ secrets.GITHUB_TOKEN }}
    base_url: ${{ vars.PREVIEW_URL }}
    license_key: ${{ secrets.PR_QA_LICENSE_KEY }}
```

## What `/api/validate` answers

| Status | Body | Meaning |
|---|---|---|
| 200 | `{"valid": true, "plan": "pro", "status": "active"}` | The key belongs to an active or trialing subscription |
| 200 | `{"valid": false, "plan": "pro", "status": "canceled"}` | The key is real but the subscription is not live |
| 400 | `{"valid": false, "error": "invalid_key_format"}` | Not a key this server could have issued. Nothing was sent to Stripe |
| 404 | `{"valid": false, "error": "not_found"}` | No subscription carries this key |
| 502 | `{"valid": false, "error": "lookup_failed"}` | Stripe could not be asked. Not a verdict on the key |
| 500 | `{"error": "Stripe not configured"}` | `STRIPE_SECRET_KEY` is not set on the deployment |

Keys are version 4 UUIDs, which is what checkout generates. Anything else is refused before a Stripe query is built. The Action treats 4xx as "this key is not valid" and 5xx as "the server could not answer", and logs a different warning for each.

## Notes / limitations
- A generated key only becomes **valid** once Stripe has an active/trialing subscription with that key in metadata.
- Validation uses Stripe's Search API, which Stripe documents as eventually consistent: new data is normally searchable in under a minute. A key can answer `not_found` for that long after checkout completes.
- This is intentionally minimal for pilots; v1 can add teams/seats, revocation, and an admin UI.
