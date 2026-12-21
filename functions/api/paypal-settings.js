// /api/paypal-settings  (Authorization: Bearer <admin JWT>)
//   GET     -> { configured, enabled, mode, clientId (masked), clientSecretSet, webhookIdSet, webhookUrl }
//   POST    { clientId?, clientSecret?, webhookId?, mode?, enabled? }  save; a blank/omitted field keeps
//           the stored value. New or changed credentials are tested against PayPal before they are stored.
//   DELETE  -> removes the saved credentials and turns PayPal off
// Admin only. The credentials sit encrypted in Supabase Vault (migration 0035) and this endpoint
// never returns one, only a masked tail and set/not-set flags.
import { json, rpc } from '../_lib/stripe.js';
import { GATEWAY, adminUser, paypalConfig, paypalToken } from '../_lib/paypal.js';

const maskId = (id) => (id ? `${id.slice(0, 4)}…${id.slice(-4)}` : null);

async function status(env, request) {
  const c = await paypalConfig(env);
  return {
    configured: Boolean(c && c.clientId && c.clientSecret),
    enabled: Boolean(c && c.enabled),
    mode: c ? c.mode : 'sandbox',
    clientId: c ? maskId(c.clientId) : null,
    clientSecretSet: Boolean(c && c.clientSecret),
    webhookIdSet: Boolean(c && c.webhookId),
    webhookUrl: `${env.APP_URL || new URL(request.url).origin}/api/paypal-webhook`,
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
    const clientId = String(body.clientId || '').trim();
    const clientSecret = String(body.clientSecret || '').trim();
    const webhookId = String(body.webhookId || '').trim();
    const mode = body.mode === 'live' || body.mode === 'sandbox' ? body.mode : null;
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : null;
    if (!clientId && !clientSecret && !webhookId && mode === null && enabled === null) return json({ error: 'Nothing to save' }, 400);
    if (clientId && !/^[A-Za-z0-9_-]{20,}$/.test(clientId)) return json({ error: 'That does not look like a PayPal Client ID' }, 400);
    if (clientSecret && !/^[A-Za-z0-9_-]{20,}$/.test(clientSecret)) return json({ error: 'That does not look like a PayPal Secret' }, 400);
    if (webhookId && !/^[A-Za-z0-9]{10,}$/.test(webhookId)) return json({ error: 'That does not look like a PayPal Webhook ID' }, 400);

    const cur = (await paypalConfig(env)) || { clientId: '', clientSecret: '', webhookId: '', mode: 'sandbox', enabled: false };
    const next = {
      clientId: clientId || cur.clientId, clientSecret: clientSecret || cur.clientSecret,
      mode: mode || cur.mode,
    };
    if (enabled === true && !(next.clientId && next.clientSecret)) {
      return json({ error: 'Save the Client ID and Secret before turning PayPal on' }, 400);
    }
    // Test the credentials whenever they, or the mode they are used in, change.
    if ((clientId || clientSecret || (mode && mode !== cur.mode)) && next.clientId && next.clientSecret) {
      try { await paypalToken(next); }
      catch (e) { return json({ error: `PayPal rejected those credentials in ${next.mode} mode: ${e.message}` }, 400); }
    }

    await rpc(env, 'payment_gateway_set', {
      p_gateway: GATEWAY,
      p_config: { client_id: clientId, client_secret: clientSecret, webhook_id: webhookId },
      p_mode: mode, p_enabled: enabled, p_user: user.id,
    });
    return json(await status(env, request));
  } catch (e) {
    return json({ error: e.message || 'Request failed' }, 500);
  }
}
