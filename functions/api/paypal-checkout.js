// POST /api/paypal-checkout  { bookingId }  (Authorization: Bearer <customer JWT>)
// Creates (or re-uses) a PayPal order for a held booking and returns { url } for the buyer to
// approve. The amount always comes from the database. Nothing is charged here: the order is only
// captured by /api/paypal-capture after the buyer comes back, and only while the hold is still on.
import { json, rpc, supa } from '../_lib/stripe.js';
import { GATEWAY, paypal, paypalAmount, paypalConfig, paypalReady, paypalSupports, paypalToken } from '../_lib/paypal.js';

const approveUrl = (order) => {
  const l = (order.links || []).find((x) => x.rel === 'payer-action' || x.rel === 'approve');
  return l ? l.href : null;
};

export async function onRequestPost({ request, env }) {
  const cfg = await paypalConfig(env);
  if (!paypalReady(cfg)) return json({ error: 'paypal_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  let bookingId;
  try { bookingId = Number((await request.json()).bookingId); } catch { /* handled below */ }
  if (!Number.isInteger(bookingId) || bookingId <= 0) return json({ error: 'Invalid booking' }, 400);

  try {
    // RLS: a customer can only read their own booking and its payment.
    const [booking] = await supa(env, token, 'GET',
      `/rest/v1/bookings?id=eq.${bookingId}&select=id,reference,status,total_amount,currency,checkout_expires_at,check_in,check_out`) || [];
    if (!booking) return json({ error: 'Booking not found' }, 404);
    if (booking.status !== 'checkout_pending' || new Date(booking.checkout_expires_at) <= new Date()) {
      return json({ error: 'Booking is not awaiting payment (it may have expired)' }, 409);
    }
    if (!paypalSupports(booking.currency)) return json({ error: `PayPal does not support ${booking.currency}` }, 400);
    const [payment] = await supa(env, token, 'GET', `/rest/v1/payments?booking_id=eq.${bookingId}&select=gateway,transaction_id,status`) || [];

    const access = await paypalToken(cfg);

    // Re-use an order the buyer has not finished instead of creating a second one.
    if (payment && payment.gateway === GATEWAY && payment.transaction_id) {
      try {
        const existing = await paypal(cfg, access, 'GET', `/v2/checkout/orders/${encodeURIComponent(payment.transaction_id)}`);
        const url = approveUrl(existing);
        if (['CREATED', 'PAYER_ACTION_REQUIRED', 'APPROVED'].includes(existing.status) && url) return json({ url });
      } catch { /* order gone or expired: create a new one below */ }
    }

    const origin = env.APP_URL || new URL(request.url).origin;
    const order = await paypal(cfg, access, 'POST', '/v2/checkout/orders', {
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: String(booking.id),
        custom_id: String(booking.id),
        description: `Stay ${booking.check_in} to ${booking.check_out} (${booking.reference})`.slice(0, 127),
        amount: { currency_code: booking.currency.toUpperCase(), value: paypalAmount(booking.total_amount, booking.currency) },
      }],
      payment_source: {
        paypal: {
          experience_context: {
            return_url: `${origin}/book/?paypal=return`,
            cancel_url: `${origin}/book/?paypal=cancel`,
            user_action: 'PAY_NOW',
            shipping_preference: 'NO_SHIPPING',
          },
        },
      },
    });
    const url = approveUrl(order);
    if (!order.id || !url) throw new Error('PayPal did not return an approval link');

    // The hold is extended to cover approval + capture (same 31 minutes Stripe uses).
    const expiresAt = new Date(Date.now() + 31 * 60 * 1000).toISOString();
    await rpc(env, 'start_gateway_checkout', { p_booking_id: booking.id, p_gateway: GATEWAY, p_ref: order.id, p_expires_at: expiresAt });
    return json({ url });
  } catch (e) {
    return json({ error: e.message || 'Checkout failed' }, 500);
  }
}
