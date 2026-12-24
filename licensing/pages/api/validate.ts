import type Stripe from 'stripe';

import { createValidateHandler, type SearchSubscriptions } from '../../lib/license.ts';
import { createStripe, searchSubscriptionsWith } from '../../lib/stripe.ts';

const stripeSecret = process.env.STRIPE_SECRET_KEY || '';

// Built on first use, so a deployment without Stripe configured still loads
// the route and can say what is wrong.
let stripe: Stripe | undefined;

const searchSubscriptions: SearchSubscriptions = async (query) => {
  stripe ??= createStripe(stripeSecret);
  return searchSubscriptionsWith(stripe)(query);
};

export default createValidateHandler(stripeSecret ? searchSubscriptions : null);
