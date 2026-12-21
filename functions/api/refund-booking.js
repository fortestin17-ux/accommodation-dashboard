// POST /api/refund-booking  { bookingId? }  (Authorization: Bearer <user JWT>)
// Refunds, through Stripe, Stripe payments that a cancellation / decline left at 'refund_pending'
// (migration 0019). With bookingId: that booking's payment, for its customer or an admin.
// Without: every pending refund, admin only (also retries refunds that failed earlier).
// The amount is always the full payment; Stripe's idempotency key makes a retry harmless.
import { json, rpc, stripe, stripeConfigured, supa, withStripeConfig } from '../_lib/stripe.js';
import { GATEWAY as PAYPAL, paypal, paypalConfig, paypalHasCreds, paypalToken } from '../_lib/paypal.js';
import { GATEWAY as SQUARE, refundSquarePayment, squareConfig, squareHasCreds, toMinor } from '../_lib/square.js';

import { GATEWAY as EWAY, ewayConfig, ewayHasCreds, invoiceRef, refundEwayPayment } from '../_lib/eway.js';

export async function onRequestPost({ request, env: baseEnv }) {
  const env = await withStripeConfig(baseEnv);
  // PayPal refunds still work after PayPal is switched off in Settings, as long as its credentials exist.
  const ppCfg = await paypalConfig(baseEnv);
  const stripeOn = stripeConfigured(env);
  const paypalOn = paypalHasCreds(ppCfg);
  // Same for Square.
  const sqCfg = await squareConfig(baseEnv);
  const squareOn = squareHasCreds(sqCfg);
  // And eWAY.
  const ewCfg = await ewayConfig(baseEnv);
  const ewayOn = ewayHasCreds(ewCfg);
  if (!stripeOn && !paypalOn && !squareOn && !ewayOn) return json({ error: 'stripe_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  let bookingId = null;
  try {
    const body = await request.json();
    if (body && body.bookingId != null) bookingId = Number(body.bookingId);
  } catch { /* no body: sweep */ }
  if (bookingId !== null && (!Number.isInteger(bookingId) || bookingId <= 0)) return json({ error: 'Invalid booking' }, 400);

  try {
    if (bookingId !== null) {
      // RLS: a customer reads only their own booking; an admin (or staff granted the Bookings page) reads all.
      const [booking] = await supa(env, token, 'GET', `/rest/v1/bookings?id=eq.${bookingId}&select=id`) || [];
      if (!booking) return json({ error: 'Booking not found' }, 404);
    } else if (await supa(env, token, 'POST', '/rest/v1/rpc/page_access', { p: 'bookings' }) !== true) {
      return json({ error: 'Not authorized' }, 403);
    }

    const done = [];
    const failed = [];
    if (stripeOn) {
      const pending = await rpc(env, 'refund_pending_payments', { p_booking_id: bookingId }) || [];
      for (const p of pending) {
        try {
          const refund = await stripe(env, 'POST', '/refunds', { payment_intent: p.gateway_ref }, `acc-refund-${p.payment_id}`);
          await rpc(env, 'record_stripe_refund', { p_booking_id: p.booking_id, p_refund_id: refund.id });
          done.push(p.booking_id);
        } catch (e) {
          console.error('refund-booking', p.booking_id, e.message);
          failed.push(p.booking_id);
        }
      }
    }
    if (paypalOn) {
      const pending = await rpc(env, 'refund_pending_gateway_payments', { p_gateway: PAYPAL, p_booking_id: bookingId }) || [];
      if (pending.length) {
        try {
          const access = await paypalToken(ppCfg);
          for (const p of pending) {
            try {
              // empty body = refund the whole capture; the request id makes a retry harmless
              const refund = await paypal(ppCfg, access, 'POST', `/v2/payments/captures/${encodeURIComponent(p.gateway_ref)}/refund`, {}, `acc-refund-${p.payment_id}`);
              await rpc(env, 'record_gateway_refund', { p_gateway: PAYPAL, p_booking_id: p.booking_id, p_refund_id: refund.id });
              done.push(p.booking_id);
            } catch (e) {
              console.error('refund-booking paypal', p.booking_id, e.message);
              failed.push(p.booking_id);
            }
          }
        } catch (e) {
          console.error('refund-booking paypal auth', e.message);
          failed.push(...pending.map((p) => p.booking_id));
        }
      }
    }
    if (squareOn) {
      const pending = await rpc(env, 'refund_pending_gateway_payments', { p_gateway: SQUARE, p_booking_id: bookingId }) || [];
      for (const p of pending) {
        try {
          // whole payment; the key makes a retry harmless. PENDING (card refunds settle later) counts as accepted.
          const [bk] = await supa(env, 'service', 'GET', `/rest/v1/bookings?id=eq.${p.booking_id}&select=status`) || [];
          const reason = bk && bk.status === 'rejected' ? 'Booking declined' : 'Booking cancelled';
          const refund = await refundSquarePayment(sqCfg, p.gateway_ref, toMinor(p.amount, p.currency), p.currency, `acc-refund-${p.payment_id}`, reason);
          await rpc(env, 'record_gateway_refund', { p_gateway: SQUARE, p_booking_id: p.booking_id, p_refund_id: refund.id });
          done.push(p.booking_id);
        } catch (e) {
          console.error('refund-booking square', p.booking_id, e.message);
          failed.push(p.booking_id);
        }
      }
    }
    if (ewayOn) {
      const pending = await rpc(env, 'refund_pending_gateway_payments', { p_gateway: EWAY, p_booking_id: bookingId }) || [];
      for (const p of pending) {
        try {
          // whole payment; eWAY has no idempotency key but refuses a second full refund (MaxRefund)
          const refund = await refundEwayPayment(ewCfg, p.gateway_ref, toMinor(p.amount, p.currency), invoiceRef(p.booking_id));
          await rpc(env, 'record_gateway_refund', { p_gateway: EWAY, p_booking_id: p.booking_id, p_refund_id: refund.id });
          done.push(p.booking_id);
        } catch (e) {
          console.error('refund-booking eway', p.booking_id, e.message);
          failed.push(p.booking_id);
        }
      }
    }
    return json({ refunded: done, failed }, failed.length ? 502 : 200);
  } catch (e) {
    return json({ error: e.message || 'Refund failed' }, 500);
  }
}
