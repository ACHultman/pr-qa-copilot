/**
 * The two Stripe calls this site makes, kept apart from the route files so
 * tests can drive the real SDK against a local server.
 *
 * No `apiVersion` is passed: the SDK then sends the version its types were
 * generated from, so what the type checker sees is what the API answers with.
 * Upgrading the `stripe` package is what moves the API version.
 */

import Stripe from 'stripe';

import type { SearchSubscriptions } from './license.ts';

/** Where to send requests instead of api.stripe.com. Tests only. */
export interface StripeTarget {
  host: string;
  port: number;
  protocol: 'http' | 'https';
}

export function createStripe(secretKey: string, target?: StripeTarget): Stripe {
  return new Stripe(secretKey, target ? { ...target, maxNetworkRetries: 0, telemetry: false } : {});
}

export interface CheckoutInput {
  email: string;
  priceId: string;
  baseUrl: string;
  licenseKey: string;
}

/**
 * Starts a subscription checkout. The license key goes on both the session
 * and the subscription it creates; /api/validate finds the subscription by it.
 */
export async function createCheckoutSession(
  stripe: Stripe,
  { email, priceId, baseUrl, licenseKey }: CheckoutInput,
): Promise<{ url: string | null }> {
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer_email: email,
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${baseUrl}/success?license=${licenseKey}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}/`,
    subscription_data: {
      metadata: {
        license_key: licenseKey,
      },
    },
    metadata: {
      license_key: licenseKey,
    },
  });
  return { url: session.url };
}

/** The subscription search /api/validate runs. */
export function searchSubscriptionsWith(stripe: Stripe): SearchSubscriptions {
  return async (query) => {
    const found = await stripe.subscriptions.search({ query, limit: 5 });
    return found.data;
  };
}
