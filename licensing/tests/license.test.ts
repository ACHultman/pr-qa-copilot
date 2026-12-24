// Run with `npm test` (Node 24 runs TypeScript directly). No Stripe account
// or network is involved: the search is a function the tests supply.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createValidateHandler,
  licenseKeyQuery,
  parseLicenseKey,
  quoteSearchValue,
  validateLicenseKey,
  type SearchSubscriptions,
  type SubscriptionLike,
} from '../lib/license.ts';

const KEY = '3f2b8c1e-9d4a-4e6f-a1b2-c3d4e5f60718';

/** A search that records its queries and returns the given subscriptions. */
function recordingSearch(results: SubscriptionLike[] = []) {
  const queries: string[] = [];
  const search: SearchSubscriptions = async (query) => {
    queries.push(query);
    return results;
  };
  return { search, queries };
}

const subscription = (status: string, key = KEY): SubscriptionLike => ({
  status,
  metadata: { license_key: key },
});

test('parseLicenseKey accepts only what checkout generates', () => {
  assert.equal(parseLicenseKey(KEY), KEY);
  assert.equal(parseLicenseKey(crypto.randomUUID()) !== null, true);
  assert.equal(parseLicenseKey(`  ${KEY.toUpperCase()}\n`), KEY, 'trimmed and lower-cased');

  const refused: unknown[] = [
    '',
    'x',
    KEY.slice(0, -1),
    `${KEY}0`,
    KEY.replace(/-/g, ''),
    KEY.replace('-4e6f-', '-1e6f-'), // not version 4
    KEY.replace('-a1b2-', '-c1b2-'), // not the RFC 4122 variant
    `${KEY}' OR status:'active`,
    `${KEY}" OR status:"active`,
    `${KEY}\\`,
    `${KEY}\u0000`,
    [KEY, KEY], // ?key=a&key=b
    undefined,
    null,
    42,
    { toString: () => KEY },
  ];
  for (const value of refused) assert.equal(parseLicenseKey(value), null, JSON.stringify(value));
});

test('the query uses the documented metadata form with a quoted value', () => {
  assert.equal(licenseKeyQuery(KEY), `metadata["license_key"]:"${KEY}"`);
});

test('quoteSearchValue escapes quotation marks and refuses what the docs leave undefined', () => {
  assert.equal(quoteSearchValue('plain'), '"plain"');
  assert.equal(quoteSearchValue(`it's`), `"it's"`, 'a single quote is ordinary inside double quotes');
  // The example from Stripe's documentation.
  assert.equal(
    quoteSearchValue('the story called "The Sky and the Sea."'),
    '"the story called \\"The Sky and the Sea.\\""',
  );
  // An injection attempt stays one value: every quote in it is escaped.
  const quoted = quoteSearchValue('x" OR status:"active');
  assert.equal(quoted, '"x\\" OR status:\\"active"');
  assert.equal(quoted.replace(/\\"/g, '').match(/"/g)?.length, 2, 'only the two delimiters are unescaped');

  // A trailing backslash would escape the closing quote.
  for (const value of ['x\\', '\\" OR status:"active', 'a\nb', 'a\u0000b', 'a\u007fb']) {
    assert.throws(() => quoteSearchValue(value), /cannot be used in a Stripe search query/);
  }
});

test('nothing that is not a key reaches the search', async () => {
  const { search, queries } = recordingSearch([subscription('active')]);

  assert.deepEqual(await validateLicenseKey(undefined, search), {
    http: 400,
    body: { valid: false, error: 'key required' },
  });
  for (const attack of [
    // What the old code let through: it escaped ' and nothing else.
    `\\' OR status:'active`,
    `' OR status:'active`,
    `x' OR -metadata['license_key']:null OR status:'`,
    `${KEY}\\`,
    'null',
    '*',
    [KEY],
  ]) {
    assert.deepEqual(await validateLicenseKey(attack, search), {
      http: 400,
      body: { valid: false, error: 'invalid_key_format' },
    });
  }
  assert.deepEqual(queries, []);
});

test('a live subscription validates, any other status does not', async () => {
  for (const status of ['active', 'trialing']) {
    const { search, queries } = recordingSearch([subscription(status)]);
    assert.deepEqual(await validateLicenseKey(KEY.toUpperCase(), search), {
      http: 200,
      body: { valid: true, plan: 'pro', status },
    });
    assert.deepEqual(queries, [`metadata["license_key"]:"${KEY}"`]);
  }
  for (const status of ['canceled', 'past_due', 'unpaid', 'incomplete', 'incomplete_expired', 'paused']) {
    const result = await validateLicenseKey(KEY, recordingSearch([subscription(status)]).search);
    assert.deepEqual(result, { http: 200, body: { valid: false, plan: 'pro', status } });
  }
});

test('an unknown key is not found', async () => {
  assert.deepEqual(await validateLicenseKey(KEY, recordingSearch([]).search), {
    http: 404,
    body: { valid: false, error: 'not_found' },
  });
});

test('a search result that does not carry the key is not trusted', async () => {
  const strangers = [
    subscription('active', '00000000-0000-4000-8000-000000000000'),
    { status: 'active', metadata: {} },
    { status: 'active', metadata: null },
    { status: 'active' },
  ];
  assert.equal((await validateLicenseKey(KEY, recordingSearch(strangers).search)).http, 404);

  // With the right one among them, a live subscription wins over a dead one.
  const mixed = [...strangers, subscription('canceled'), subscription('active')];
  assert.deepEqual((await validateLicenseKey(KEY, recordingSearch(mixed).search)).body, {
    valid: true,
    plan: 'pro',
    status: 'active',
  });
});

test('a Stripe failure is a lookup failure, with nothing leaked', async () => {
  const result = await validateLicenseKey(KEY, async () => {
    throw new Error('Invalid API Key provided: sk_live_****');
  });
  assert.deepEqual(result, { http: 502, body: { valid: false, error: 'lookup_failed' } });
});

/** Calls the handler the way Next.js would and returns what it answered. */
async function call(
  handler: ReturnType<typeof createValidateHandler>,
  request: { method?: string; query?: Record<string, string | string[] | undefined> },
) {
  const answer: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} };
  await handler(
    { method: request.method ?? 'GET', query: request.query ?? {} },
    {
      setHeader: (name, value) => {
        answer.headers[name] = value;
      },
      status: (code) => {
        answer.status = code;
        return {
          json: (body) => {
            answer.body = body;
          },
        };
      },
    },
  );
  return answer;
}

test('the handler answers GET only and never lets the answer be cached', async () => {
  const handler = createValidateHandler(recordingSearch([subscription('active')]).search);

  const ok = await call(handler, { query: { key: KEY } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { valid: true, plan: 'pro', status: 'active' });
  assert.equal(ok.headers['Cache-Control'], 'no-store');

  const post = await call(handler, { method: 'POST', query: { key: KEY } });
  assert.equal(post.status, 405);
  assert.equal(post.headers.Allow, 'GET');

  assert.equal((await call(handler, {})).status, 400);
  assert.equal((await call(handler, { query: { key: [KEY, KEY] } })).status, 400);
});

test('without Stripe configured the handler says so for every key', async () => {
  const handler = createValidateHandler(null);
  for (const key of [KEY, 'x', undefined]) {
    const answer = await call(handler, { query: { key } });
    assert.equal(answer.status, 500);
    assert.deepEqual(answer.body, { error: 'Stripe not configured' });
  }
});
