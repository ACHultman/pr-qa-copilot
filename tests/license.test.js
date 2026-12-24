const test = require('node:test');
const assert = require('node:assert/strict');

const { validateLicense, describeLicense } = require('../src/license');

const SERVER = 'https://license.example';

/** @param {number} status @param {unknown} body */
const answer = (status, body) => async () =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

const validate = (fetchImpl, overrides = {}) =>
  validateLicense({ licenseKey: 'key-1', licenseServerUrl: SERVER, fetchImpl, ...overrides });

test('no key means no request and no log line', async () => {
  let called = false;
  const result = await validate(async () => {
    called = true;
    return new Response('{}');
  }, { licenseKey: '' });

  assert.deepEqual(result, { status: 'missing' });
  assert.equal(called, false);
  assert.equal(describeLicense(result, SERVER).log, null);
  assert.match(describeLicense(result, SERVER).notice, /add a valid `license_key`/);
});

test('a key the server accepts is valid, and the key is URL-encoded on the way', async () => {
  let requested;
  const result = await validate(
    async (url) => {
      requested = String(url);
      return new Response(JSON.stringify({ valid: true, plan: 'pro', status: 'active' }));
    },
    { licenseKey: 'a b&c', licenseServerUrl: `${SERVER}/` },
  );

  assert.equal(requested, `${SERVER}/api/validate?key=a%20b%26c`);
  assert.deepEqual(result, { status: 'valid', plan: 'pro' });
  assert.equal(describeLicense(result, SERVER).notice, '');
});

test('a verdict from the server against the key is "invalid"', async () => {
  assert.deepEqual(await validate(answer(404, { valid: false, error: 'not_found' })), {
    status: 'invalid',
    reason: 'not_found',
  });
  // A cancelled subscription answers 200 with valid: false.
  assert.deepEqual(await validate(answer(200, { valid: false, plan: 'pro', status: 'canceled' })), {
    status: 'invalid',
    reason: 'HTTP 200',
  });
  assert.equal((await validate(answer(400, { error: 'key required' }))).status, 'invalid');
});

test('a server that cannot answer is "unavailable", not an invalid key', async () => {
  // What the hosted endpoint returns today.
  const unconfigured = await validate(answer(500, { error: 'Stripe not configured' }));
  assert.deepEqual(unconfigured, { status: 'unavailable', reason: 'HTTP 500: Stripe not configured' });

  assert.deepEqual(await validate(answer(502, '<html>Bad gateway</html>')), {
    status: 'unavailable',
    reason: 'HTTP 502',
  });
  assert.equal((await validate(answer(429, {}))).status, 'unavailable');
  assert.deepEqual(
    await validate(async () => {
      throw new TypeError('fetch failed');
    }),
    { status: 'unavailable', reason: 'the request failed' },
  );
  assert.deepEqual(await validate(answer(200, {}), { licenseServerUrl: '' }), {
    status: 'unavailable',
    reason: 'license_server_url is empty',
  });

  const said = describeLicense(unconfigured, SERVER);
  assert.equal(said.level, 'warning');
  assert.ok(said.log);
  assert.equal(said.log.includes('\n'), false, 'one line');
  assert.match(said.log, /license\.example could not check license_key \(HTTP 500: Stripe not configured\)/);
  assert.match(said.log, /not with your key/);
  assert.match(said.notice, /license server failed to answer/);
});

test('a server that never answers is given up on', async () => {
  const hang = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  assert.deepEqual(await validate(hang, { timeoutMs: 20 }), {
    status: 'unavailable',
    reason: 'no answer within 0.02s',
  });
});

test('the key never appears in what gets logged or posted', async () => {
  const key = 'c0ffee00-0000-4000-8000-000000000000';
  for (const fetchImpl of [answer(404, { error: 'not_found' }), answer(500, { error: 'Stripe not configured' })]) {
    const said = describeLicense(await validate(fetchImpl, { licenseKey: key }), SERVER);
    assert.equal(`${said.log} ${said.notice}`.includes(key), false);
  }
});
