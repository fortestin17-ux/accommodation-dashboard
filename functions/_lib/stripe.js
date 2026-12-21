// Shared helpers for the Stripe Pages Functions. No SDK: plain fetch + Web Crypto, so there is
// nothing to pin or install. This file exports no onRequest handler, so it is not a route.

const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);

// numeric(12,2) amount -> Stripe's smallest unit (cents for USD, whole dong for VND).
export function toMinor(amount, currency) {
  return ZERO_DECIMAL.has(String(currency).toLowerCase()) ? Math.round(Number(amount)) : Math.round(Number(amount) * 100);
}
export function fromMinor(minor, currency) {
  return ZERO_DECIMAL.has(String(currency).toLowerCase()) ? Number(minor) : Number(minor) / 100;
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// Settings > Payments keys (kept in Supabase Vault, migration 0023) win over the Cloudflare variables,
// which stay as the fallback while a key is empty. Returns an env copy so the handlers below keep
// reading env.STRIPE_*. Missing functions (0023 not run) or a Supabase hiccup silently fall back.
export async function withStripeConfig(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return env;
  try {
    const [row] = await rpc(env, 'stripe_config_get', {}) || [];
    if (!row) return env;
    return { ...env, STRIPE_SECRET_KEY: row.secret_key || env.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: row.webhook_secret || env.STRIPE_WEBHOOK_SECRET };
  } catch { return env; }
}

export function stripeConfigured(env) {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_URL);
}

// Form-encoded call to the Stripe API (nested keys like line_items[0][quantity] are passed flat).
export async function stripe(env, method, path, params, idempotencyKey) {
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  let body;
  if (params) { body = new URLSearchParams(params).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(`https://api.stripe.com/v1${path}`, { method, headers, body });
  const data = await res.json();
  if (!res.ok) throw new Error(`Stripe ${res.status}: ${(data.error && data.error.message) || 'request failed'}`);
  return data;
}

// Supabase REST. `token` is the customer's JWT (RLS applies) or the service-role key (RPCs only
// the service role may call). Schema comes from SUPABASE_SCHEMA, default 'accommodation'.
export async function supa(env, token, method, path, body) {
  const schema = env.SUPABASE_SCHEMA || 'accommodation';
  const key = token === 'service' ? env.SUPABASE_SERVICE_ROLE_KEY : env.SUPABASE_ANON_KEY;
  const bearer = token === 'service' ? env.SUPABASE_SERVICE_ROLE_KEY : token;
  const res = await fetch(`${env.SUPABASE_URL}${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${bearer}`, 'content-type': 'application/json', 'Accept-Profile': schema, 'Content-Profile': schema },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error((data && data.message) || `Supabase ${res.status}`);
  return data;
}
export const rpc = (env, name, args) => supa(env, 'service', 'POST', `/rest/v1/rpc/${name}`, args);

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

// Verify the Stripe-Signature header (t=...,v1=...) against the raw body, 5 minute tolerance.
export async function verifyStripeSignature(rawBody, header, secret) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')).filter((p) => p.length === 2));
  const t = parts.t;
  const sigs = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${rawBody}`)));
  return sigs.some((s) => s.length === expected.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ expected.charCodeAt(i)), 0) === 0);
}
