/**
 * Request-header helpers for protected preview environments.
 */

/**
 * @param {string} candidate
 * @param {string} baseUrl
 */
function sameOrigin(candidate, baseUrl) {
  try {
    return new URL(candidate).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

/**
 * @param {string | null | undefined} secret Vercel's Protection Bypass for Automation secret
 * @returns {Record<string, string>} empty when there is no secret
 */
function buildVercelRequestHeaders(secret) {
  const normalized = String(secret || '').trim();
  if (!normalized) return {};

  return {
    'x-vercel-protection-bypass': normalized,
    'x-vercel-set-bypass-cookie': 'true',
  };
}

/**
 * The one page method used here, so a test can pass a fake.
 *
 * @typedef {object} RoutablePage
 * @property {(pattern: string, handler: (route: import('playwright').Route) => Promise<void>) => Promise<unknown>} route
 */

/**
 * Adds `requestHeaders` to every request the page makes to `baseUrl`'s origin
 * and to no other, so a bypass secret is never sent to a third party.
 *
 * @param {object} options
 * @param {RoutablePage} options.page
 * @param {string} options.baseUrl
 * @param {Record<string, string> | null | undefined} options.requestHeaders
 */
async function attachScopedRequestHeaders({ page, baseUrl, requestHeaders }) {
  if (!requestHeaders || Object.keys(requestHeaders).length === 0) return;

  await page.route('**/*', async (route) => {
    const request = route.request();
    if (!sameOrigin(request.url(), baseUrl)) {
      await route.continue();
      return;
    }

    await route.continue({
      headers: {
        ...request.headers(),
        ...requestHeaders,
      },
    });
  });
}

/**
 * @param {string} candidate the URL the browser ended up on
 * @param {string} baseUrl
 */
function isVercelProtectionRedirect(candidate, baseUrl) {
  try {
    const parsed = new URL(candidate);
    return (
      parsed.origin !== new URL(baseUrl).origin &&
      parsed.hostname.toLowerCase() === 'vercel.com' &&
      parsed.pathname === '/sso-api'
    );
  } catch {
    return false;
  }
}

/**
 * @param {string} candidate the URL the browser ended up on
 * @param {string} baseUrl
 */
function assertNoVercelProtectionRedirect(candidate, baseUrl) {
  if (!isVercelProtectionRedirect(candidate, baseUrl)) return;
  throw new Error(
    'The preview redirected to Vercel Authentication. Store the project automation-bypass secret in GitHub Actions and pass it as vercel_protection_bypass.',
  );
}

module.exports = {
  buildVercelRequestHeaders,
  attachScopedRequestHeaders,
  isVercelProtectionRedirect,
  assertNoVercelProtectionRedirect,
};
