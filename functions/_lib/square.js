// Shared helpers for the Square Pages Functions (Checkout API payment links, plain fetch, no SDK).
// This file exports no onRequest handler, so it is not a route. Credentials come from Settings >
// Payments (kept in Supabase Vault, migration 0035) and are never read from env.js.
import { rpc, supa } from './stripe.js';

export const GATEWAY = 'square';
export const SQUARE_VERSION = '2026-11-18';
const BASE = { sandbox: 'https://connect.squareupsandbox.com', live: 'https://connect.squareup.com' };

// Square sells in a handful of countries, so only their currencies work. Amounts are in the smallest
// unit (cents); JPY has none.
const SUPPORTED = new Set(['AUD', 'CAD', 'EUR', 'GBP', 'JPY', 'USD']);
const ZERO_DECIMAL = new Set(['JPY']);
export const squareSupports = (currency) => SUPPORTED.has(String(currency).toUpperCase());
export const toMinor = (amount, currency) =>
  ZERO_DECIMAL.has(String(currency).toUpperCase()) ? Math.round(Number(amount)) : Math.round(Number(amount) * 100);
export const fromMinor = (minor, currency) =>
  ZERO_DECIMAL.has(String(currency).toUpperCase()) ? Number(minor) : Number(minor) / 100;

// { accessToken, locationId, signatureKey, mode, enabled } from the Vault, or null when nothing is saved.
export async function squareConfig(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  try {
    const [row] = await rpc(env, 'payment_gateway_get', { p_gateway: GATEWAY }) || [];
    if (!row) return null;
    const c = row.config || {};
    return { accessToken: c.access_token || '', locationId: c.location_id || '', signatureKey: c.signature_key || '', mode: row.mode, enabled: row.enabled, updatedAt: row.updated_at };
  } catch { return null; }
}
// Ready to take payments: enabled, with an access token and a location. (The signature key is only
// needed by the webhook; confirming on return does not depend on it.)
export const squareReady = (cfg) => Boolean(cfg && cfg.enabled && cfg.accessToken && cfg.locationId);
// Credentials exist, enabled or not: refunds must keep working after an admin switches Square off.
export const squareHasCreds = (cfg) => Boolean(cfg && cfg.accessToken && cfg.locationId);

// JSON call to the Square API. Errors carry Square's error code (err.code) and the HTTP status.
export async function square(cfg, method, path, body) {
  const res = await fetch(`${BASE[cfg.mode] || BASE.sandbox}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.accessToken}`, 'Square-Version': SQUARE_VERSION, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { errors: [{ detail: text }] }; }
  if (!res.ok) {
    const e = data && data.errors && data.errors[0];
    const err = new Error(`Square ${res.status}: ${(e && (e.detail || e.code)) || 'request failed'}`);
    err.status = res.status;
    err.code = e && e.code;
    throw err;
  }
  return data;
}

// Square signs a webhook with HMAC-SHA256(signature key, notification URL + raw body), base64. The
// notification URL must be exactly the one registered in the Developer Dashboard.
export async function verifySquareWebhook(cfg, notificationUrl, rawBody, signature) {
  if (!cfg.signatureKey || !signature) return false;
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(cfg.signatureKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const sig = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
    return await crypto.subtle.verify('HMAC', key, sig, enc.encode(notificationUrl + rawBody));   // constant-time
  } catch { return false; }
}

// The signed-in admin (JWT checked through is_admin()), or null. An invalid JWT is "not an admin".
export async function adminUser(env, token) {
  const isAdmin = await supa(env, token, 'POST', '/rest/v1/rpc/is_admin', {}).catch(() => false);
  if (isAdmin !== true) return null;
  const u = await (await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } })).json();
  return u && u.id ? u : null;
}

// Refund a whole Square payment. The idempotency key makes every retry safe (max 45 characters).
export async function refundSquarePayment(cfg, paymentId, amountMinor, currency, key, reason) {
  const r = await square(cfg, 'POST', '/v2/refunds', {
    idempotency_key: key, payment_id: paymentId, reason: reason || 'Booking refund',
    amount_money: { amount: amountMinor, currency: String(currency).toUpperCase() },
  });
  const refund = r && r.refund;
  if (!refund || refund.status === 'REJECTED' || refund.status === 'FAILED') throw new Error('Square refund was not accepted');
  return refund;   // PENDING (card refunds settle later) counts as accepted
}

// Money was taken but the booking hold had lapsed (confirm_gateway_payment said 'late'): give it back.
// Square charges at once (there is no separate capture step), so unlike PayPal this can happen after a
// slow guest. The key makes every attempt idempotent; confirm_gateway_payment has already stored the
// event, so a failed refund would never be retried by a webhook redelivery, hence the retries here and
// the self-heal in settleSquareOrder.
export async function refundLatePayment(env, cfg, bookingId, paymentId, amountMinor, currency) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const refund = await refundSquarePayment(cfg, paymentId, amountMinor, currency, `acc-late-${bookingId}`, 'Booking hold expired before payment');
      await rpc(env, 'record_gateway_refund', { p_gateway: GATEWAY, p_booking_id: bookingId, p_refund_id: refund.id });
      return refund.id;
    } catch (e) {
      last = e;
      if (i < 2) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  console.error('LATE REFUND FAILED - refund Square payment by hand', paymentId, 'booking', bookingId, last && last.message);
  throw last;
}

// Look at a Square order (we stored its id as the payment's transaction_id) and, if it was paid, confirm
// the booking. Used by the return page (/api/square-confirm) and by the webhook, which is the backup for
// a guest who pays and closes the tab. Both use the same event id ("payment:<id>") so the second one is
// dismissed as a duplicate. Returns one of: 'unknown' (not ours), 'unpaid', 'declined', 'pending',
// 'paid', 'refunded' (paid late, money returned). Throws if a late refund fails or Square is unreachable.
export async function settleSquareOrder(env, cfg, orderId) {
  const enc = encodeURIComponent(orderId);
  const [row] = await supa(env, 'service', 'GET', `/rest/v1/payments?transaction_id=eq.${enc}&gateway=eq.${GATEWAY}&select=booking_id,status,gateway_ref`) || [];
  if (!row) return 'unknown';
  if (row.status === 'paid') return 'paid';

  const { order } = await square(cfg, 'GET', `/v2/orders/${enc}`);
  const tender = order && (order.tenders || [])[0];
  if (!tender || !tender.id) return 'unpaid';   // the guest has not paid (yet)
  const { payment } = await square(cfg, 'GET', `/v2/payments/${encodeURIComponent(tender.id)}`);
  if (!payment) return 'unpaid';
  if (payment.status === 'FAILED' || payment.status === 'CANCELED') return 'declined';
  if (payment.status !== 'COMPLETED') return 'pending';   // APPROVED etc.: the webhook finishes it

  const amountMinor = payment.amount_money.amount;
  const currency = payment.amount_money.currency;
  const result = await rpc(env, 'confirm_gateway_payment', {
    p_gateway: GATEWAY, p_event_id: `payment:${payment.id}`, p_booking_id: row.booking_id, p_order_ref: orderId,
    p_payment_ref: payment.id, p_amount: fromMinor(amountMinor, currency), p_currency: currency,
  });
  let late = result === 'late';
  if (result === 'duplicate') {
    // A repeat after a failed late refund: the event was stored but the money never went back.
    // 'failed' / 'checkout_pending' is what a late payment leaves behind; a paid-then-cancelled booking is
    // 'refund_pending' and is refunded by /api/refund-booking, so it is not touched here.
    const [p] = await supa(env, 'service', 'GET', `/rest/v1/payments?booking_id=eq.${row.booking_id}&gateway=eq.${GATEWAY}&select=status,gateway_ref`) || [];
    const [b] = await supa(env, 'service', 'GET', `/rest/v1/bookings?id=eq.${row.booking_id}&select=status`) || [];
    late = !!p && p.gateway_ref === payment.id && (p.status === 'failed' || p.status === 'checkout_pending') && !!b && b.status !== 'checkout_pending';
  }
  if (late) { await refundLatePayment(env, cfg, row.booking_id, payment.id, amountMinor, currency); return 'refunded'; }
  return 'paid';
}
