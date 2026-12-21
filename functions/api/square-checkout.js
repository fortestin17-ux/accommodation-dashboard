// POST /api/square-checkout  { bookingId }  (Authorization: Bearer <customer JWT>)
// Creates a Square payment link for a held booking and returns { url } for the guest to pay at. The
// amount always comes from the database. Square charges as soon as the guest pays, so the booking is
// confirmed by /api/square-confirm (on return) or the webhook; a payment that lands after the hold
// lapsed is refunded automatically.
import { json, rpc, supa } from '../_lib/stripe.js';
import { GATEWAY, square, squareConfig, squareReady, squareSupports, toMinor } from '../_lib/square.js';

export async function onRequestPost({ request, env }) {
  const cfg = await squareConfig(env);
  if (!squareReady(cfg)) return json({ error: 'square_not_configured' }, 503);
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
    if (!squareSupports(booking.currency)) return json({ error: `Square does not support ${booking.currency}` }, 400);

    const origin = env.APP_URL || new URL(request.url).origin;
    const amount = toMinor(booking.total_amount, booking.currency);
    const body = (key) => ({
      idempotency_key: key,
      order: {
        location_id: cfg.locationId,
        reference_id: String(booking.id),
        metadata: { booking_id: String(booking.id), booking_ref: String(booking.reference) },
        line_items: [{
          name: `Stay ${booking.check_in} to ${booking.check_out}`.slice(0, 500), quantity: '1',
          base_price_money: { amount, currency: booking.currency.toUpperCase() },
        }],
      },
      checkout_options: { redirect_url: `${origin}/book/?square=return&b=${booking.id}`, ask_for_shipping_address: false },
      payment_note: `Booking ${booking.reference}`.slice(0, 500),
    });
    // Same booking and amount -> same key -> Square hands back the same link (and order), so a guest who
    // comes back from the Square page without paying does not leave a second order behind.
    const key = `acc-b${booking.id}-${amount}-${booking.currency}`.toLowerCase();
    let link;
    try { link = (await square(cfg, 'POST', '/v2/online-checkout/payment-links', body(key))).payment_link; }
    catch (e) {
      if (e.code !== 'IDEMPOTENCY_KEY_REUSED') throw e;
      link = (await square(cfg, 'POST', '/v2/online-checkout/payment-links', body(`${key}-${Date.now()}`))).payment_link;
    }
    const url = link && (link.url || link.long_url);
    if (!link || !link.order_id || !url) throw new Error('Square did not return a payment link');

    // The hold is extended to cover the payment (same 31 minutes Stripe uses).
    const expiresAt = new Date(Date.now() + 31 * 60 * 1000).toISOString();
    await rpc(env, 'start_gateway_checkout', { p_booking_id: booking.id, p_gateway: GATEWAY, p_ref: link.order_id, p_expires_at: expiresAt });
    return json({ url });
  } catch (e) {
    console.error('square-checkout', bookingId, e.message);
    return json({ error: e.message || 'Checkout failed' }, 500);
  }
}
