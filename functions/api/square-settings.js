// /api/square-settings  (Authorization: Bearer <admin JWT>)
//   GET     -> { configured, enabled, mode, tokenSet, locationId, signatureKeySet, webhookUrl, location }
//   POST    { accessToken?, locationId?, signatureKey?, mode?, enabled? }  save; a blank/omitted field keeps
//           the stored value. New or changed credentials are tested against Square before they are stored.
//   DELETE  -> removes the saved credentials and turns Square off
// Admin only. The credentials sit encrypted in Supabase Vault (migration 0035) and this endpoint
// never returns the token or signature key, only set/not-set flags.
import { json, rpc } from '../_lib/stripe.js';
import { GATEWAY, adminUser, square, squareConfig, squareSupports } from '../_lib/square.js';

// What Square says about the location (name, country, currency), so a US test account is noticed.
async function locationInfo(cfg) {
  if (!cfg.accessToken || !cfg.locationId) return null;
  try {
    const { location: l } = await square(cfg, 'GET', `/v2/locations/${encodeURIComponent(cfg.locationId)}`);
    return l ? { name: l.name, country: l.country, currency: l.currency, status: l.status, currencySupported: squareSupports(l.currency) } : null;
  } catch (e) {
    // 401 = the token expired or was revoked: the card says so instead of showing nothing.
    return { error: e.status === 401 ? 'token_rejected' : 'unreachable', httpStatus: e.status || null };
  }
}

async function status(env, request) {
  const c = await squareConfig(env);
  return {
    configured: Boolean(c && c.accessToken && c.locationId),
    enabled: Boolean(c && c.enabled),
    mode: c ? c.mode : 'sandbox',
    tokenSet: Boolean(c && c.accessToken),
    locationId: c ? c.locationId : null,   // not a secret
    signatureKeySet: Boolean(c && c.signatureKey),
    webhookUrl: `${env.APP_URL || new URL(request.url).origin}/api/square-webhook`,
    location: c ? await locationInfo(c) : null,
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

    if (request.method === 'GET') return json(await status(env, request));

    if (request.method === 'DELETE') {
      await rpc(env, 'payment_gateway_clear', { p_gateway: GATEWAY });
      return json(await status(env, request));
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    let body = {};
    try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
    const accessToken = String(body.accessToken || '').trim();
    const locationId = String(body.locationId || '').trim();
    const signatureKey = String(body.signatureKey || '').trim();
    const mode = body.mode === 'live' || body.mode === 'sandbox' ? body.mode : null;
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : null;
    if (!accessToken && !locationId && !signatureKey && mode === null && enabled === null) return json({ error: 'Nothing to save' }, 400);
    if (accessToken && !/^[A-Za-z0-9_-]{20,}$/.test(accessToken)) return json({ error: 'That does not look like a Square access token' }, 400);
    if (locationId && !/^[A-Za-z0-9]{5,}$/.test(locationId)) return json({ error: 'That does not look like a Square location ID' }, 400);
    if (signatureKey && !/^[A-Za-z0-9_+=/-]{10,}$/.test(signatureKey)) return json({ error: 'That does not look like a Square webhook signature key' }, 400);

    const cur = (await squareConfig(env)) || { accessToken: '', locationId: '', signatureKey: '', mode: 'sandbox', enabled: false };
    const next = {
      accessToken: accessToken || cur.accessToken, locationId: locationId || cur.locationId,
      mode: mode || cur.mode,
    };
    if (enabled === true && !(next.accessToken && next.locationId)) {
      return json({ error: 'Save the access token and location ID before turning Square on' }, 400);
    }
    // Test the credentials whenever they, or the mode they are used in, change.
    if ((accessToken || locationId || (mode && mode !== cur.mode)) && next.accessToken && next.locationId) {
      try {
        const { location: l } = await square(next, 'GET', `/v2/locations/${encodeURIComponent(next.locationId)}`);
        if (!l || l.status !== 'ACTIVE') throw new Error('that location is not active');
      } catch (e) { return json({ error: `Square rejected those credentials in ${next.mode} mode: ${e.message}` }, 400); }
    }

    await rpc(env, 'payment_gateway_set', {
      p_gateway: GATEWAY,
      p_config: { access_token: accessToken, location_id: locationId, signature_key: signatureKey },
      p_mode: mode, p_enabled: enabled, p_user: user.id,
    });
    return json(await status(env, request));
  } catch (e) {
    return json({ error: e.message || 'Request failed' }, 500);
  }
}
