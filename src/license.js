/**
 * Asks the license server whether a key enables the gated features (today,
 * pixel diffs against committed baselines).
 *
 * Three different things can stop a key from validating, and they call for
 * different actions from the person reading the log, so they are kept apart:
 * no key was given, the server said the key is not valid, or the server could
 * not answer at all.
 */

const VALIDATE_TIMEOUT_MS = 10_000;

/**
 * @typedef {{ status: 'valid', plan: string }
 *   | { status: 'missing' }
 *   | { status: 'invalid', reason: string }
 *   | { status: 'unavailable', reason: string }} LicenseResult
 */

/**
 * Never throws: a license problem must not fail a QA run.
 *
 * @param {object} options
 * @param {string} options.licenseKey
 * @param {string} options.licenseServerUrl
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<LicenseResult>}
 */
async function validateLicense({ licenseKey, licenseServerUrl, fetchImpl = fetch, timeoutMs = VALIDATE_TIMEOUT_MS }) {
  if (!licenseKey) return { status: 'missing' };

  const base = (licenseServerUrl || '').replace(/\/$/, '');
  if (!base) return { status: 'unavailable', reason: 'license_server_url is empty' };

  let response;
  try {
    response = await fetchImpl(`${base}/api/validate?key=${encodeURIComponent(licenseKey)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    return {
      status: 'unavailable',
      reason: timedOut ? `no answer within ${timeoutMs / 1000}s` : 'the request failed',
    };
  }

  /** @type {{ valid?: unknown, plan?: unknown, error?: unknown }} */
  const data = await response.json().then(
    (body) => (body && typeof body === 'object' ? body : {}),
    () => ({}),
  );
  const serverMessage = typeof data.error === 'string' ? data.error.slice(0, 120) : '';

  if (response.ok && data.valid === true) {
    return { status: 'valid', plan: typeof data.plan === 'string' ? data.plan : 'pro' };
  }
  // A 4xx, or a 200 that says valid: false, is the server's verdict on the key.
  // Anything else means there was no verdict.
  if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429)) {
    return { status: 'invalid', reason: serverMessage || `HTTP ${response.status}` };
  }
  return {
    status: 'unavailable',
    reason: `HTTP ${response.status}${serverMessage ? `: ${serverMessage}` : ''}`,
  };
}

/**
 * What to tell the person running the Action. One line for the log (null when
 * there is nothing worth saying) and one sentence for the PR comment.
 *
 * @param {LicenseResult} result
 * @param {string} licenseServerUrl
 * @returns {{ level: 'info' | 'warning', log: string | null, notice: string }}
 */
function describeLicense(result, licenseServerUrl) {
  switch (result.status) {
    case 'valid':
      return { level: 'info', log: `License accepted (${result.plan}); visual diffs are on.`, notice: '' };
    case 'missing':
      return {
        level: 'info',
        log: null,
        notice:
          'Visual diffs are disabled. Runtime QA and screenshots still ran; add a valid `license_key` to compare against committed baselines.',
      };
    case 'invalid':
      return {
        level: 'warning',
        log: `license_key was not accepted by ${licenseServerUrl} (${result.reason}). Visual diffs are off for this run; runtime QA is unaffected.`,
        notice:
          'Visual diffs are disabled because the `license_key` was not accepted. Runtime QA and screenshots still ran.',
      };
    case 'unavailable':
      return {
        level: 'warning',
        log: `The license server at ${licenseServerUrl} could not check license_key (${result.reason}). Visual diffs are off for this run; runtime QA is unaffected. This is a problem with the server, not with your key.`,
        notice:
          'Visual diffs are disabled because the license server could not be reached, so the `license_key` was not checked. Runtime QA and screenshots still ran.',
      };
  }
}

module.exports = { validateLicense, describeLicense };
