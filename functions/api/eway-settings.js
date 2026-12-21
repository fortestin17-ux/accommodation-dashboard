// /api/eway-settings  (Authorization: Bearer <admin JWT>)
//   GET     -> { configured, enabled, mode, apiKey (masked), apiPasswordSet }
//   POST    { apiKey?, apiPassword?, mode?, enabled? }  save; a blank/omitted field keeps the stored value.
//           New or changed credentials are tested against eWAY before they are stored.
//   DELETE  -> removes the saved credentials and turns eWAY off
// Admin only. The credentials sit encrypted in Supabase Vault (migration 0035) and this endpoint never
// returns one, only a masked tail and set/not-set flags.
import { json, rpc } from '../_lib/stripe.js';
import { GATEWAY, adminUser, ewayCheck, ewayConfig } from '../_lib/eway.js';

const maskId = (id) => (id ? `${id.slice(0, 4)}…${id.slice(-4)}` : null);

async function status(env) {
  const c = await ewayConfig(env);
  return {
    configured: Boolean(c && c.apiKey && c.apiPassword),
    enabled: Boolean(c && c.enabled),
    mode: c ? c.mode : 'sandbox',
    apiKey: c ? maskId(c.apiKey) : null,
    apiPasswordSet: Boolean(c && c.apiPassword),
    currency: c ? c.currency : 'AUD',
    updatedAt: c ? c.updatedAt : null,
  };
}

export async function onRequest({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'server_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s*/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  try {
    const user = await adminUser(env, token);
    if (!user) return json({ error: 'Not authorized' }, 403);

    if (request.method === 'GET') return json(await status(env));

    if (request.method === 'DELETE') {
      await rpc(env, 'payment_gateway_clear', { p_gateway: GATEWAY });
      return json(await status(env));
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    let body = {};
    try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
    const apiKey = String(body.apiKey || '').trim();
    const apiPassword = String(body.apiPassword || '').trim();
    const currency = String(body.currency || '').trim().toUpperCase();
    const mode = body.mode === 'live' || body.mode === 'sandbox' ? body.mode : null;
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : null;
    if (currency && !/^[A-Z]{3}$/.test(currency)) return json({ error: 'Currency must be a 3-letter code such as AUD' }, 400);
    if (!apiKey && !apiPassword && !currency && mode === null && enabled === null) return json({ error: 'Nothing to save' }, 400);
    if (apiKey && !/^[A-Za-z0-9+/=_-]{30,}$/.test(apiKey)) return json({ error: 'That does not look like an eWAY API key' }, 400);
    if (apiPassword && !/^\S{6,64}$/.test(apiPassword)) return json({ error: 'That does not look like an eWAY API password' }, 400);

    const cur = (await ewayConfig(env)) || { apiKey: '', apiPassword: '', mode: 'sandbox', enabled: false };
    const next = { apiKey: apiKey || cur.apiKey, apiPassword: apiPassword || cur.apiPassword, mode: mode || cur.mode };
    if (enabled === true && !(next.apiKey && next.apiPassword)) {
      return json({ error: 'Save the API key and password before turning eWAY on' }, 400);
    }
    // Test the credentials whenever they, or the mode they are used in, change.
    if ((apiKey || apiPassword || (mode && mode !== cur.mode)) && next.apiKey && next.apiPassword) {
      try { await ewayCheck(next); }
      catch (e) { return json({ error: `eWAY rejected those credentials in ${next.mode} mode: ${e.message}` }, 400); }
    }

    await rpc(env, 'payment_gateway_set', {
      p_gateway: GATEWAY,
      p_config: { api_key: apiKey, api_password: apiPassword, currency },
      p_mode: mode, p_enabled: enabled, p_user: user.id,
    });
    return json(await status(env));
  } catch (e) {
    return json({ error: e.message || 'Request failed' }, 500);
  }
}
