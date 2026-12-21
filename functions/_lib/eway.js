// Shared helpers for the eWAY Pages Functions (Rapid API, Responsive Shared Page, plain fetch, no SDK).
// This file exports no onRequest handler, so it is not a route. Credentials come from Settings >
// Payments (kept in Supabase Vault, migration 0035) and are never read from env.js.
// eWAY has no webhook: a booking is confirmed on return (/api/eway-confirm) or by /api/eway-sweep.
import { rpc, supa } from './stripe.js';
import { fromMinor } from './square.js';

export const GATEWAY = 'eway';
const BASE = { sandbox: 'https://api.sandbox.ewaypayments.com', live: 'https://api.ewaypayments.com' };
const API_VERSION = '47';

// An eWAY merchant account takes one currency; this is the list the API accepts, the account itself may
// still refuse (the checkout then reports eWAY's message).
const SUPPORTED = new Set(['AUD', 'NZD', 'USD', 'GBP', 'EUR', 'SGD', 'HKD', 'CAD']);
export const ewaySupports = (currency) => SUPPORTED.has(String(currency).toUpperCase());
export const invoiceRef = (bookingId) => `acc-b${bookingId}`;

// { apiKey, apiPassword, mode, enabled } from the Vault, or null when nothing is saved.
export async function ewayConfig(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  try {
    const [row] = await rpc(env, 'payment_gateway_get', { p_gateway: GATEWAY }) || [];
    if (!row) return null;
    const c = row.config || {};
    return { apiKey: c.api_key || '', apiPassword: c.api_password || '', currency: (c.currency || 'AUD').toUpperCase(), mode: row.mode, enabled: row.enabled, updatedAt: row.updated_at };
  } catch { return null; }
}
export const ewayReady = (cfg) => Boolean(cfg && cfg.enabled && cfg.apiKey && cfg.apiPassword);
// Credentials exist, enabled or not: confirming and refunding must keep working after an admin switches eWAY off.
export const ewayHasCreds = (cfg) => Boolean(cfg && cfg.apiKey && cfg.apiPassword);

export const ewayBase = (cfg) => BASE[cfg.mode] || BASE.sandbox;
export const ewayHeaders = (cfg) => ({ Authorization: 'Basic ' + btoa(`${cfg.apiKey}:${cfg.apiPassword}`), 'X-EWAY-APIVERSION': API_VERSION });

export async function adminUser(env, token) {
  const isAdmin = await supa(env, token, 'POST', '/rest/v1/rpc/is_admin', {}).catch(() => false);
  if (isAdmin !== true) return null;
  const u = await (await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } })).json();
  return u && u.id ? u : null;
}

// JSON call to eWAY. eWAY answers 200 even for a refused call and reports it in Errors, so that is raised here.
export async function eway(cfg, method, path, body) {
  const res = await fetch(`${BASE[cfg.mode] || BASE.sandbox}${path}`, {
    method,
    headers: { Authorization: 'Basic ' + btoa(`${cfg.apiKey}:${cfg.apiPassword}`), 'content-type': 'application/json', 'X-EWAY-APIVERSION': API_VERSION },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { Errors: text }; }
  if (res.status === 401 || res.status === 403) throw new Error(`eWAY ${res.status}: the API key or password was rejected`);
  if (!res.ok) throw new Error(`eWAY ${res.status}: ${(data && data.Errors) || 'request failed'}`);
  if (data && data.Errors) {
    const err = new Error(`eWAY: ${data.Errors}`);
    err.code = String(data.Errors).split(',')[0];
    throw err;
  }
  return data;
}

// Cheap call that proves a key + password pair: eWAY answers 401 for bad credentials and 404 (unknown
// access code) for good ones.
export async function ewayCheck(cfg) {
  const res = await fetch(`${BASE[cfg.mode] || BASE.sandbox}/AccessCode/credential-check`, {
    headers: { Authorization: 'Basic ' + btoa(`${cfg.apiKey}:${cfg.apiPassword}`), 'X-EWAY-APIVERSION': API_VERSION },
  });
  if (res.status === 401 || res.status === 403) throw new Error('the API key or password was rejected');
  if (res.status >= 500) throw new Error(`eWAY ${res.status}`);
}

// Refund a whole payment (amount in minor units). eWAY has no idempotency key; a repeat is stopped by
// MaxRefund, so a second full refund is refused instead of paying twice.
// (The sandbox answered V6111 for refunds at first and accepted them about an hour later, with no change on our side.)
export async function refundEwayPayment(cfg, transactionId, amountMinor, ref) {
  let r = null;
  let err = null;
  try {
    r = await eway(cfg, 'POST', `/Transaction/${encodeURIComponent(transactionId)}/Refund`, {
      Refund: { TotalAmount: amountMinor, TransactionID: Number(transactionId), InvoiceReference: ref },
    });
  } catch (e) { err = e; }
  if (r && r.TransactionStatus === true) return { id: String(r.TransactionID) };
  // eWAY refused. If nothing is left to refund on that transaction the money is already back (refunded by hand
  // in MYeWAY, or by an earlier attempt whose answer was lost): treat it as done instead of retrying forever.
  try {
    const q = await eway(cfg, 'GET', `/Transaction/${encodeURIComponent(transactionId)}`);
    const t = q && q.Transactions && q.Transactions[0];
    if (t && t.TransactionStatus === true && Number(t.MaxRefund) === 0) return { id: `already-${transactionId}` };
  } catch { /* fall through to the original failure */ }
  if (err) throw err;
  throw new Error(`eWAY refund was not accepted${r && r.ResponseMessage ? ': ' + r.ResponseMessage : ''}`);
}

export async function refundLatePayment(env, cfg, bookingId, transactionId, amountMinor) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const refund = await refundEwayPayment(cfg, transactionId, amountMinor, invoiceRef(bookingId));
      await rpc(env, 'record_gateway_refund', { p_gateway: GATEWAY, p_booking_id: bookingId, p_refund_id: refund.id });
      return refund.id;
    } catch (e) {
      last = e;
      if (i < 2) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  console.error('LATE REFUND FAILED - refund eWAY transaction by hand', transactionId, 'booking', bookingId, last && last.message);
  throw last;
}

// Ask eWAY about the shared-page access code stored as the payment's transaction_id and, if it was paid,
// confirm the booking. Used by the return page (/api/eway-confirm) and by /api/eway-sweep (no webhook
// exists). Both use the same event id ("txn:<id>"), so the second is dismissed as a duplicate.
// (Looking a payment up by InvoiceReference was NOT used: after a refund attempt eWAY answered V6170 for
// a paid reference. The access code always answers.) Returns: 'unknown' (not ours), 'unpaid', 'declined',
// 'paid', 'refunded' (paid late, money returned). Throws if a late refund fails or eWAY is unreachable.
export async function settleEwayBooking(env, cfg, bookingId) {
  const [row] = await supa(env, 'service', 'GET', `/rest/v1/payments?booking_id=eq.${bookingId}&gateway=eq.${GATEWAY}&select=booking_id,status,transaction_id,gateway_ref,currency`) || [];
  if (!row || !row.transaction_id) return 'unknown';
  if (row.status === 'paid') return 'paid';
  if (row.status === 'refunded') return 'refunded';   // paid late (or cancelled) and already given back

  const res = await fetch(`${BASE[cfg.mode] || BASE.sandbox}/AccessCode/${encodeURIComponent(row.transaction_id)}`, {
    headers: { Authorization: 'Basic ' + btoa(`${cfg.apiKey}:${cfg.apiPassword}`), 'X-EWAY-APIVERSION': API_VERSION },
  });
  if (res.status === 404) return 'unpaid';   // eWAY has no result for this code (yet)
  if (!res.ok) throw new Error(`eWAY ${res.status}: could not check the payment`);
  const r = await res.json().catch(() => null);
  if (!r || !r.TransactionID) return 'unpaid';   // the guest has not submitted the page
  if (r.TransactionStatus !== true) return 'declined';

  const currency = String(row.currency || '').toUpperCase();
  const result = await rpc(env, 'confirm_gateway_payment', {
    p_gateway: GATEWAY, p_event_id: `txn:${r.TransactionID}`, p_booking_id: bookingId, p_order_ref: row.transaction_id,
    p_payment_ref: String(r.TransactionID), p_amount: fromMinor(r.TotalAmount, currency), p_currency: currency,
  });
  let late = result === 'late';
  if (result === 'duplicate') {
    // A repeat after a failed late refund: the event was stored but the money never went back.
    const [p] = await supa(env, 'service', 'GET', `/rest/v1/payments?booking_id=eq.${bookingId}&gateway=eq.${GATEWAY}&select=status,gateway_ref`) || [];
    const [b] = await supa(env, 'service', 'GET', `/rest/v1/bookings?id=eq.${bookingId}&select=status`) || [];
    late = !!p && p.gateway_ref === String(r.TransactionID) && (p.status === 'failed' || p.status === 'checkout_pending') && !!b && b.status !== 'checkout_pending';
  }
  if (late) { await refundLatePayment(env, cfg, bookingId, r.TransactionID, r.TotalAmount); return 'refunded'; }
  return 'paid';
}
