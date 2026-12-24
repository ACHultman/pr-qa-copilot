/**
 * License validation, kept apart from the route file so it can be tested
 * without Next.js or a Stripe account.
 *
 * A license key is a UUID that /api/checkout generates and stores in the
 * subscription's metadata. Validating one means finding that subscription
 * through Stripe's Search API, and a search takes a query string. The key
 * comes from an anonymous caller, so nothing here puts it into a query until
 * it has been proven to be a UUID.
 */

/** A subscription, as far as validation needs it. */
export interface SubscriptionLike {
  status: string;
  metadata?: Record<string, string> | null;
}

/** Runs a Stripe subscription search and returns the matches. */
export type SearchSubscriptions = (query: string) => Promise<SubscriptionLike[]>;

export type ValidationResult =
  | { http: 200; body: { valid: boolean; plan: 'pro'; status: string } }
  | { http: 400; body: { valid: false; error: 'key required' | 'invalid_key_format' } }
  | { http: 404; body: { valid: false; error: 'not_found' } }
  | { http: 502; body: { valid: false; error: 'lookup_failed' } };

// What crypto.randomUUID() produces: version 4, RFC 4122 variant.
const LICENSE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Returns the key in canonical lower case, or null if the input is not a
 * license key. A repeated query parameter arrives as an array and is refused.
 */
export function parseLicenseKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return LICENSE_KEY.test(key) ? key : null;
}

/**
 * Quotes a value for Stripe's Search Query Language.
 * https://docs.stripe.com/search#search-query-language
 *
 * The documented rules are: string values go in quotation marks, and a
 * quotation mark inside one is escaped with a backslash. The documentation
 * does not say how a literal backslash or a control character is read, so
 * rather than guess, a value containing either is refused.
 *
 * parseLicenseKey already guarantees a key has none of these characters.
 * This function does not rely on that: it is safe for any string, so the
 * query stays well-formed even if the validation above is loosened one day.
 */
export function quoteSearchValue(value: string): string {
  if (/[\\\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Value cannot be used in a Stripe search query.');
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** The search query for the subscription that carries `key`. */
export function licenseKeyQuery(key: string): string {
  return `metadata["license_key"]:${quoteSearchValue(key)}`;
}

/**
 * Decides what /api/validate answers for a raw `key` parameter.
 *
 * Stripe's search index is eventually consistent ("searchable in under 1
 * minute" under normal conditions), so a key can answer not_found for a short
 * while after checkout completes.
 */
export async function validateLicenseKey(
  raw: unknown,
  searchSubscriptions: SearchSubscriptions,
): Promise<ValidationResult> {
  if (raw === undefined || raw === '') {
    return { http: 400, body: { valid: false, error: 'key required' } };
  }
  const key = parseLicenseKey(raw);
  if (!key) return { http: 400, body: { valid: false, error: 'invalid_key_format' } };

  let matches: SubscriptionLike[];
  try {
    matches = await searchSubscriptions(licenseKeyQuery(key));
  } catch {
    // Not the caller's fault and not a verdict on the key.
    return { http: 502, body: { valid: false, error: 'lookup_failed' } };
  }

  // Do not trust the search to have matched what was meant: the subscription
  // must carry exactly this key. Prefer a live one if a key was ever reused.
  const owned = matches.filter((subscription) => subscription.metadata?.license_key === key);
  const subscription = owned.find((candidate) => isLive(candidate.status)) ?? owned[0];
  if (!subscription) return { http: 404, body: { valid: false, error: 'not_found' } };

  return {
    http: 200,
    body: { valid: isLive(subscription.status), plan: 'pro', status: subscription.status },
  };
}

function isLive(status: string): boolean {
  return status === 'active' || status === 'trialing';
}

/** The parts of a Next.js API request and response the handler uses. */
export interface RequestLike {
  method?: string;
  query: Record<string, string | string[] | undefined>;
}

export interface ResponseLike {
  setHeader(name: string, value: string): unknown;
  status(code: number): { json(body: unknown): unknown };
}

/**
 * Builds the GET /api/validate handler.
 *
 * `searchSubscriptions` is null when Stripe is not configured; the handler
 * then answers 500 for every key, which the Action reports as the server
 * being unavailable rather than the key being wrong.
 */
export function createValidateHandler(searchSubscriptions: SearchSubscriptions | null) {
  return async function handler(req: RequestLike, res: ResponseLike): Promise<void> {
    // The answer depends on a subscription that can be cancelled at any time.
    res.setHeader('Cache-Control', 'no-store');

    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }
    if (!searchSubscriptions) {
      res.status(500).json({ error: 'Stripe not configured' });
      return;
    }

    const result = await validateLicenseKey(req.query.key, searchSubscriptions);
    res.status(result.http).json(result.body);
  };
}
