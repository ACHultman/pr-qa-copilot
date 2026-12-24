import type { NextApiRequest, NextApiResponse } from 'next';
import type Stripe from 'stripe';

import { createCheckoutSession, createStripe } from '../../lib/stripe.ts';

const stripeSecret = process.env.STRIPE_SECRET_KEY || '';
const priceId = process.env.STRIPE_PRICE_ID || '';
const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000';

// Built on first use, so a deployment without Stripe configured still loads
// the route and can say what is wrong.
let stripe: Stripe | undefined;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!stripeSecret || !priceId) return res.status(500).json({ error: 'Stripe not configured' });

  const email = String(req.body?.email || '').trim();
  if (!email.includes('@')) return res.status(400).json({ error: 'Valid email required' });

  const licenseKey = crypto.randomUUID();

  stripe ??= createStripe(stripeSecret);
  const session = await createCheckoutSession(stripe, { email, priceId, baseUrl, licenseKey });

  return res.status(200).json({ url: session.url, licenseKey });
}
