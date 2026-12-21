// POST /api/eway-checkout  { bookingId }  (Authorization: Bearer <customer JWT>)
// Creates an eWAY shared payment page for a held booking and returns { url } for the guest to pay at.
// The amount always comes from the database. eWAY charges as soon as the guest pays, so the booking is
// confirmed by /api/eway-confirm (on return) or /api/eway-sweep (eWAY has no webhook); a payment that
// lands after the hold lapsed is refunded automatically.
import { json, rpc, supa } from '../_lib/stripe.js';
import { GATEWAY, eway, ewayBase, ewayConfig, ewayHeaders, ewayReady, ewaySupports, invoiceRef } from '../_lib/eway.js';
import { toMinor } from '../_lib/square.js';

export async function onRequestPost({ request, env }) {
  const cfg = await ewayConfig(env);
  if (!ewayReady(cfg)) return json({ error: 'eway_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  let bookingId;
  try { bookingId = Number((await request.json()).bookingId); } catch { /* handled below */ }
  if (!Number.isInteger(bookingId) || bookingId <= 0) return json({ error: 'Invalid booking' }, 400);

  try {
    // RLS: a customer can only read their own booking.
    const [booking] = await supa(env, token, 'GET',
      `/rest/v1/bookings?id=eq.${bookingId}&select=id,reference,status,total_amount,currency,checkout_expires_at,check_in,check_out`) || [];
    if (!booking) return json({ error: 'Booking not found' }, 404);
    if (booking.status !== 'checkout_pending' || new Date(booking.checkout_expires_at) <= new Date()) {
      return json({ error: 'Booking is not awaiting payment (it may have expired)' }, 409);
    }
    if (!ewaySupports(booking.currency) || booking.currency.toUpperCase() !== cfg.currency) return json({ error: `eWAY does not take ${booking.currency} on this account` }, 400);

    // A page the guest already paid on must not be paid twice: confirm picks it up instead.
    const [prev] = await supa(env, token, 'GET', `/rest/v1/payments?booking_id=eq.${bookingId}&gateway=eq.${GATEWAY}&select=transaction_id`) || [];
    if (prev && prev.transaction_id) {
      const chk = await fetch(`${ewayBase(cfg)}/AccessCode/${encodeURIComponent(prev.transaction_id)}`, { headers: ewayHeaders(cfg) });
      const old = chk.ok ? await chk.json().catch(() => null) : null;
      if (old && old.TransactionID && old.TransactionStatus === true) return json({ error: 'This booking has already been paid' }, 409);
    }

    const origin = env.APP_URL || new URL(request.url).origin;
    const ref = invoiceRef(booking.id);
    const page = await eway(cfg, 'POST', '/AccessCodesShared', {
      Payment: {
        TotalAmount: toMinor(booking.total_amount, booking.currency),
        InvoiceReference: ref,
        InvoiceDescription: `Stay ${booking.check_in} to ${booking.check_out} (${booking.reference})`.slice(0, 64),
        CurrencyCode: booking.currency.toUpperCase(),
      },
      RedirectUrl: `${origin}/book/?eway=return&b=${booking.id}`,
      CancelUrl: `${origin}/book/?eway=cancel&b=${booking.id}`,
      Method: 'ProcessPayment',
      TransactionType: 'Purchase',
      HeaderText: 'Booking payment',
    });
    if (!page || !page.SharedPaymentUrl) throw new Error('eWAY did not return a payment page');

    // The hold is extended to cover the payment (same 31 minutes Stripe uses). The access code is what we ask
    // eWAY about later (eway-confirm and the sweep), so it is stored as the payment's transaction_id.
    const expiresAt = new Date(Date.now() + 31 * 60 * 1000).toISOString();
    await rpc(env, 'start_gateway_checkout', { p_booking_id: booking.id, p_gateway: GATEWAY, p_ref: page.AccessCode, p_expires_at: expiresAt });
    return json({ url: page.SharedPaymentUrl });
  } catch (e) {
    console.error('eway-checkout', bookingId, e.message);
    return json({ error: e.message || 'Checkout failed' }, 500);
  }
}
