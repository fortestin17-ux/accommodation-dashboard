// POST /api/eway-confirm  { bookingId }  (Authorization: Bearer <customer JWT>)
// Called by /book/ when eWAY sends the guest back (?eway=return&b=<booking id>). The redirect is not proof
// of payment, so this asks eWAY whether the booking's invoice reference was paid and confirms the booking.
// /api/eway-sweep is the backup for a guest who pays and closes the tab; both go through
// confirm_gateway_payment, which is idempotent.
import { json, supa } from '../_lib/stripe.js';
import { GATEWAY, ewayConfig, ewayHasCreds, settleEwayBooking } from '../_lib/eway.js';

export async function onRequestPost({ request, env }) {
  const cfg = await ewayConfig(env);
  if (!ewayHasCreds(cfg)) return json({ error: 'eway_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  let bookingId;
  try { bookingId = Number((await request.json()).bookingId); } catch { /* handled below */ }
  if (!Number.isInteger(bookingId) || bookingId <= 0) return json({ error: 'Invalid booking' }, 400);

  try {
    // RLS: a customer can only read their own payment, so someone else's booking id finds nothing.
    const [payment] = await supa(env, token, 'GET',
      `/rest/v1/payments?booking_id=eq.${bookingId}&gateway=eq.${GATEWAY}&select=transaction_id,status`) || [];
    if (!payment || !payment.transaction_id) return json({ error: 'Payment not found' }, 404);
    if (payment.status === 'paid') return json({ status: 'paid' });

    let status;
    try { status = await settleEwayBooking(env, cfg, bookingId); }
    catch (e) {
      // They WERE charged, the hold had lapsed and the refund failed; the next confirm or sweep retries it.
      console.error('eway-confirm', bookingId, e.message);
      if (/refund/i.test(e.message)) return json({ status: 'refund_pending' }, 409);
      if (/does not match/i.test(e.message)) return json({ error: 'Payment amount does not match the booking' }, 409);
      throw e;
    }
    if (status === 'paid') return json({ status: 'paid' });
    if (status === 'refunded') return json({ status: 'refunded' }, 409);
    if (status === 'declined') return json({ status: 'declined', error: 'eWAY could not take the payment' }, 402);
    return json({ status: 'not_paid', error: 'The eWAY payment was not completed' }, 409);   // unpaid / unknown
  } catch (e) {
    console.error('eway-confirm', bookingId, e.message);
    return json({ error: e.message || 'Confirm failed' }, 500);
  }
}
