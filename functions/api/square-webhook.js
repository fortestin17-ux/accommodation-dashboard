// POST /api/square-webhook  (called by Square; verified with the subscription's signature key)
// Backup for /api/square-confirm: if the guest paid but never came back, payment.updated still confirms
// the booking. Confirming is idempotent (payment_events), so retries are harmless. A payment that
// arrives after the hold lapsed is refunded automatically.
// A refund that Square first accepted as PENDING and later failed (refund.updated) is written to the
// booking's history and the logs: it cannot be retried automatically (the same refund key would return
// the same failed refund), so someone refunds it in the Square dashboard.
// Subscribe to: payment.created, payment.updated and refund.updated.
import { json, rpc, supa } from '../_lib/stripe.js';
import { settleSquareOrder, squareConfig, squareHasCreds, verifySquareWebhook } from '../_lib/square.js';

export async function onRequestPost({ request, env }) {
  const cfg = await squareConfig(env);
  if (!squareHasCreds(cfg) || !cfg.signatureKey) return json({ error: 'square_not_configured' }, 503);
  const raw = await request.text();
  // Square signs the URL it was given in the dashboard, so rebuild exactly that URL.
  const url = `${env.APP_URL || new URL(request.url).origin}/api/square-webhook`;
  if (!(await verifySquareWebhook(cfg, url, raw, request.headers.get('x-square-hmacsha256-signature')))) {
    return json({ error: 'Invalid signature' }, 400);
  }
  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: 'Invalid payload' }, 400); }

  const refund = event.data && event.data.object && event.data.object.refund;
  if (event.type === 'refund.updated' && refund && /^(FAILED|REJECTED|CANCELED)$/.test(refund.status || '')) {
    try {
      const [p] = await supa(env, 'service', 'GET', `/rest/v1/payments?gateway=eq.square&gateway_ref=eq.${encodeURIComponent(refund.payment_id)}&select=booking_id`) || [];
      console.error('SQUARE REFUND FAILED - refund by hand in the Square dashboard', refund.id, 'payment', refund.payment_id, 'booking', p && p.booking_id, refund.status);
      if (p) await rpc(env, 'log_event', { p_booking: p.booking_id, p_type: 'square_refund_failed', p_payload: { refund: refund.id, status: refund.status } });
      return json({ received: true, flagged: refund.status });
    } catch (e) { console.error('square-webhook refund.updated', e.message); return json({ error: e.message }, 500); }
  }
  const payment = event.data && event.data.object && event.data.object.payment;
  if (!/^payment\.(created|updated)$/.test(event.type || '') || !payment || !payment.order_id) {
    return json({ received: true, ignored: 'not a payment event' });
  }
  if (payment.status !== 'COMPLETED') return json({ received: true, ignored: payment.status });
  try {
    const status = await settleSquareOrder(env, cfg, payment.order_id);
    return json({ received: true, status });
  } catch (e) {
    // 500 makes Square retry; an amount mismatch or unknown booking needs a person, see the logs.
    console.error('square-webhook', event.event_id, event.type, e.message);
    return json({ error: e.message }, 500);
  }
}
