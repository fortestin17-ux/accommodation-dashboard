// Shared helpers for manual payment (bank transfer / PayID / pay at property). No provider and no
// outside call: the guest pays by their own means, an admin marks it paid (migration 0041).
// This file exports no onRequest handler, so it is not a route. The settings sit in the same
// gateway table as the others (payment_gateways, gateway = 'manual').
import { rpc } from './stripe.js';

export const GATEWAY = 'manual';
export const DEFAULT_HOLD_HOURS = 48;
export const MAX_HOLD_HOURS = 168;   // a week

// { accountName, bsb, accountNumber, payid, instructions, holdHours, enabled, updatedAt }, or null when
// nothing is saved. Errors propagate: a Vault hiccup must not look like "not configured".
export async function manualConfig(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const [row] = await rpc(env, 'payment_gateway_get', { p_gateway: GATEWAY }) || [];
  if (!row) return null;
  const c = row.config || {};
  const hold = Number(c.hold_hours);
  return {
    accountName: String(c.account_name || '').trim(),
    bsb: String(c.bsb || '').trim(),
    accountNumber: String(c.account_number || '').trim(),
    payid: String(c.payid || '').trim(),
    instructions: String(c.instructions || '').trim(),
    holdHours: Number.isFinite(hold) && hold >= 1 ? Math.min(hold, MAX_HOLD_HOURS) : DEFAULT_HOLD_HOURS,
    enabled: row.enabled,
    updatedAt: row.updated_at,
  };
}

// Something to tell the guest: bank details, a PayID or free-text instructions.
export const manualHasDetails = (c) => Boolean(c && ((c.bsb && c.accountNumber) || c.payid || c.instructions));
export const manualReady = (c) => Boolean(c && c.enabled && manualHasDetails(c));
