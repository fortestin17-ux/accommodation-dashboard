// POST /api/paypal-capture  { orderId }  (Authorization: Bearer <customer JWT>)
// Called by /book/ when PayPal sends the buyer back (?paypal=return&token=<order id>). Captures the
// approved order, then records it. The money only moves here, so a booking whose hold has lapsed
// is refused BEFORE capturing (nothing to refund). The PAYMENT.CAPTURE.COMPLETED webhook is the
// backup if this response is lost; both go through confirm_gateway_payment, which is idempotent.
import { json, rpc, supa } from '../_lib/stripe.js';
import { GATEWAY, paypal, paypalConfig, paypalHasCreds, paypalToken, refundLateCapture } from '../_lib/paypal.js';

export async function onRequestPost({ request, env }) {
  const cfg = await paypalConfig(env);
  if (!paypalHasCreds(cfg)) return json({ error: 'paypal_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  let orderId = '';
  try { orderId = String((await request.json()).orderId || ''); } catch { /* handled below */ }
  if (!/^[A-Za-z0-9-]{8,64}$/.test(orderId)) return json({ error: 'Invalid order' }, 400);

  try {
    // RLS: a customer can only read their own payment, so someone else's order id finds nothing.
    const [payment] = await supa(env, token, 'GET',
      `/rest/v1/payments?transaction_id=eq.${encodeURIComponent(orderId)}&gateway=eq.${GATEWAY}&select=booking_id,status`) || [];
    if (!payment) return json({ error: 'Order not found' }, 404);
    if (payment.status === 'paid') return json({ status: 'paid' });

    const [booking] = await supa(env, token, 'GET', `/rest/v1/bookings?id=eq.${payment.booking_id}&select=id,status,checkout_expires_at`) || [];
    if (!booking || booking.status !== 'checkout_pending' || new Date(booking.checkout_expires_at) <= new Date()) {
      return json({ status: 'expired', error: 'The booking hold has expired, so you were not charged' }, 409);
    }

    const access = await paypalToken(cfg);
    let order;
    try {
      order = await paypal(cfg, access, 'POST', `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, undefined, `acc-capture-${orderId}`);
    } catch (e) {
      if (e.issue === 'ORDER_ALREADY_CAPTURED') order = await paypal(cfg, access, 'GET', `/v2/checkout/orders/${encodeURIComponent(orderId)}`);
      else if (e.issue === 'ORDER_NOT_APPROVED') return json({ status: 'not_approved', error: 'The PayPal payment was not approved' }, 409);
      // The buyer's funding source was refused: nothing was charged and the hold stays on, so they can try again.
      else if (['INSTRUMENT_DECLINED', 'PAYER_ACTION_REQUIRED', 'TRANSACTION_REFUSED', 'PAYER_CANNOT_PAY'].includes(e.issue)) return json({ status: 'declined', error: 'PayPal could not take the payment' }, 402);
      else throw e;
    }

    const cap = order.purchase_units && order.purchase_units[0] && order.purchase_units[0].payments && order.purchase_units[0].payments.captures && order.purchase_units[0].payments.captures[0];
    if (!cap) throw new Error('PayPal returned no capture');
    if (cap.status === 'DECLINED' || cap.status === 'FAILED') return json({ status: 'declined', error: 'PayPal could not take the payment' }, 402);
    if (cap.status !== 'COMPLETED') return json({ status: 'pending' });   // e.g. under review: the webhook finishes it

    const result = await rpc(env, 'confirm_gateway_payment', {
      p_gateway: GATEWAY, p_event_id: `capture:${cap.id}`, p_booking_id: payment.booking_id, p_order_ref: orderId,
      p_payment_ref: cap.id, p_amount: Number(cap.amount.value), p_currency: cap.amount.currency_code,
    });
    if (result === 'late') {
      // Money was taken after the hold lapsed. If the automatic refund fails too, say so plainly instead of a
      // raw error: the buyer WAS charged, and the PayPal webhook redelivery retries the refund.
      try { await refundLateCapture(env, cfg, payment.booking_id, cap.id, rpc); }
      catch { return json({ status: 'refund_pending' }, 409); }
      return json({ status: 'refunded' }, 409);
    }
    return json({ status: 'paid' });
  } catch (e) {
    console.error('paypal-capture', orderId, e.message);
    return json({ error: e.message || 'Capture failed' }, 500);
  }
}
