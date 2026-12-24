import Stripe from 'stripe';

import { createValidateHandler, type SearchSubscriptions } from '../../lib/license.ts';

const stripeSecret = process.env.STRIPE_SECRET_KEY || '';

// Built on first use, so a deployment without Stripe configured still loads
// the route and can say what is wrong.
let stripe: Stripe | undefined;

const searchSubscriptions: SearchSubscriptions = async (query) => {
  stripe ??= new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  const found = await stripe.subscriptions.search({ query, limit: 5 });
  return found.data;
};

export default createValidateHandler(stripeSecret ? searchSubscriptions : null);
