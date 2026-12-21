// supabase-js is served from this site (vendor/, loaded by a classic <script> before this module), not a
// third-party CDN: a blocked or slow CDN used to leave window.AppSupabase unset and break every sign-in.
const createClient = window.supabase && window.supabase.createClient;

const env = window.__ENV || {};
const supabaseUrl = env.SUPABASE_URL || '';
const supabaseAnonKey = env.SUPABASE_ANON_KEY || '';

export const supabase = createClient && supabaseUrl && supabaseAnonKey
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: 'pkce',
        storage: window.localStorage,
        storageKey: 'accommodation-supabase-auth'
      },
      // Every Accommodation table lives in its own schema.
      db: { schema: env.SUPABASE_SCHEMA || 'accommodation' },
      global: { headers: { 'x-application-name': 'accommodation-dashboard' } }
    })
  : null;

// Demo mode: with no Supabase project configured, the app runs against a browser-only stand-in
// (demo-client.js) so every screen works without a database. Data stays in this browser.
export const demo = !supabase && typeof window.createDemoClient === 'function';
const demoClient = demo ? window.createDemoClient('staff') : null;

// Optional super-admin email (unused when empty).
const ADMIN_EMAIL = '';

// Table names.
const TABLE = {
  rooms: 'rooms',
  tasks: 'tasks',
  reassign_logs: 'reassign_logs',
  kpi_snapshots: 'kpi_snapshots',
  app_settings: 'app_settings',
  room_types: 'room_types',
};

/* Accounts are this system's own (auth.users + accommodation.members; standalone since 0029).
   accommodation.get_my_access() returns the signed-in user's profile plus admin/member
   flags; accommodation.login_email() turns an approved username into its email. */

function toDashboardUser(p) {
  const name = p.displayName || p.username || (p.email || '').split('@')[0] || 'User';
  return {
    uid: p.id,
    username: p.username || p.email,
    email: (p.email || '').toLowerCase(),
    name,
    initial: (p.letterCode || name[0] || 'U').toUpperCase(),
    role: p.isAdmin ? 'admin' : 'staff'
  };
}

async function requireClient() {
  if (demoClient) return demoClient;
  if (!supabase) throw new Error('Supabase is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY.');
  return supabase;
}

// The signed-in user's Accommodation access. Signs out and throws for inactive or unlinked accounts.
// Sign-in triggers this twice: from the login form and from the SIGNED_IN listener. A turned-away
// account is signed out by whichever runs first, so the second would hit get_my_access as anon and
// show "permission denied". When no session is left right after a rejection, repeat that rejection.
let lastAccessRejection = null;
async function loadAccess(client) {
  const { data: s } = await client.auth.getSession();
  if (!s.session && lastAccessRejection && Date.now() - lastAccessRejection.at < 15000) throw lastAccessRejection.error;
  try {
    return await loadAccessOnce(client);
  } catch (e) {
    if (e && (e.code === 'no_access' || e.code === 'account_disabled')) lastAccessRejection = { error: e, at: Date.now() };
    throw e;
  }
}

async function loadAccessOnce(client) {
  const { data, error } = await client.rpc('get_my_access');
  if (error) throw error;
  if (!data || !data.isActive) {
    await client.auth.signOut();
    const e = new Error('This account is not active. Ask an administrator to enable it.');
    e.code = 'account_disabled';
    throw e;
  }
  if (!data.isMember) {
    // An admin may have invited this email (Settings > Accounts, 0026). Only a Google sign-in with that
    // email can claim it. Fails quietly when 0026 has not been run.
    try {
      const claim = await client.rpc('claim_invite');
      if (!claim.error && claim.data === true) {
        const again = await client.rpc('get_my_access');
        if (!again.error && again.data && again.data.isMember) return toDashboardUser(again.data);
      }
    } catch (_) { /* ignore */ }
    // Best-effort: leaves a request row that an admin sees in Settings › Accounts. Never blocks sign-out.
    try { await client.rpc('request_access'); } catch (_) { /* ignore */ }
    await client.auth.signOut();
    const e = new Error('This account has no access to Accommodation yet. A request has been sent to an administrator.');
    e.code = 'no_access';
    throw e;
  }
  return toDashboardUser(data);
}

// Accepts a username (e.g. "alex") or an email, like the other sign-in forms.
async function resolveLoginEmail(client, login) {
  const value = String(login || '').trim();
  if (!value || value.includes('@')) return value;
  // Approved usernames live in Accommodation's own table (0028); nothing else is consulted.
  const own = await client.rpc('login_email', { p_login: value });
  return own.data || '';
}

async function signInWithPassword(login, password) {
  const client = await requireClient();
  const email = await resolveLoginEmail(client, login);
  if (!email) throw new Error('Invalid login credentials');
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return loadAccess(client);
}

/* Creates an account. It grants NO Accommodation access:
   an admin still has to approve it in Settings > Accounts. Resolves 'confirm' when the email must be
   confirmed first, 'pending' when the account is live and waiting for approval. */
async function signUp(name, email, password, lang) {
  const client = await requireClient();
  const { data, error } = await client.auth.signUp({
    email, password,
    options: { data: { full_name: name, lang: lang || 'en' }, emailRedirectTo: window.location.origin + window.location.pathname }
  });
  if (error) {
    const err = new Error(error.message);
    if (/registered|exists/i.test(error.message)) err.code = 'email_registered';
    throw err;
  }
  // Supabase hides duplicates by returning a user with no identities.
  if (data.user && Array.isArray(data.user.identities) && !data.user.identities.length) {
    const err = new Error('User already registered');
    err.code = 'email_registered';
    throw err;
  }
  if (!data.session) return 'confirm';
  // Signed in straight away: leave an access request for the admins, then sign out.
  try { await client.rpc('request_access'); } catch (_) { /* ignore */ }
  await client.auth.signOut();
  return 'pending';
}

/* Username-only sign-up, entirely in the browser (no server key): Supabase Auth needs an email, so the account
   gets a hidden stand-in address <uuid>@users.noemail.invalid (.invalid: nobody can receive mail there). It signs
   up (email confirmation is off, so a session comes back), files the access request (request_access stores the
   requested username from the sign-up metadata), and signs out. No access until an admin approves it.
   Resolves 'pending'. Errors carry .code (invalid_name, invalid_username, weak_password, username_taken,
   too_many_attempts, create_failed). Needs 0028 and 0031. */
async function signUpUsername(name, username, password) {
  const client = await requireClient();
  const fail = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };
  const un = String(username || '').trim();
  if (String(name || '').trim().length < 2) throw fail('invalid_name');
  if (un.length < 2 || un.length > 32 || un.includes('@') || /[\u0000-\u001f\u007f]/.test(un)) throw fail('invalid_username');
  if (String(password || '').length < 6) throw fail('weak_password');
  const { data: free } = await client.rpc('username_available', { p_username: un });
  if (free === false) throw fail('username_taken');
  const email = `${crypto.randomUUID()}@users.noemail.invalid`;
  const { data, error } = await client.auth.signUp({
    email, password, options: { data: { full_name: String(name).trim(), username_requested: un } }
  });
  if (error) throw fail(error.status === 429 || /rate|seconds/i.test(error.message || '') ? 'too_many_attempts' : 'create_failed', error.message);
  if (!data.session) throw fail('create_failed', 'Sign-up needs email confirmation, which a hidden address cannot do.');
  try { await client.rpc('request_access'); } catch (_) { /* ignore */ }
  await client.auth.signOut();
  return 'pending';
}

async function signInWithGoogle() {
  const client = await requireClient();
  const { error } = await client.auth.signInWithOAuth({
    provider: 'google',
    // Always show Google's account chooser so a saved customer account is not picked by accident.
    options: { redirectTo: window.location.origin + window.location.pathname, queryParams: { prompt: 'select_account' } }
  });
  if (error) throw error;
}

async function resetPassword(login) {
  const client = await requireClient();
  const email = await resolveLoginEmail(client, login);
  if (!email) return;
  const { error } = await client.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin + window.location.pathname + '?lv_recovery=1'
  });
  if (error) throw error;
}

async function getDashboardUser() {
  const client = await requireClient();
  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  if (!data.session) return null;
  return loadAccess(client);
}

async function updatePassword(password) {
  const client = await requireClient();
  const { error } = await client.auth.updateUser({ password });
  if (error) throw error;
}

function onAuthChange(callback) {
  const c = demoClient || supabase;
  if (!c) return () => {};
  const { data } = c.auth.onAuthStateChange((event, session) => callback(event, session));
  return () => data.subscription.unsubscribe();
}

async function signOut() {
  const c = demoClient || supabase;
  if (!c) return;
  await c.auth.signOut();
}

// Staff list for the Task Board assign menus: admins, or staff granted the Task Board page.
async function listAssignableStaff() {
  const client = await requireClient();
  const { data, error } = await client.rpc('list_assignable_staff');
  if (error) throw error;
  return data || [];
}

// Admin only (Settings › Accounts).
async function listMembers() {
  const client = await requireClient();
  const { data, error } = await client.rpc('list_members');
  if (error) throw error;
  return data || [];
}

// Admin only: add an account (or change its admin/staff level). Accepts a username or email.
async function setMember(login, isAdmin) {
  const client = await requireClient();
  const { error } = await client.rpc('set_member', { p_login: login, p_admin: isAdmin });
  if (error) throw error;
}

// Admin only: add an account, or save an invitation for an email that has no account yet (0026).
// Resolves to 'added' or 'invited'. Falls back to set_member while 0026 has not been run.
async function addMemberOrInvite(login, isAdmin) {
  const client = await requireClient();
  const { data, error } = await client.rpc('add_member_or_invite', { p_login: login, p_admin: isAdmin });
  if (error) {
    if (error.code === 'PGRST202' || /could not find the function/i.test(error.message || '')) {
      await setMember(login, isAdmin);
      return 'added';
    }
    throw error;
  }
  return data;
}

// Admin only: invitations waiting for a first Google sign-in (empty when 0026 has not been run).
async function listInvites() {
  const client = await requireClient();
  const { data, error } = await client.rpc('list_invites');
  if (error) return [];
  return data || [];
}

async function removeInvite(email) {
  const client = await requireClient();
  const { error } = await client.rpc('remove_invite', { p_email: email });
  if (error) throw error;
}

// Admin only: reject a pending access request (the account can request again by signing in).
async function denyAccessRequest(userId) {
  const client = await requireClient();
  const { error } = await client.rpc('deny_access_request', { p_user_id: userId });
  if (error) throw error;
}

// Admin only: revoke an account's Accommodation access (the login itself is kept; see deleteAccount).
// The database refuses to remove the last admin.
async function removeMember(login) {
  const client = await requireClient();
  const { error } = await client.rpc('remove_member', { p_login: login });
  if (error) throw error;
}

// Admin only: permanently delete an account (0030). Resolves 'deleted', or 'in_use' when the account
// must be kept (public-booking guest, or still referenced); nothing changes in that case.
async function deleteAccount(userId) {
  const client = await requireClient();
  const { data, error } = await client.rpc('delete_account', { p_user_id: userId });
  if (error) throw error;
  return data;
}

/* ── Rooms (accommodation.rooms) ───────────────────────────────────────── */
async function fetchRooms() {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.rooms).select('*').order('floor').order('number');
  if (error) throw error;
  return data || [];
}

// Admin only (enforced by RLS too).
async function createRoom(floor, number, roomTypeId) {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.rooms).insert({ floor, number, room_type_id: roomTypeId ? Number(roomTypeId) : null }).select().single();
  if (error) throw error;
  return data;
}

// Admin only. null clears the type (the room then stops counting as available to guests).
async function setRoomType(roomId, roomTypeId) {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.rooms).update({ room_type_id: roomTypeId ? Number(roomTypeId) : null }).eq('id', roomId).select().single();
  if (error) throw error;
  return data;
}

async function setRoomStatus(roomId, status) {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.rooms).update({ status }).eq('id', roomId).select().single();
  if (error) throw error;
  return data;
}

/* ── Tasks (accommodation.tasks) ───────────────────────────────────────── */
async function fetchTasks() {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.tasks).select('*').order('room_id').order('sequence');
  if (error) throw error;
  return data || [];
}

// Admin only.
async function createTask({ roomId, type, assigneeId, sequence }) {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.tasks)
    .insert({ room_id: roomId, type, assignee_id: assigneeId || null, sequence: sequence || 0 })
    .select().single();
  if (error) throw error;
  return data;
}

// Admin only (tasks_delete policy, migration 0032).
async function deleteTask(taskId) {
  const client = await requireClient();
  const { error } = await client.from(TABLE.tasks).delete().eq('id', taskId);
  if (error) throw error;
}

// Staff may only update a task assigned to them (RLS-enforced); admins may update any.
async function setTaskStatus(taskId, status, blockedReason) {
  const client = await requireClient();
  const patch = { status, blocked_reason: status === 'blocked' ? (blockedReason || null) : null };
  const { data, error } = await client.from(TABLE.tasks).update(patch).eq('id', taskId).select().single();
  if (error) throw error;
  return data;
}

/* ── Reassign turnaround tasks (key action) ──────────────────────────────
   Moves every remaining (not done) task of one room to another staff member and logs it.
   Admin only (RLS-enforced on both the task update and the log insert). */
async function reassignRoomTasks(roomId, toUserId, reason) {
  const client = await requireClient();
  const { data: openTasks, error: readErr } = await client.from(TABLE.tasks)
    .select('id, assignee_id').eq('room_id', roomId).neq('status', 'done');
  if (readErr) throw readErr;
  const taskIds = (openTasks || []).map((t) => t.id);
  if (!taskIds.length) return { taskIds: [] };

  const fromUserId = openTasks[0].assignee_id || null;
  const { error: updErr } = await client.from(TABLE.tasks)
    .update({ assignee_id: toUserId }).in('id', taskIds);
  if (updErr) throw updErr;

  const { error: logErr } = await client.from(TABLE.reassign_logs)
    .insert({ room_id: roomId, from_user_id: fromUserId, to_user_id: toUserId, task_ids: taskIds, reason: reason || null });
  if (logErr) throw logErr;

  return { taskIds };
}

/* ── KPI bar (accommodation.kpi_now / kpi_snapshots) ─────────────────────── */
// Live KPIs computed from current data — sellable rooms, avg turnaround, re-inspection rate,
// backlog by team. Any member may call this (same visibility as the floor map / task board).
async function fetchKpiNow() {
  const client = await requireClient();
  const { data, error } = await client.rpc('kpi_now');
  if (error) throw error;
  return data || {};
}

// Admin only: stores the current KPIs as a row, for the history / usage trend.
async function saveKpiSnapshot() {
  const client = await requireClient();
  const { data, error } = await client.rpc('kpi_snapshot_save');
  if (error) throw error;
  return data;
}

async function fetchKpiSnapshots(limit = 30) {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.kpi_snapshots)
    .select('*').order('taken_at', { ascending: false }).limit(limit);
  if (error) throw error;
  return data || [];
}

/* ── Settings (accommodation.app_settings): one JSON value per key ── */
async function fetchSettings() {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.app_settings).select('key, value');
  if (error) throw error;
  return Object.fromEntries((data || []).map((r) => [r.key, r.value]));
}

async function saveSetting(key, value, adminOnly = true) {
  const client = await requireClient();
  const { error } = await client.from(TABLE.app_settings).upsert({ key, value, admin_only: adminOnly }, { onConflict: 'key' });
  if (error) throw error;
}

// Admin only (enforced by RLS too). Deletes every demo-tagged room/task.
async function purgeDemoData() {
  const client = await requireClient();
  const { error } = await client.rpc('purge_demo_data');
  if (error) throw error;
}

/* ── Room types (accommodation.room_types): what the customer page /book/ shows ──
   Admin only (RLS-enforced); the customer page reads the active ones anonymously. */
async function fetchRoomTypes() {
  const client = await requireClient();
  const { data, error } = await client.from(TABLE.room_types).select('*').order('sort_order').order('id');
  if (error) throw error;
  return data || [];
}

async function saveRoomType(type) {
  const client = await requireClient();
  const row = {
    name: type.name, description: type.description || '', capacity: type.capacity,
    base_price: type.base_price, currency: type.currency || 'USD',
    amenities: type.amenities || [], photo_url: type.photo_url || null,
    is_active: type.is_active !== false, sort_order: type.sort_order || 0,
  };
  const q = type.id
    ? client.from(TABLE.room_types).update(row).eq('id', type.id)
    : client.from(TABLE.room_types).insert(row);
  const { data, error } = await q.select().single();
  if (error) throw error;
  return data;
}

/* Uploads a room photo to the public room-photos bucket (0016; admin-only writes, 2 MB,
   JPEG/PNG/WebP) and returns its public URL. */
const PHOTO_BUCKET = 'room-photos';
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
async function uploadRoomPhoto(file) {
  if (!PHOTO_TYPES[file.type]) throw new Error('photo-type');
  if (file.size > PHOTO_MAX_BYTES) throw new Error('photo-size');
  const client = await requireClient();
  const path = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${PHOTO_TYPES[file.type]}`;
  const { error } = await client.storage.from(PHOTO_BUCKET).upload(path, file, { contentType: file.type, cacheControl: '31536000' });
  if (error) throw error;
  return client.storage.from(PHOTO_BUCKET).getPublicUrl(path).data.publicUrl;
}

async function deleteRoomType(id) {
  const client = await requireClient();
  const { error } = await client.from(TABLE.room_types).delete().eq('id', id);
  if (error) throw error;
}

/* ── Bookings (admin): the front-desk functions from 0013. Each is a security-definer rpc that
   re-checks is_admin() itself, so hiding the page from staff is only a convenience. ── */
const BOOKING_ACTIONS = {
  confirm: ['admin_confirm_booking', (a) => ({ p_booking_id: a.id })],
  reject: ['admin_reject_booking', (a) => ({ p_booking_id: a.id, p_reason: a.reason || null })],
  approveCancellation: ['admin_process_cancellation', (a) => ({ p_booking_id: a.id, p_approve: true, p_refund: a.refund == null ? null : !!a.refund })],
  declineCancellation: ['admin_process_cancellation', (a) => ({ p_booking_id: a.id, p_approve: false })],
  assignRoom: ['admin_assign_room', (a) => ({ p_booking_id: a.id, p_room_id: a.roomId || null })],
  checkIn: ['admin_check_in', (a) => ({ p_booking_id: a.id })],
  checkOut: ['admin_check_out', (a) => ({ p_booking_id: a.id })],
  deleteBooking: ['admin_delete_booking', (a) => ({ p_booking_id: a.id })],   // 0034, admin only
  markManualPaid: ['admin_mark_manual_paid', (a) => ({ p_booking_id: a.id, p_method: a.method, p_note: a.note || null })],   // 0041; returns 'confirmed' | 'expired'
  recordManualRefund: ['admin_record_manual_refund', (a) => ({ p_booking_id: a.id, p_note: a.note || null })],   // 0041
};

async function fetchBookings(status) {
  const client = await requireClient();
  const { data, error } = await client.rpc('admin_list_bookings', { p_status: status || null, p_from: null, p_to: null });
  if (error) throw error;
  settleStripeRefunds(client).catch(() => {});   // retry any refund that failed earlier (admin only)
  return data || [];
}

// Today's arrivals and departures for the whole team (0013 todays_movements): name, room type,
// room and party size only. Any member may call it. Staff also get findBookings, check in/out and
// room assignment (0014); confirm, decline and refunds stay admin-only.
async function fetchTodaysMovements() {
  const client = await requireClient();
  const { data, error } = await client.rpc('todays_movements');
  if (error) throw error;
  return data || { arrivals: [], departures: [] };
}

// Staff booking search (0014): confirmed and checked-in stays by guest name or reference.
async function findBookings(query) {
  const client = await requireClient();
  const { data, error } = await client.rpc('staff_find_bookings', { p_query: query || null });
  if (error) throw error;
  return data || [];
}

// Rooms of the booked type that no other live booking overlaps for these dates (0037), each with its
// housekeeping status. Returns null when 0037 has not been run, so the caller can fall back.
async function freeRoomsForBooking(bookingId) {
  const client = await requireClient();
  const { data, error } = await client.rpc('free_rooms_for_booking', { p_booking_id: bookingId });
  if (error) {
    if (/free_rooms_for_booking|schema cache|does not exist/i.test(error.message || '')) return null;
    throw error;
  }
  return data || [];
}

// Which rooms have a guest in house or arriving today (0038). No names. Returns [] when 0038 has not been run.
async function fetchRoomOccupancy() {
  const client = await requireClient();
  const { data, error } = await client.rpc('room_occupancy');
  if (error) {
    if (/room_occupancy|schema cache|does not exist/i.test(error.message || '')) return [];
    throw error;
  }
  return data || [];
}

async function bookingAction(action, args) {
  const def = BOOKING_ACTIONS[action];
  if (!def) throw new Error('Unknown booking action: ' + action);
  const client = await requireClient();
  const { data, error } = await client.rpc(def[0], def[1](args || {}));
  if (error) throw error;
  if (action === 'reject' || action === 'approveCancellation') await settleStripeRefunds(client);
  return data;
}

// A decline / approved cancellation leaves a Stripe payment at 'refund_pending' (migration 0019);
// the Pages Function refunds it through Stripe or PayPal. 503 = Stripe not configured here, nothing to do.
async function settleStripeRefunds(client) {
  if (demoClient) return;
  const { data: { session } } = await client.auth.getSession();
  let res;
  try {
    res = await fetch('/api/refund-booking', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (session ? session.access_token : '') }, body: '{}' });
  } catch (e) { return; }
  if (res.ok || res.status === 503 || res.status === 404) return;
  throw new Error('Saved, but the refund did not go through yet. Open Bookings again to retry.');
}

// Demo mode has no payment gateways: the settings screens load as "not configured", and only the
// simulated-payment switch (stored with the other settings) can be changed.
async function demoGatewaySettings(method, body) {
  if (method === 'POST' && body && Object.prototype.hasOwnProperty.call(body, 'allowMockPayment')) {
    await saveSetting('allow_mock_payment', !!body.allowMockPayment, true);
  } else if (method !== 'GET') {
    throw new Error('Payment gateways are not available in demo mode.');
  }
  const all = await fetchSettings();
  return { configured: false, enabled: false, mode: 'sandbox', allowMockPayment: all.allow_mock_payment === true };
}

// Settings > Payments. Admin only; the server never returns a stored secret, only a masked tail.
async function stripeSettings(method, body) {
  if (demoClient) return demoGatewaySettings(method, body);
  const client = await requireClient();
  const { data: { session } } = await client.auth.getSession();
  const res = await fetch('/api/stripe-settings', {
    method,
    headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (session ? session.access_token : '') },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Settings > Payments > PayPal. Same contract as stripeSettings.
async function paypalSettings(method, body) {
  if (demoClient) return demoGatewaySettings(method, body);
  const client = await requireClient();
  const { data: { session } } = await client.auth.getSession();
  const res = await fetch('/api/paypal-settings', {
    method,
    headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (session ? session.access_token : '') },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Settings > Payments > Square. Same contract as stripeSettings.
async function squareSettings(method, body) {
  if (demoClient) return demoGatewaySettings(method, body);
  const client = await requireClient();
  const { data: { session } } = await client.auth.getSession();
  const res = await fetch('/api/square-settings', {
    method,
    headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (session ? session.access_token : '') },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Settings > Payments > eWAY. Same contract as squareSettings.
async function ewaySettings(method, body) {
  if (demoClient) return demoGatewaySettings(method, body);
  const client = await requireClient();
  const { data: { session } } = await client.auth.getSession();
  const res = await fetch('/api/eway-settings', {
    method,
    headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (session ? session.access_token : '') },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Settings > Payments > Bank transfer. Same contract as ewaySettings (no secrets, the details are shown to guests).
async function manualSettings(method, body) {
  if (demoClient) return demoGatewaySettings(method, body);
  const client = await requireClient();
  const { data: { session } } = await client.auth.getSession();
  const res = await fetch('/api/manual-settings', {
    method,
    headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (session ? session.access_token : '') },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Admin-pressed backup for guests who paid at eWAY and closed the tab (eWAY has no webhook).
async function ewaySweep() {
  if (demoClient) return {};
  const client = await requireClient();
  const { data: { session } } = await client.auth.getSession();
  const res = await fetch('/api/eway-sweep', { method: 'POST', headers: { Authorization: 'Bearer ' + (session ? session.access_token : '') } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

window.AppSupabase = {
  supabase: demoClient || supabase,
  demo,
  stripeSettings,
  paypalSettings,
  squareSettings,
  ewaySettings,
  ewaySweep,
  manualSettings,
  adminEmail: ADMIN_EMAIL,
  tables: TABLE,
  signInWithPassword,
  signUp,
  signUpUsername,
  signInWithGoogle,
  resetPassword,
  getDashboardUser,
  updatePassword,
  onAuthChange,
  signOut,
  listMembers,
  listAssignableStaff,
  addMemberOrInvite,
  listInvites,
  removeInvite,
  setMember,
  denyAccessRequest,
  removeMember,
  deleteAccount,
  fetchRooms,
  createRoom,
  setRoomType,
  setRoomStatus,
  fetchTasks,
  createTask,
  deleteTask,
  setTaskStatus,
  reassignRoomTasks,
  fetchKpiNow,
  saveKpiSnapshot,
  fetchKpiSnapshots,
  fetchSettings,
  saveSetting,
  purgeDemoData,
  fetchRoomTypes,
  saveRoomType,
  uploadRoomPhoto,
  deleteRoomType,
  fetchBookings,
  fetchTodaysMovements,
  findBookings,
  bookingAction,
  freeRoomsForBooking,
  fetchRoomOccupancy,
};
