// POST /api/eway-sweep  (Authorization: Bearer <admin JWT>  OR  header x-sweep-key = env.EWAY_SWEEP_KEY)
// eWAY has no webhook, so this is the backup for a guest who paid and closed the tab: it asks eWAY about
// every eWAY payment still 'checkout_pending' (held bookings, plus ones that lapsed in the last 2 days so a
// late payment is refunded) and confirms or refunds them. Safe to run as often as you like: settling is
// idempotent. Pages Functions have no cron, so call it from a scheduled Worker / any cron with the key,
// or let an admin press it. Returns { checked, paid, refunded, failed }.
import { json, supa } from '../_lib/stripe.js';
import { GATEWAY, adminUser, ewayConfig, ewayHasCreds, settleEwayBooking } from '../_lib/eway.js';

export async function onRequestPost({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'server_not_configured' }, 503);
  const cfg = await ewayConfig(env);
  if (!ewayHasCreds(cfg)) return json({ error: 'eway_not_configured' }, 503);

  const key = request.headers.get('x-sweep-key') || '';
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  const keyOk = Boolean(env.EWAY_SWEEP_KEY) && key.length > 0 && key === env.EWAY_SWEEP_KEY;
  if (!keyOk) {
    if (!token) return json({ error: 'Sign in required' }, 401);
    if (!(await adminUser(env, token))) return json({ error: 'Not authorized' }, 403);
  }

  try {
    const since = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
    const rows = await supa(env, 'service', 'GET',
      `/rest/v1/payments?gateway=eq.${GATEWAY}&status=in.(checkout_pending,failed)&created_at=gte.${encodeURIComponent(since)}&select=booking_id&order=id.asc&limit=200`) || [];
    const out = { checked: 0, paid: 0, refunded: 0, failed: 0 };
    for (const r of rows) {
      out.checked++;
      try {
        const s = await settleEwayBooking(env, cfg, r.booking_id);
        if (s === 'paid') out.paid++;
        else if (s === 'refunded') out.refunded++;
      } catch (e) {
        console.error('eway-sweep', r.booking_id, e.message);
        out.failed++;
      }
    }
    return json(out);
  } catch (e) {
    return json({ error: e.message || 'Sweep failed' }, 500);
  }
}
