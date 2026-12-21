// GET /api/payment-methods  ->  { methods: [{ id, label }] }
// The gateways a guest can pay with on /book/ right now. No secrets, no auth: it only says which
// are switched on. An empty list means /book/ falls back to the simulated payment (when allowed).
import { json, stripeConfigured, withStripeConfig } from '../_lib/stripe.js';
import { paypalConfig, paypalReady } from '../_lib/paypal.js';
import { ewayConfig, ewayReady } from '../_lib/eway.js';
import { manualConfig, manualReady } from '../_lib/manual.js';
import { square,squareConfig, squareReady } from '../_lib/square.js';

// Square only takes payments in its location's currency, so /book/ hides it for a room priced in another.
// The location is looked up at most once every 5 minutes per worker; if the lookup fails the currency is
// left out and Square stays offered (the checkout then reports the real problem).
let locCache = { key: '', at: 0, currency: null };
async function squareCurrency(cfg) {
  const key = `${cfg.mode}:${cfg.locationId}:${cfg.updatedAt}`;
  if (locCache.key === key && Date.now() - locCache.at < 5 * 60 * 1000) return locCache.currency;
  let currency = null;
  try { currency = (await square(cfg, 'GET', `/v2/locations/${encodeURIComponent(cfg.locationId)}`)).location.currency || null; } catch { /* keep null */ }
  locCache = { key, at: Date.now(), currency };
  return currency;
}

export async function onRequestGet({ env: baseEnv }) {
  const methods = [];
  const env = await withStripeConfig(baseEnv);
  if (stripeConfigured(env)) methods.push({ id: 'stripe', label: 'card' });
  if (paypalReady(await paypalConfig(baseEnv))) methods.push({ id: 'paypal', label: 'PayPal' });
  const ew = await ewayConfig(baseEnv);
  if (ewayReady(ew)) methods.push({ id: 'eway', label: 'eWAY', currency: ew.currency });
  const sq = await squareConfig(baseEnv);
  if (squareReady(sq)) {
    const currency = await squareCurrency(sq);
    methods.push(currency ? { id: 'square', label: 'Square', currency } : { id: 'square', label: 'Square' });
  }
  // Bank transfer / PayID: a failed settings lookup only hides this option, never the card ones.
  try { if (manualReady(await manualConfig(baseEnv))) methods.push({ id: 'manual', label: 'Bank transfer' }); } catch { /* leave it out */ }
  return json({ methods });
}
