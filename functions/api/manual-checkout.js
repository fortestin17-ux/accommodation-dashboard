// POST /api/manual-checkout  { bookingId }  (Authorization: Bearer <customer JWT>)
// The guest chose bank transfer / PayID / pay at property for a held booking. Nothing is charged:
// the hold is extended by the configured number of hours (start_gateway_checkout, migration 0035) and
// the payment instructions are returned with the booking reference. An admin later marks the booking
// paid (admin_mark_manual_paid, migration 0041). Safe to call again (the guest reopens the details).
import { json, rpc, supa } from '../_lib/stripe.js';
import { GATEWAY, manualConfig, manualReady } from '../_lib/manual.js';

export async function onRequestPost({ request, env }) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);
  let cfg;
  try { cfg = await manualConfig(env); } catch (e) { return json({ error: 'Checkout failed' }, 500); }
  if (!manualReady(cfg)) return json({ error: 'manual_not_configured' }, 503);

  let bookingId;
  try { bookingId = Number((await request.json()).bookingId); } catch { /* handled below */ }
  if (!Number.isInteger(bookingId) || bookingId <= 0) return json({ error: 'Invalid booking' }, 400);

  try {
    // RLS: a customer can only read their own booking.
    const [booking] = await supa(env, token, 'GET',
      `/rest/v1/bookings?id=eq.${bookingId}&select=id,reference,status,total_amount,currency,checkout_expires_at`) || [];
    if (!booking) return json({ error: 'Booking not found' }, 404);
    if (booking.status !== 'checkout_pending' || new Date(booking.checkout_expires_at) <= new Date()) {
      return json({ error: 'Booking is not awaiting payment (it may have expired)' }, 409);
    }

    // Extend only on the first call: asking again must not push the deadline out forever.
    const [prev] = await supa(env, token, 'GET', `/rest/v1/payments?booking_id=eq.${bookingId}&select=gateway,transaction_id`) || [];
    let expiresAt = booking.checkout_expires_at;
    if (!(prev && prev.gateway === GATEWAY && prev.transaction_id)) {
      expiresAt = new Date(Date.now() + cfg.holdHours * 3600 * 1000).toISOString();
      await rpc(env, 'start_gateway_checkout', { p_booking_id: booking.id, p_gateway: GATEWAY, p_ref: booking.reference, p_expires_at: expiresAt });
    }
    return json({
      reference: booking.reference,
      amount: booking.total_amount,
      currency: booking.currency,
      expiresAt,
      accountName: cfg.accountName, bsb: cfg.bsb, accountNumber: cfg.accountNumber,
      payid: cfg.payid, instructions: cfg.instructions,
    });
  } catch (e) {
    console.error('manual-checkout', bookingId, e.message);
    return json({ error: e.message || 'Checkout failed' }, 500);
  }
}
