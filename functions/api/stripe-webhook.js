// POST /api/stripe-webhook  (called by Stripe, signature-verified, no user JWT)
// Stripe confirms payment here; the browser redirect never does. Every event is recorded once
// (stripe_events) so retries are harmless. A payment that arrives after the hold lapsed is
// refunded automatically instead of confirming a room that may have been re-booked.
import { fromMinor, json, rpc, stripe, stripeConfigured, verifyStripeSignature, withStripeConfig } from '../_lib/stripe.js';

export async function onRequestPost({ request, env: baseEnv }) {
  const env = await withStripeConfig(baseEnv);
  if (!stripeConfigured(env)) return json({ error: 'stripe_not_configured' }, 503);
  const raw = await request.text();
  if (!(await verifyStripeSignature(raw, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET))) {
    return json({ error: 'Invalid signature' }, 400);
  }
  const event = JSON.parse(raw);
  const s = event.data && event.data.object;
  const bookingId = s && Number(s.client_reference_id || (s.metadata && s.metadata.booking_id));

  try {
    if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
      if (s.payment_status !== 'paid') return json({ received: true, ignored: 'unpaid' });   // async method still pending
      const result = await rpc(env, 'confirm_stripe_payment', {
        p_event_id: event.id, p_booking_id: bookingId, p_session_id: s.id,
        p_payment_intent: s.payment_intent, p_amount: fromMinor(s.amount_total, s.currency), p_currency: s.currency,
      });
      if (result === 'late') {
        const refund = await stripe(env, 'POST', '/refunds', { payment_intent: s.payment_intent }, `acc-late-refund-${s.id}`);
        await rpc(env, 'record_stripe_refund', { p_booking_id: bookingId, p_refund_id: refund.id });
      }
    } else if (['checkout.session.expired', 'checkout.session.async_payment_failed'].includes(event.type)) {
      await rpc(env, 'fail_stripe_payment', { p_event_id: event.id, p_booking_id: bookingId, p_session_id: s.id });
    }
    return json({ received: true });
  } catch (e) {
    // 500 makes Stripe retry; an amount mismatch or unknown booking needs a human, see the logs.
    console.error('stripe-webhook', event.id, event.type, e.message);
    return json({ error: e.message }, 500);
  }
}
