// /api/manual-settings  (Authorization: Bearer <admin JWT>)
//   GET     -> { configured, enabled, accountName, bsb, accountNumber, payid, instructions, holdHours }
//   POST    { accountName?, bsb?, accountNumber?, payid?, instructions?, holdHours?, enabled? }
//           A field that is OMITTED keeps its value; an empty string clears it.
//   DELETE  -> removes the saved details and turns manual payment off
// Admin only. Unlike the card gateways nothing here is a secret (guests see these details), but it
// uses the same Vault-backed store (migration 0035) so there is one place for payment settings.
import { json, rpc } from '../_lib/stripe.js';
import { adminUser } from '../_lib/eway.js';
import { DEFAULT_HOLD_HOURS, GATEWAY, MAX_HOLD_HOURS, manualConfig, manualHasDetails } from '../_lib/manual.js';

const view = (c) => ({
  configured: manualHasDetails(c),
  enabled: Boolean(c && c.enabled),
  accountName: c ? c.accountName : '',
  bsb: c ? c.bsb : '',
  accountNumber: c ? c.accountNumber : '',
  payid: c ? c.payid : '',
  instructions: c ? c.instructions : '',
  holdHours: c ? c.holdHours : DEFAULT_HOLD_HOURS,
  updatedAt: c ? c.updatedAt : null,
});

const FIELDS = { accountName: 'account_name', bsb: 'bsb', accountNumber: 'account_number', payid: 'payid', instructions: 'instructions' };
const MAX_LEN = { accountName: 80, bsb: 12, accountNumber: 20, payid: 80, instructions: 1000 };

export async function onRequest({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'server_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  try {
    const user = await adminUser(env, token);
    if (!user) return json({ error: 'Not authorized' }, 403);

    if (request.method === 'GET') return json(view(await manualConfig(env)));
    if (request.method === 'DELETE') {
      await rpc(env, 'payment_gateway_clear', { p_gateway: GATEWAY });
      return json(view(null));
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
    if (!body || typeof body !== 'object') return json({ error: 'Invalid request' }, 400);

    const cur = view(await manualConfig(env));
    const next = { ...cur };
    for (const k of Object.keys(FIELDS)) {
      if (body[k] === undefined) continue;
      const v = String(body[k] ?? '').trim();
      if (v.length > MAX_LEN[k]) return json({ error: `${k} is too long (max ${MAX_LEN[k]})` }, 400);
      next[k] = v;
    }
    if (next.bsb && !/^\d{3}-?\d{3}$/.test(next.bsb)) return json({ error: 'BSB must be 6 digits, for example 062-000' }, 400);
    if (next.accountNumber && !/^[0-9 -]{4,20}$/.test(next.accountNumber)) return json({ error: 'Account number must be digits only' }, 400);
    if (body.holdHours !== undefined) {
      const h = Number(body.holdHours);
      if (!Number.isInteger(h) || h < 1 || h > MAX_HOLD_HOURS) return json({ error: `Hold must be a whole number of hours, 1-${MAX_HOLD_HOURS}` }, 400);
      next.holdHours = h;
    }
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : null;
    if (enabled === true && !manualHasDetails(next)) {
      return json({ error: 'Add bank details, a PayID or instructions before turning bank transfer on' }, 400);
    }

    // payment_gateway_set keeps the old value of an empty field, so a cleared field is stored as one
    // space (manualConfig trims it).
    const blank = (s) => (s === '' ? ' ' : s);
    await rpc(env, 'payment_gateway_set', {
      p_gateway: GATEWAY,
      p_config: {
        account_name: blank(next.accountName), bsb: blank(next.bsb), account_number: blank(next.accountNumber),
        payid: blank(next.payid), instructions: blank(next.instructions), hold_hours: String(next.holdHours),
      },
      p_mode: null,
      // switching off a gateway whose details were just cleared keeps the stored flag consistent
      p_enabled: enabled !== null ? enabled : (manualHasDetails(next) ? null : false),
      p_user: user.id,
    });
    return json(view(await manualConfig(env)));
  } catch (e) {
    return json({ error: e.message || 'Request failed' }, 500);
  }
}
