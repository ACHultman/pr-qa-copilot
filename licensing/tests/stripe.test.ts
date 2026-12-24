// Drives the real `stripe` SDK against a local HTTP server, so an SDK upgrade
// that changes what goes on the wire fails here. No Stripe account or outside
// network is involved.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { licenseKeyQuery, validateLicenseKey } from '../lib/license.ts';
import { createCheckoutSession, createStripe, searchSubscriptionsWith } from '../lib/stripe.ts';

const KEY = '3f2b8c1e-9d4a-4e6f-a1b2-c3d4e5f60718';

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  form: URLSearchParams;
  headers: http.IncomingHttpHeaders;
}

/** A stand-in for api.stripe.com that records requests and answers from `reply`. */
async function fakeStripe(reply: (request: Recorded) => { status?: number; body: unknown }) {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const recorded: Recorded = {
        method: req.method ?? '',
        path: url.pathname,
        query: url.searchParams,
        form: new URLSearchParams(raw),
        headers: req.headers,
      };
      requests.push(recorded);
      const { status = 200, body } = reply(recorded);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Request-Id': 'req_test' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const stripe = createStripe('sk_test_local', { host: '127.0.0.1', port, protocol: 'http' });
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { stripe, requests, close };
}

test('checkout creates a subscription session that carries the license key', async () => {
  const { stripe, requests, close } = await fakeStripe(() => ({
    body: { id: 'cs_test_1', object: 'checkout.session', url: 'https://checkout.stripe.test/c/pay/cs_test_1' },
  }));
  try {
    const session = await createCheckoutSession(stripe, {
      email: 'buyer@example.com',
      priceId: 'price_123',
      baseUrl: 'https://site.example',
      licenseKey: KEY,
    });
    assert.equal(session.url, 'https://checkout.stripe.test/c/pay/cs_test_1');

    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/v1/checkout/sessions');
    assert.equal(request.headers.authorization, 'Bearer sk_test_local');
    assert.match(String(request.headers['content-type']), /^application\/x-www-form-urlencoded/);
    assert.match(String(request.headers['stripe-version']), /^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/);

    assert.deepEqual(Object.fromEntries(request.form), {
      mode: 'subscription',
      customer_email: 'buyer@example.com',
      'line_items[0][price]': 'price_123',
      'line_items[0][quantity]': '1',
      success_url: `https://site.example/success?license=${KEY}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: 'https://site.example/',
      'subscription_data[metadata][license_key]': KEY,
      'metadata[license_key]': KEY,
    });
  } finally {
    await close();
  }
});

test('validation searches subscriptions by the quoted key and reads the result', async () => {
  const { stripe, requests, close } = await fakeStripe(() => ({
    body: {
      object: 'search_result',
      url: '/v1/subscriptions/search',
      has_more: false,
      next_page: null,
      data: [
        { id: 'sub_other', object: 'subscription', status: 'active', metadata: { license_key: 'someone-else' } },
        { id: 'sub_1', object: 'subscription', status: 'trialing', metadata: { license_key: KEY } },
      ],
    },
  }));
  try {
    const result = await validateLicenseKey(KEY, searchSubscriptionsWith(stripe));
    assert.deepEqual(result, { http: 200, body: { valid: true, plan: 'pro', status: 'trialing' } });

    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'GET');
    assert.equal(request.path, '/v1/subscriptions/search');
    assert.equal(request.query.get('query'), licenseKeyQuery(KEY));
    assert.equal(request.query.get('query'), `metadata["license_key"]:"${KEY}"`);
    assert.equal(request.query.get('limit'), '5');
  } finally {
    await close();
  }
});

test('a Stripe error during the search is a failed lookup, not a verdict on the key', async () => {
  const { stripe, requests, close } = await fakeStripe(() => ({
    status: 401,
    body: { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } },
  }));
  try {
    const result = await validateLicenseKey(KEY, searchSubscriptionsWith(stripe));
    assert.deepEqual(result, { http: 502, body: { valid: false, error: 'lookup_failed' } });
    assert.equal(requests.length, 1, 'no retries against the test server');
  } finally {
    await close();
  }
});
