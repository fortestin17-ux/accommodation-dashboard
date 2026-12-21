// POST /api/square-confirm  { bookingId }  (Authorization: Bearer <customer JWT>)
// Called by /book/ when Square sends the guest back (?square=return&b=<booking id>). Square's redirect
// is not proof of payment, so this asks Square whether the order was paid and confirms the booking.
// The webhook (payment.updated) is the backup if the guest never comes back; both go through
// confirm_gateway_payment, which is idempotent.
import { json, supa } from '../_lib/stripe.js';
import { GATEWAY, settleSquareOrder, squareConfig, squareHasCreds } from '../_lib/square.js';

export async function onRequestPost({ request, env }) {
  const cfg = await squareConfig(env);
  if (!squareHasCreds(cfg)) return json({ error: 'square_not_configured' }, 503);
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
    try { status = await settleSquareOrder(env, cfg, payment.transaction_id); }
    catch (e) {
      // The only throw that matters to the guest: they WERE charged, the hold had lapsed and the refund failed.
      // Retries happen on the next confirm or webhook redelivery.
      console.error('square-confirm', bookingId, e.message);
      if (/refund/i.test(e.message)) return json({ status: 'refund_pending' }, 409);
      // confirm_gateway_payment refuses a different amount or currency; keep the database sentence (and the figures) off the page.
      if (/does not match/i.test(e.message)) return json({ error: 'Payment amount does not match the booking' }, 409);
      throw e;
    }
    if (status === 'paid') return json({ status: 'paid' });
    if (status === 'pending') return json({ status: 'pending' });
    if (status === 'refunded') return json({ status: 'refunded' }, 409);
    if (status === 'declined') return json({ status: 'declined', error: 'Square could not take the payment' }, 402);
    return json({ status: 'not_paid', error: 'The Square payment was not completed' }, 409);   // unpaid / unknown
  } catch (e) {
    console.error('square-confirm', bookingId, e.message);
    return json({ error: e.message || 'Confirm failed' }, 500);
  }
}
