// POST /api/create-checkout  { bookingId }  (Authorization: Bearer <customer JWT>)
// Creates (or re-uses) a Stripe Checkout Session for a held booking and returns { url }.
// The amount always comes from the database, never from the browser. Returns 503
// { error: 'stripe_not_configured' } until the Stripe secrets are set, so /book/ can fall back
// to the simulated payment while that is still allowed.
import { json, rpc, stripe, stripeConfigured, supa, toMinor, withStripeConfig } from '../_lib/stripe.js';

export async function onRequestPost({ request, env: baseEnv }) {
  const env = await withStripeConfig(baseEnv);
  if (!stripeConfigured(env)) return json({ error: 'stripe_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  let bookingId;
  try { bookingId = Number((await request.json()).bookingId); } catch { /* handled below */ }
  if (!Number.isInteger(bookingId) || bookingId <= 0) return json({ error: 'Invalid booking' }, 400);

  try {
    // RLS: a customer can only read their own booking and its payment.
    const [booking] = await supa(env, token, 'GET',
      `/rest/v1/bookings?id=eq.${bookingId}&select=id,reference,status,total_amount,currency,checkout_expires_at,check_in,check_out,guest_name`) || [];
    if (!booking) return json({ error: 'Booking not found' }, 404);
    if (booking.status !== 'checkout_pending' || new Date(booking.checkout_expires_at) <= new Date()) {
      return json({ error: 'Booking is not awaiting payment (it may have expired)' }, 409);
    }
    const [payment] = await supa(env, token, 'GET', `/rest/v1/payments?booking_id=eq.${bookingId}&select=transaction_id,status`) || [];

    // Re-use an open session instead of creating a second one (the webhook matches on the id).
    if (payment && payment.transaction_id && payment.transaction_id.startsWith('cs_')) {
      const existing = await stripe(env, 'GET', `/checkout/sessions/${payment.transaction_id}`);
      if (existing.status === 'open' && existing.url) return json({ url: existing.url });
    }

    const user = await (await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } })).json();
    const origin = env.APP_URL || new URL(request.url).origin;
    const expiresAt = Math.floor(Date.now() / 1000) + 31 * 60;   // Stripe minimum is 30 minutes
    const session = await stripe(env, 'POST', '/checkout/sessions', {
      mode: 'payment',
      client_reference_id: String(booking.id),
      'metadata[booking_id]': String(booking.id),
      'metadata[reference]': booking.reference,
      ...(user && user.email ? { customer_email: user.email } : {}),
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': booking.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(toMinor(booking.total_amount, booking.currency)),
      'line_items[0][price_data][product_data][name]': `Stay ${booking.check_in} to ${booking.check_out} (${booking.reference})`,
      success_url: `${origin}/book/?paid=${booking.id}`,
      cancel_url: `${origin}/book/`,
      expires_at: String(expiresAt),
    });

    await rpc(env, 'start_stripe_checkout', { p_booking_id: booking.id, p_session_id: session.id, p_expires_at: new Date(expiresAt * 1000).toISOString() });
    return json({ url: session.url });
  } catch (e) {
    return json({ error: e.message || 'Checkout failed' }, 500);
  }
}
