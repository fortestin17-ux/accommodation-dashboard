// /api/stripe-settings  (Authorization: Bearer <admin JWT>)
//   GET     -> { configured, mode, source, secretKey (masked), webhookSecretSet, webhookUrl }
//   POST    { secretKey?, webhookSecret?, allowMockPayment? }  save; a blank/omitted field keeps the
//           stored value. The secret key is tested against Stripe before it is stored.
//           allowMockPayment=false is refused until Stripe is configured.
//   DELETE  -> clears the stored keys (the Cloudflare variables, if any, apply again)
// Admin only. Keys live in stripe_config (migration 0022), which only the service role can
// read; this endpoint never returns a stored secret, only a masked tail and set/not-set flags.
// The secrets themselves sit encrypted in Supabase Vault (migration 0023), reached only through
// the service-role-only functions stripe_config_get / _set / _clear.
import { json, rpc, stripe, supa, withStripeConfig } from '../_lib/stripe.js';
import { paypalConfig, paypalReady } from '../_lib/paypal.js';

const mask = (k) => (k ? `${k.slice(0, k.indexOf('_', k.indexOf('_') + 1) + 1)}…${k.slice(-4)}` : null);
const modeOf = (k) => (!k ? null : /^(sk|rk)_test_/.test(k) ? 'test' : 'live');

async function adminUser(env, token) {
  // an invalid or expired JWT makes the RPC itself fail: treat that as "not an admin", not a 500
  const isAdmin = await supa(env, token, 'POST', '/rest/v1/rpc/is_admin', {}).catch(() => false);
  if (isAdmin !== true) return null;
  const u = await (await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } })).json();
  return u && u.id ? u : null;
}

async function status(baseEnv, request) {
  const [row] = await rpc(baseEnv, 'stripe_config_get', {}) || [];
  const eff = await withStripeConfig(baseEnv);
  const fromDb = Boolean(row && (row.secret_key || row.webhook_secret));
  // a missing row counts as off: complete_mock_payment only runs when the value is exactly true
  const [mock] = await supa(baseEnv, 'service', 'GET', '/rest/v1/app_settings?key=eq.allow_mock_payment&select=value') || [];
  return {
    allowMockPayment: Boolean(mock && mock.value === true),
    configured: Boolean(eff.STRIPE_SECRET_KEY && eff.STRIPE_WEBHOOK_SECRET),
    mode: modeOf(eff.STRIPE_SECRET_KEY),
    source: fromDb ? 'settings' : (baseEnv.STRIPE_SECRET_KEY || baseEnv.STRIPE_WEBHOOK_SECRET) ? 'cloudflare' : 'none',
    secretKey: mask(eff.STRIPE_SECRET_KEY),
    webhookSecretSet: Boolean(eff.STRIPE_WEBHOOK_SECRET),
    updatedAt: row ? row.updated_at : null,
    webhookUrl: `${baseEnv.APP_URL || new URL(request.url).origin}/api/stripe-webhook`,
  };
}

export async function onRequest({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'server_not_configured' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Sign in required' }, 401);

  try {
    const user = await adminUser(env, token);
    if (!user) return json({ error: 'Not authorized' }, 403);

    if (request.method === 'GET') return json(await status(env, request));

    if (request.method === 'DELETE') {
      await rpc(env, 'stripe_config_clear', {});
      return json(await status(env, request));
    }

    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    let body = {};
    try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
    const secretKey = String(body.secretKey || '').trim();
    const webhookSecret = String(body.webhookSecret || '').trim();
    const toggle = typeof body.allowMockPayment === 'boolean' ? body.allowMockPayment : null;
    if (!secretKey && !webhookSecret && toggle === null) return json({ error: 'Nothing to save' }, 400);
    if (toggle === false && !(await status(env, request)).configured && !paypalReady(await paypalConfig(env))) {
      return json({ error: 'Connect a payment gateway first: with the simulated payment off and no gateway, nobody can pay' }, 400);
    }
    if (secretKey && !/^(sk|rk)_(test|live)_[A-Za-z0-9]{10,}$/.test(secretKey)) {
      return json({ error: 'The secret key must start with sk_test_, sk_live_, rk_test_ or rk_live_' }, 400);
    }
    if (webhookSecret && !/^whsec_[A-Za-z0-9+/=_-]{10,}$/.test(webhookSecret)) {
      return json({ error: 'The webhook signing secret must start with whsec_' }, 400);
    }
    if (secretKey) {
      try { await stripe({ STRIPE_SECRET_KEY: secretKey }, 'GET', '/checkout/sessions?limit=1'); }
      catch (e) { return json({ error: `Stripe rejected that key: ${e.message}` }, 400); }
    }

    if (secretKey || webhookSecret) {
      await rpc(env, 'stripe_config_set', { p_secret_key: secretKey || null, p_webhook_secret: webhookSecret || null, p_user: user.id });
    }
    if (toggle !== null) {
      const [row] = await supa(env, 'service', 'GET', '/rest/v1/app_settings?key=eq.allow_mock_payment&select=key') || [];
      if (row) await supa(env, 'service', 'PATCH', '/rest/v1/app_settings?key=eq.allow_mock_payment', { value: toggle });
      else await supa(env, 'service', 'POST', '/rest/v1/app_settings', { key: 'allow_mock_payment', value: toggle, admin_only: true });
    }
    return json(await status(env, request));
  } catch (e) {
    return json({ error: e.message || 'Request failed' }, 500);
  }
}
