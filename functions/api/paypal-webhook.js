// POST /api/paypal-webhook  (called by PayPal; verified through PayPal's verify-webhook-signature API)
// Backup for /api/paypal-capture: if the buyer's browser never returned, PAYMENT.CAPTURE.COMPLETED
// still confirms the booking. Every event is recorded once (payment_events), so retries are
// harmless. A payment that arrives after the hold lapsed is refunded automatically.
import { json, rpc, supa } from '../_lib/stripe.js';
import { GATEWAY, captureApprovedOrder, paypalConfig, paypalHasCreds, refundLateCapture, verifyPaypalWebhook } from '../_lib/paypal.js';

export async function onRequestPost({ request, env }) {
  const cfg = await paypalConfig(env);
  if (!paypalHasCreds(cfg) || !cfg.webhookId) return json({ error: 'paypal_not_configured' }, 503);
  const raw = await request.text();
  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: 'Invalid payload' }, 400); }
  try {
    if (!(await verifyPaypalWebhook(cfg, request.headers, event))) return json({ error: 'Invalid signature' }, 400);
  } catch (e) {
    console.error('paypal-webhook verify', e.message);
    return json({ error: 'Could not verify' }, 500);   // PayPal retries
  }

  const r = event.resource || {};

  // Buyer approved at PayPal. The money is only taken when we capture, so if the buyer never came back to
  // the site (closed the tab, lost connection) nobody captures: do it here, while the hold is still on.
  if (event.event_type === 'CHECKOUT.ORDER.APPROVED') {
    const unit = (r.purchase_units && r.purchase_units[0]) || {};
    const bid = Number(unit.custom_id);
    if (!r.id || !Number.isInteger(bid) || bid <= 0) return json({ received: true, ignored: 'not ours' });
    try {
      const status = await captureApprovedOrder(env, cfg, r.id, bid);
      return json({ received: true, status });
    } catch (e) {
      console.error('paypal-webhook approved', event.id, r.id, e.message);
      return json({ error: e.message }, 500);   // PayPal retries; the capture is idempotent
    }
  }
  const bookingId = Number(r.custom_id);
  const orderId = r.supplementary_data && r.supplementary_data.related_ids && r.supplementary_data.related_ids.order_id;
  if (!Number.isInteger(bookingId) || bookingId <= 0 || !orderId) return json({ received: true, ignored: 'not ours' });

  try {
    if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
      const result = await rpc(env, 'confirm_gateway_payment', {
        p_gateway: GATEWAY, p_event_id: event.id, p_booking_id: bookingId, p_order_ref: orderId,
        p_payment_ref: r.id, p_amount: Number(r.amount.value), p_currency: r.amount.currency_code,
      });
      let late = result === 'late';
      if (result === 'duplicate') {
        // Redelivery after a failed late refund: the event was stored but the money never went back.
        const [p] = await supa(env, 'service', 'GET', `/rest/v1/payments?booking_id=eq.${bookingId}&gateway=eq.${GATEWAY}&select=status,gateway_ref`) || [];
        const [b] = await supa(env, 'service', 'GET', `/rest/v1/bookings?id=eq.${bookingId}&select=status`) || [];
        late = !!p && p.gateway_ref === r.id && p.status !== 'paid' && p.status !== 'refunded' && !!b && b.status !== 'checkout_pending';
      }
      if (late) await refundLateCapture(env, cfg, bookingId, r.id, rpc);
    } else if (event.event_type === 'PAYMENT.CAPTURE.DENIED') {
      await rpc(env, 'fail_gateway_payment', { p_gateway: GATEWAY, p_event_id: event.id, p_booking_id: bookingId, p_order_ref: orderId });
    }
    return json({ received: true });
  } catch (e) {
    // 500 makes PayPal retry; an amount mismatch or unknown booking needs a person, see the logs.
    console.error('paypal-webhook', event.id, event.event_type, e.message);
    return json({ error: e.message }, 500);
  }
}
