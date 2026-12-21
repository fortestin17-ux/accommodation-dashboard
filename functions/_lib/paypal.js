// Shared helpers for the PayPal Pages Functions (Orders v2, plain fetch, no SDK). This file exports
// no onRequest handler, so it is not a route. Credentials come from Settings > Payments (kept in
// Supabase Vault, migration 0035) and are never read from env.js.
import { rpc, supa } from './stripe.js';

export const GATEWAY = 'paypal';
const BASE = { sandbox: 'https://api-m.sandbox.paypal.com', live: 'https://api-m.paypal.com' };

// PayPal does not support every currency (no VND, for example). Zero-decimal ones take whole units.
const SUPPORTED = new Set(['AUD', 'BRL', 'CAD', 'CNY', 'CZK', 'DKK', 'EUR', 'HKD', 'HUF', 'ILS', 'JPY', 'MYR', 'MXN', 'TWD', 'NZD', 'NOK', 'PHP', 'PLN', 'GBP', 'SGD', 'SEK', 'CHF', 'THB', 'USD']);
const ZERO_DECIMAL = new Set(['HUF', 'JPY', 'TWD']);
export const paypalSupports = (currency) => SUPPORTED.has(String(currency).toUpperCase());
export const paypalAmount = (amount, currency) =>
  ZERO_DECIMAL.has(String(currency).toUpperCase()) ? String(Math.round(Number(amount))) : Number(amount).toFixed(2);

// { clientId, clientSecret, webhookId, mode, enabled } from the Vault, or null when nothing is saved.
export async function paypalConfig(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  try {
    const [row] = await rpc(env, 'payment_gateway_get', { p_gateway: GATEWAY }) || [];
    if (!row) return null;
    const c = row.config || {};
    return { clientId: c.client_id || '', clientSecret: c.client_secret || '', webhookId: c.webhook_id || '', mode: row.mode, enabled: row.enabled, updatedAt: row.updated_at };
  } catch { return null; }
}
// Ready to take payments: enabled and both API credentials present. (The webhook id is only needed
// by the webhook; the capture on return does not depend on it.)
export const paypalReady = (cfg) => Boolean(cfg && cfg.enabled && cfg.clientId && cfg.clientSecret);
// Credentials exist, enabled or not: refunds must keep working after an admin switches PayPal off.
export const paypalHasCreds = (cfg) => Boolean(cfg && cfg.clientId && cfg.clientSecret);

// The signed-in admin (JWT checked through is_admin()), or null. An invalid JWT is "not an admin".
export async function adminUser(env, token) {
  const isAdmin = await supa(env, token, 'POST', '/rest/v1/rpc/is_admin', {}).catch(() => false);
  if (isAdmin !== true) return null;
  const u = await (await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } })).json();
  return u && u.id ? u : null;
}

export async function paypalToken(cfg) {
  const res = await fetch(`${BASE[cfg.mode] || BASE.sandbox}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${cfg.clientId}:${cfg.clientSecret}`), 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`PayPal ${res.status}: ${data.error_description || data.error || 'authentication failed'}`);
  return data.access_token;
}

// JSON call to the PayPal API. `token` is an access token from paypalToken.
export async function paypal(cfg, token, method, path, body, requestId) {
  const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  if (requestId) headers['PayPal-Request-Id'] = requestId;   // idempotency, like Stripe's Idempotency-Key
  const res = await fetch(`${BASE[cfg.mode] || BASE.sandbox}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
  if (!res.ok) {
    const detail = data && (data.details && data.details[0] && (data.details[0].description || data.details[0].issue) || data.message || data.name);
    const err = new Error(`PayPal ${res.status}: ${detail || 'request failed'}`);
    err.status = res.status;
    err.issue = data && data.details && data.details[0] && data.details[0].issue;
    throw err;
  }
  return data;
}

// PayPal checks a webhook itself: we send it the headers and the event and it answers SUCCESS.
export async function verifyPaypalWebhook(cfg, headers, event) {
  if (!cfg.webhookId) return false;
  const h = (n) => headers.get(n);
  if (!h('paypal-transmission-id') || !h('paypal-transmission-sig')) return false;
  const token = await paypalToken(cfg);
  const r = await paypal(cfg, token, 'POST', '/v1/notifications/verify-webhook-signature', {
    auth_algo: h('paypal-auth-algo'), cert_url: h('paypal-cert-url'),
    transmission_id: h('paypal-transmission-id'), transmission_sig: h('paypal-transmission-sig'),
    transmission_time: h('paypal-transmission-time'), webhook_id: cfg.webhookId, webhook_event: event,
  });
  return r && r.verification_status === 'SUCCESS';
}

// Money was taken but the booking hold had lapsed (confirm_gateway_payment said 'late'): give it back.
// The Request-Id makes every attempt idempotent, so retrying is safe. confirm_gateway_payment has
// already stored the event, so a failed refund would never be retried by PayPal's webhook redelivery;
// hence the retries here and the self-heal in paypal-webhook.
export async function refundLateCapture(env, cfg, bookingId, captureId, rpc) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const access = await paypalToken(cfg);
      const refund = await paypal(cfg, access, 'POST', `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {}, `acc-late-refund-${captureId}`);
      await rpc(env, 'record_gateway_refund', { p_gateway: GATEWAY, p_booking_id: bookingId, p_refund_id: refund.id });
      return refund.id;
    } catch (e) {
      last = e;
      if (i < 2) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  console.error('LATE REFUND FAILED - refund PayPal capture by hand', captureId, 'booking', bookingId, last && last.message);
  throw last;
}

// Capture an order the buyer approved, without a buyer JWT (used by the CHECKOUT.ORDER.APPROVED webhook,
// the backup for a buyer who approves at PayPal but never returns to the site). Mirrors paypal-capture:
// money moves only while the hold is on, and the confirm event id is the same ("capture:<id>"), so if the
// return path and this both run, the second one is dismissed as a duplicate. Returns a status string.
export async function captureApprovedOrder(env, cfg, orderId, bookingId) {
  const enc = encodeURIComponent(orderId);
  const [payment] = await supa(env, 'service', 'GET', `/rest/v1/payments?transaction_id=eq.${enc}&gateway=eq.${GATEWAY}&select=booking_id,status`) || [];
  if (!payment || Number(payment.booking_id) !== Number(bookingId)) return 'unknown';
  if (payment.status === 'paid') return 'paid';
  const [booking] = await supa(env, 'service', 'GET', `/rest/v1/bookings?id=eq.${payment.booking_id}&select=status,checkout_expires_at`) || [];
  if (!booking || booking.status !== 'checkout_pending' || new Date(booking.checkout_expires_at) <= new Date()) return 'expired';

  const access = await paypalToken(cfg);
  let order;
  try {
    order = await paypal(cfg, access, 'POST', `/v2/checkout/orders/${enc}/capture`, undefined, `acc-capture-${orderId}`);
  } catch (e) {
    if (e.issue === 'ORDER_ALREADY_CAPTURED') order = await paypal(cfg, access, 'GET', `/v2/checkout/orders/${enc}`);
    else if (e.issue === 'ORDER_NOT_APPROVED') return 'not_approved';
    else if (['INSTRUMENT_DECLINED', 'PAYER_ACTION_REQUIRED', 'TRANSACTION_REFUSED', 'PAYER_CANNOT_PAY'].includes(e.issue)) return 'declined';
    else throw e;
  }
  const cap = order.purchase_units && order.purchase_units[0] && order.purchase_units[0].payments && order.purchase_units[0].payments.captures && order.purchase_units[0].payments.captures[0];
  if (!cap) throw new Error('PayPal returned no capture');
  if (cap.status === 'DECLINED' || cap.status === 'FAILED') return 'declined';
  if (cap.status !== 'COMPLETED') return 'pending';   // the PAYMENT.CAPTURE.COMPLETED webhook finishes it
  const result = await rpc(env, 'confirm_gateway_payment', {
    p_gateway: GATEWAY, p_event_id: `capture:${cap.id}`, p_booking_id: payment.booking_id, p_order_ref: orderId,
    p_payment_ref: cap.id, p_amount: Number(cap.amount.value), p_currency: cap.amount.currency_code,
  });
  if (result === 'late') { await refundLateCapture(env, cfg, payment.booking_id, cap.id, rpc); return 'refunded'; }
  return 'paid';
}
