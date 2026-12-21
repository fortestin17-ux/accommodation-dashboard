/* Demo mode: a small in-browser stand-in for the Supabase client.
   Loaded only when no SUPABASE_URL / SUPABASE_ANON_KEY is configured. It implements the parts of the
   supabase-js API the staff app and the guest booking page use (auth, from(...) queries, rpc, storage,
   realtime) on top of localStorage, so every screen works without a database. Data stays in this browser. */
(function () {
  'use strict';
  var DB_KEY = 'accommodation:demo:db:v1';

  /* ── Demo accounts ───────────────────────────────────────────────────────── */
  var USERS = [
    { id: 'u-admin', email: 'admin@demo.local', username: 'admin', password: 'admin1234', displayName: 'Demo Admin', letterCode: 'A', isAdmin: true, isMember: true },
    { id: 'u-alex', email: 'alex@demo.local', username: 'alex', password: 'demo1234', displayName: 'Alex Kim', letterCode: 'AK', isAdmin: false, isMember: true },
    { id: 'u-sam', email: 'sam@demo.local', username: 'sam', password: 'demo1234', displayName: 'Sam Rivera', letterCode: 'SR', isAdmin: false, isMember: true },
    { id: 'u-guest', email: 'guest@example.com', username: 'guest', password: 'guest1234', displayName: 'Demo Guest', letterCode: 'G', isAdmin: false, isMember: false }
  ];

  /* ── Seed data (dates are relative to today) ─────────────────────────────── */
  function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function today() { return iso(new Date()); }
  function addDays(s, n) { var d = new Date(s + 'T00:00:00'); d.setDate(d.getDate() + n); return iso(d); }
  function diffDays(a, b) { return Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000); }
  function nowIso() { return new Date().toISOString(); }

  function seed() {
    var t = today();
    var db = { seq: {}, t: {} };
    ['rooms', 'tasks', 'room_types', 'app_settings', 'kpi_snapshots', 'reassign_logs', 'bookings', 'payments', 'cancellations', 'invites', 'access_requests'].forEach(function (k) { db.t[k] = []; });
    function add(table, row) { db.seq[table] = (db.seq[table] || 0) + 1; row.id = db.seq[table]; db.t[table].push(row); return row; }

    var types = [
      ['Standard Double', 'Bright room with a queen bed, desk and city view.', 2, 95, ['Wi-Fi', 'Air conditioning', 'Desk']],
      ['Deluxe King', 'Larger room with a king bed, lounge chair and balcony.', 3, 140, ['Wi-Fi', 'Air conditioning', 'Balcony', 'Minibar']],
      ['Family Suite', 'Two bedrooms and a living area, sleeps up to five.', 5, 210, ['Wi-Fi', 'Air conditioning', 'Kitchenette', 'Bathtub']]
    ];
    types.forEach(function (x, i) {
      add('room_types', { name: x[0], description: x[1], capacity: x[2], base_price: x[3], currency: 'USD', amenities: x[4], photo_url: null, is_active: true, sort_order: i, created_at: nowIso(), updated_at: nowIso() });
    });
    var statuses = ['ready', 'ready', 'dirty', 'cleaning', 'inspect', 'ready'];
    var n = 0;
    [1, 2, 3].forEach(function (floor) {
      for (var i = 1; i <= 6; i++) {
        var typeId = floor === 3 ? (i > 4 ? 3 : 2) : (i > 4 ? 2 : 1);
        add('rooms', { floor: floor, number: String(floor * 100 + i), status: statuses[n % statuses.length], room_type_id: typeId, demo: false, updated_at: nowIso(), created_at: nowIso(), updated_by: null });
        n++;
      }
    });
    var taskTypes = ['cleaning', 'linen', 'minibar'];
    db.t.rooms.filter(function (r) { return r.status === 'dirty' || r.status === 'cleaning'; }).forEach(function (r) {
      taskTypes.forEach(function (ty, i) {
        add('tasks', { room_id: r.id, type: ty, status: (r.status === 'cleaning' && i === 0) ? 'in_progress' : 'pending', assignee_id: i % 2 ? 'u-sam' : 'u-alex', blocked_reason: null, sequence: i, updated_at: nowIso(), created_at: nowIso(), demo: false });
      });
    });
    [['allow_mock_payment', true], ['require_approval', true], ['cancel_cutoff_hours', 0], ['check_out_time', '11:00']].forEach(function (s) {
      add('app_settings', { key: s[0], value: s[1], admin_only: true, updated_at: nowIso() });
    });
    function booking(ti, roomNo, inOff, outOff, name, status, guests) {
      var type = db.t.room_types[ti - 1];
      var room = roomNo ? db.t.rooms.filter(function (r) { return r.number === roomNo; })[0] : null;
      var ci = addDays(t, inOff), co = addDays(t, outOff), nights = diffDays(ci, co);
      var b = add('bookings', {
        reference: Math.random().toString(36).slice(2, 10).toUpperCase(), customer_id: 'u-guest', room_type_id: ti, room_id: room ? room.id : null,
        check_in: ci, check_out: co, nights: nights, guests: guests || 2, guest_name: name, guest_phone: '+1 555 0100', note: null,
        total_amount: type.base_price * nights, currency: 'USD', status: status, checkout_expires_at: null,
        confirmed_at: nowIso(), checked_in_at: status === 'checked_in' ? nowIso() : null, checked_out_at: null, created_at: nowIso(), updated_at: nowIso()
      });
      add('payments', { booking_id: b.id, amount: b.total_amount, currency: 'USD', status: 'paid', gateway: 'mock', transaction_id: 'mock-' + b.id, paid_at: nowIso(), created_at: nowIso() });
      return b;
    }
    booking(1, '101', -1, 2, 'Jordan Lee', 'checked_in', 2);
    booking(2, '205', 0, 3, 'Priya Shah', 'confirmed', 2);
    booking(2, null, 0, 2, 'Marcus Chen', 'confirmed', 3);
    booking(3, null, 1, 4, 'Olivia Brown', 'pending', 4);
    booking(1, '102', -3, 0, 'Taylor Nguyen', 'checked_in', 1);
    booking(1, null, 5, 7, 'Casey Morgan', 'confirmed', 2);
    return db;
  }

  function load() {
    try {
      var raw = localStorage.getItem(DB_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) { /* fall through */ }
    var db = seed();
    save(db);
    return db;
  }
  function save(db) { try { localStorage.setItem(DB_KEY, JSON.stringify(db)); } catch (_) { /* storage full or blocked */ } }
  function clone(x) { return x === undefined ? x : JSON.parse(JSON.stringify(x)); }

  /* ── Query builder ───────────────────────────────────────────────────────── */
  var TABLE_DEFAULTS = {
    rooms: function () { return { status: 'dirty', demo: false, room_type_id: null, updated_by: null }; },
    tasks: function () { return { status: 'pending', assignee_id: null, blocked_reason: null, sequence: 0, demo: false }; },
    room_types: function () { return { description: '', currency: 'USD', amenities: [], photo_url: null, is_active: true, sort_order: 0 }; },
    app_settings: function () { return { admin_only: true }; },
    reassign_logs: function () { return {}; },
    kpi_snapshots: function () { return {}; }
  };

  function cmp(a, b) { if (a === b) return 0; if (a == null) return 1; if (b == null) return -1; return a < b ? -1 : 1; }

  function Query(client, table) {
    this.c = client; this.table = table; this.mode = 'select'; this.filters = []; this.orders = [];
    this.payload = null; this.opts = {}; this.ret = false; this.lim = null; this.one = null;
  }
  Query.prototype.select = function () { if (this.mode !== 'select') this.ret = true; return this; };
  Query.prototype.insert = function (row) { this.mode = 'insert'; this.payload = row; return this; };
  Query.prototype.update = function (row) { this.mode = 'update'; this.payload = row; return this; };
  Query.prototype.upsert = function (row, opts) { this.mode = 'upsert'; this.payload = row; this.opts = opts || {}; return this; };
  Query.prototype.delete = function () { this.mode = 'delete'; return this; };
  Query.prototype.eq = function (k, v) { this.filters.push(function (r) { return r[k] === v || String(r[k]) === String(v); }); return this; };
  Query.prototype.neq = function (k, v) { this.filters.push(function (r) { return r[k] !== v && String(r[k]) !== String(v); }); return this; };
  Query.prototype.in = function (k, vs) { var set = (vs || []).map(String); this.filters.push(function (r) { return set.indexOf(String(r[k])) >= 0; }); return this; };
  Query.prototype.is = function (k, v) { this.filters.push(function (r) { return (r[k] == null ? null : r[k]) === v; }); return this; };
  Query.prototype.gte = function (k, v) { this.filters.push(function (r) { return r[k] >= v; }); return this; };
  Query.prototype.lte = function (k, v) { this.filters.push(function (r) { return r[k] <= v; }); return this; };
  Query.prototype.order = function (k, o) { this.orders.push({ k: k, asc: !(o && o.ascending === false) }); return this; };
  Query.prototype.limit = function (n) { this.lim = n; return this; };
  Query.prototype.single = function () { this.one = 'single'; return this; };
  Query.prototype.maybeSingle = function () { this.one = 'maybe'; return this; };
  Query.prototype.then = function (ok, bad) { return Promise.resolve().then(this.exec.bind(this)).then(ok, bad); };

  Query.prototype.exec = function () {
    var self = this, db = this.c.db(), rows = db.t[this.table];
    if (!rows) return { data: null, error: { message: 'relation "' + this.table + '" does not exist', code: '42P01' } };
    var match = function (r) { return self.filters.every(function (f) { return f(r); }); };
    var out;
    try {
      if (this.mode === 'insert' || this.mode === 'upsert') {
        var list = Array.isArray(this.payload) ? this.payload : [this.payload];
        out = [];
        var pk = this.opts.onConflict || (this.table === 'app_settings' ? 'key' : null);
        list.forEach(function (p) {
          var existing = pk ? rows.filter(function (r) { return r[pk] === p[pk]; })[0] : null;
          if (existing && self.mode === 'upsert') { Object.assign(existing, p, { updated_at: nowIso() }); out.push(existing); return; }
          if (self.table === 'rooms' && rows.some(function (r) { return r.number === p.number; })) {
            var e = new Error('duplicate key value violates unique constraint "rooms_number_key"'); e.code = '23505'; throw e;
          }
          var def = (TABLE_DEFAULTS[self.table] || function () { return {}; })();
          var row = Object.assign({}, def, p, { created_at: nowIso(), updated_at: nowIso() });
          if (self.table !== 'app_settings') { db.seq[self.table] = (db.seq[self.table] || 0) + 1; row.id = db.seq[self.table]; }
          rows.push(row); out.push(row);
        });
      } else if (this.mode === 'update') {
        out = rows.filter(match);
        out.forEach(function (r) { Object.assign(r, self.payload, { updated_at: nowIso() }); });
      } else if (this.mode === 'delete') {
        out = rows.filter(match);
        db.t[this.table] = rows.filter(function (r) { return !match(r); });
        if (this.table === 'rooms') db.t.tasks = db.t.tasks.filter(function (t) { return out.every(function (r) { return r.id !== t.room_id; }); });
        if (this.table === 'room_types') db.t.rooms.forEach(function (r) { if (out.some(function (t) { return t.id === r.room_type_id; })) r.room_type_id = null; });
      } else {
        out = rows.filter(match);
        if (this.orders.length) {
          var ord = this.orders;
          out = out.slice().sort(function (a, b) { for (var i = 0; i < ord.length; i++) { var c = cmp(a[ord[i].k], b[ord[i].k]); if (c) return ord[i].asc ? c : -c; } return 0; });
        }
        if (this.lim != null) out = out.slice(0, this.lim);
      }
    } catch (e) {
      return { data: null, error: { message: e.message, code: e.code } };
    }
    if (this.mode !== 'select') save(db);
    if (this.mode !== 'select' && !this.ret) return { data: null, error: null };
    out = clone(out);
    if (this.one) {
      if (out.length === 1) return { data: out[0], error: null };
      if (this.one === 'maybe' && !out.length) return { data: null, error: null };
      return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } };
    }
    return { data: out, error: null };
  };

  /* ── RPC handlers ────────────────────────────────────────────────────────── */
  function fail(msg) { throw new Error(msg); }
  function setting(db, key, dflt) { var s = db.t.app_settings.filter(function (r) { return r.key === key; })[0]; return s ? s.value : dflt; }
  var ACTIVE = ['checkout_pending', 'pending', 'confirmed', 'cancellation_requested', 'checked_in'];
  function holdLive(b) { return b.status !== 'checkout_pending' || !b.checkout_expires_at || b.checkout_expires_at > nowIso(); }
  function expireHolds(db) {
    db.t.bookings.forEach(function (b) {
      if (b.status === 'checkout_pending' && b.checkout_expires_at && b.checkout_expires_at <= nowIso()) {
        b.status = 'expired'; b.checkout_expires_at = null;
        db.t.payments.forEach(function (p) { if (p.booking_id === b.id && p.status === 'checkout_pending') p.status = 'failed'; });
      }
    });
  }
  function overlaps(b, ci, co) { return b.check_in < co && b.check_out > ci; }
  function typeRoomsLeft(db, typeId, ci, co) {
    var total = db.t.rooms.filter(function (r) { return r.room_type_id === typeId; }).length;
    var used = db.t.bookings.filter(function (b) { return b.room_type_id === typeId && ACTIVE.indexOf(b.status) >= 0 && holdLive(b) && overlaps(b, ci, co); }).length;
    return total - used;
  }
  function typeName(db, id) { var t = db.t.room_types.filter(function (x) { return x.id === id; })[0]; return t ? t.name : ''; }
  function roomOf(db, id) { return db.t.rooms.filter(function (r) { return r.id === id; })[0] || null; }
  function pay(db, b) { return db.t.payments.filter(function (p) { return p.booking_id === b.id; }).slice(-1)[0] || null; }
  function canc(db, b) { return db.t.cancellations.filter(function (c) { return c.booking_id === b.id; }).slice(-1)[0] || null; }
  function bookingRow(db, b) {
    var p = pay(db, b), c = canc(db, b), r = roomOf(db, b.room_id);
    return {
      id: b.id, reference: b.reference, status: b.status, guest_name: b.guest_name, guest_phone: b.guest_phone, email: 'guest@example.com', note: b.note,
      check_in: b.check_in, check_out: b.check_out, nights: b.nights, guests: b.guests, room_type_id: b.room_type_id, room_type: typeName(db, b.room_type_id),
      room_id: b.room_id, room_number: r ? r.number : null, total_amount: b.total_amount, currency: b.currency,
      payment_status: p ? p.status : null, payment_gateway: p ? p.gateway : null,
      cancellation_status: c ? c.status : null, cancellation_reason: c ? c.reason : null, cancellation_refund_eligible: c ? c.is_eligible_for_refund : null, created_at: b.created_at
    };
  }
  function getBooking(db, id) { var b = db.t.bookings.filter(function (x) { return x.id === Number(id); })[0]; if (!b) fail('Booking not found'); return b; }
  function refund(db, b) { db.t.payments.forEach(function (p) { if (p.booking_id === b.id && p.status === 'paid') p.status = 'refunded'; }); }

  function makeRpc(client) {
    function me() { var s = client.session(); return s ? USERS.filter(function (u) { return u.id === s.user.id; })[0] : null; }
    function needMember() { var u = me(); if (!u || !u.isMember) fail('Not authorized'); return u; }
    function needAdmin() { var u = needMember(); if (!u.isAdmin) fail('admin only'); return u; }
    function needSignedIn() { var u = me(); if (!u) fail('Sign in required'); return u; }
    function member(u) { return { userId: u.id, email: u.email, username: u.username, displayName: u.displayName, isAdmin: u.isAdmin, isMember: u.isMember, requested: false, requestedAt: null }; }
    function kpi(db) {
      var by = {};
      db.t.tasks.filter(function (t) { return t.status !== 'done'; }).forEach(function (t) { by[t.type] = (by[t.type] || 0) + 1; });
      return { sellableRooms: db.t.rooms.filter(function (r) { return r.status === 'ready'; }).length, avgTurnaroundMin: 42, reinspectionRate: 8.5, backlogByTeam: by, takenAt: nowIso() };
    }
    var H = {
      get_my_access: function () {
        var u = me(); if (!u) return null;
        return { id: u.id, email: u.email, username: u.username, displayName: u.displayName, letterCode: u.letterCode, isActive: true, isAdmin: u.isAdmin, isMember: u.isMember };
      },
      login_email: function (db, a) { var v = String(a.p_login || '').toLowerCase(); var u = USERS.filter(function (x) { return x.username === v || x.email === v; })[0]; return u ? u.email : null; },
      username_available: function (db, a) { return !USERS.some(function (x) { return x.username === String(a.p_username).toLowerCase(); }); },
      request_access: function () { return null; },
      claim_invite: function () { return false; },
      list_assignable_staff: function () { needMember(); return USERS.filter(function (u) { return u.isMember; }).map(function (u) { return { userId: u.id, username: u.username, displayName: u.displayName, isAdmin: u.isAdmin, isMember: true }; }); },
      list_members: function () { needAdmin(); return USERS.filter(function (u) { return u.isMember; }).map(member); },
      list_invites: function (db) { needAdmin(); return clone(db.t.invites); },
      set_member: function (db, a) { needAdmin(); var u = USERS.filter(function (x) { return x.username === a.p_login || x.email === a.p_login; })[0]; if (!u) fail('no account ' + a.p_login); u.isAdmin = !!a.p_admin; u.isMember = true; return null; },
      add_member_or_invite: function (db, a) { needAdmin(); var u = USERS.filter(function (x) { return x.username === a.p_login || x.email === a.p_login; })[0]; if (u) { u.isMember = true; u.isAdmin = !!a.p_admin; return 'added'; } db.t.invites.push({ email: a.p_login, is_admin: !!a.p_admin, created_at: nowIso() }); return 'invited'; },
      remove_invite: function (db, a) { needAdmin(); db.t.invites = db.t.invites.filter(function (i) { return i.email !== a.p_email; }); return null; },
      deny_access_request: function () { needAdmin(); return null; },
      remove_member: function (db, a) { needAdmin(); var u = USERS.filter(function (x) { return x.username === a.p_login || x.email === a.p_login; })[0]; if (u && !u.isAdmin) u.isMember = false; return null; },
      delete_account: function () { needAdmin(); fail('Demo accounts cannot be deleted'); },
      kpi_now: function (db) { needMember(); return kpi(db); },
      kpi_snapshot_save: function (db) {
        needAdmin(); var k = kpi(db); db.seq.kpi_snapshots = (db.seq.kpi_snapshots || 0) + 1;
        db.t.kpi_snapshots.push({ id: db.seq.kpi_snapshots, taken_at: nowIso(), sellable_rooms: k.sellableRooms, avg_turnaround_min: k.avgTurnaroundMin, reinspection_rate: k.reinspectionRate, backlog_by_team: k.backlogByTeam });
        return k;
      },
      purge_demo_data: function () { needAdmin(); return null; },

      /* guest side */
      booking_policy: function (db) {
        return { check_in_time: '14:00', check_out_time: String(setting(db, 'check_out_time', '11:00')), cancel_cutoff_hours: Number(setting(db, 'cancel_cutoff_hours', 0)), require_approval: setting(db, 'require_approval', true) === true, allow_mock_payment: setting(db, 'allow_mock_payment', true) === true };
      },
      search_availability: function (db, a) {
        if (!a.p_check_in || !a.p_check_out || a.p_check_out <= a.p_check_in) fail('Check-out must be after check-in');
        var nights = diffDays(a.p_check_in, a.p_check_out);
        if (nights > 60) fail('Stays are limited to 60 nights');
        if (a.p_check_in < today()) fail('Check-in cannot be in the past');
        expireHolds(db);
        return db.t.room_types.filter(function (t) { return t.is_active && t.capacity >= Math.max(a.p_guests || 1, 1); })
          .sort(function (x, y) { return x.sort_order - y.sort_order || x.id - y.id; })
          .map(function (t) { return { id: t.id, name: t.name, description: t.description, capacity: t.capacity, amenities: t.amenities, photo_url: t.photo_url, currency: t.currency, nightly_price: t.base_price, nights: nights, total: t.base_price * nights, rooms_left: Math.max(typeRoomsLeft(db, t.id, a.p_check_in, a.p_check_out), 0) }; });
      },
      create_booking_hold: function (db, a) {
        var u = needSignedIn(); expireHolds(db);
        var t = db.t.room_types.filter(function (x) { return x.id === Number(a.p_room_type_id) && x.is_active; })[0];
        if (!t) fail('Room type not found');
        if (!a.p_check_in || !a.p_check_out || a.p_check_out <= a.p_check_in) fail('Check-out must be after check-in');
        if (a.p_check_in < today()) fail('Check-in cannot be in the past');
        if (Number(a.p_guests) > t.capacity) fail('Too many guests for this room type');
        if (!String(a.p_name || '').trim()) fail('Guest name is required');
        if (typeRoomsLeft(db, t.id, a.p_check_in, a.p_check_out) <= 0) fail('Sorry, that room type is no longer available for these dates');
        var nights = diffDays(a.p_check_in, a.p_check_out);
        db.seq.bookings = (db.seq.bookings || 0) + 1;
        var b = { id: db.seq.bookings, reference: Math.random().toString(36).slice(2, 10).toUpperCase(), customer_id: u.id, room_type_id: t.id, room_id: null, check_in: a.p_check_in, check_out: a.p_check_out, nights: nights, guests: Number(a.p_guests) || 1, guest_name: String(a.p_name).trim(), guest_phone: a.p_phone || null, note: a.p_note || null, total_amount: t.base_price * nights, currency: t.currency, status: 'checkout_pending', checkout_expires_at: new Date(Date.now() + 15 * 60000).toISOString(), confirmed_at: null, checked_in_at: null, checked_out_at: null, created_at: nowIso(), updated_at: nowIso() };
        db.t.bookings.push(b);
        db.seq.payments = (db.seq.payments || 0) + 1;
        db.t.payments.push({ id: db.seq.payments, booking_id: b.id, amount: b.total_amount, currency: b.currency, status: 'checkout_pending', gateway: null, transaction_id: null, paid_at: null, created_at: nowIso() });
        return b.id;
      },
      complete_mock_payment: function (db, a) {
        var u = needSignedIn();
        if (setting(db, 'allow_mock_payment', true) !== true) fail('Simulated payment is disabled');
        expireHolds(db);
        var b = getBooking(db, a.p_booking_id);
        if (b.customer_id !== u.id) fail('Booking not found');
        if (b.status !== 'checkout_pending') fail('Booking is not awaiting payment (it may have expired)');
        var approval = setting(db, 'require_approval', true) === true;
        var p = pay(db, b); if (p) { p.status = 'paid'; p.gateway = 'mock'; p.transaction_id = 'mock-' + b.id; p.paid_at = nowIso(); }
        b.status = approval ? 'pending' : 'confirmed'; b.checkout_expires_at = null; b.confirmed_at = approval ? null : nowIso();
        return null;
      },
      request_booking_cancellation: function (db, a) {
        var u = needSignedIn(); var b = getBooking(db, a.p_booking_id);
        if (b.customer_id !== u.id) fail('Booking not found');
        if (b.status === 'checkout_pending') { b.status = 'cancelled'; b.checkout_expires_at = null; db.t.payments.forEach(function (p) { if (p.booking_id === b.id && p.status === 'checkout_pending') p.status = 'failed'; }); return null; }
        if (b.status !== 'pending' && b.status !== 'confirmed') fail('This booking can no longer be cancelled online');
        var cutoff = Number(setting(db, 'cancel_cutoff_hours', 0));
        var free = new Date() <= new Date(new Date(b.check_in + 'T14:00:00').getTime() - cutoff * 3600000);
        db.seq.cancellations = (db.seq.cancellations || 0) + 1;
        var c = { id: db.seq.cancellations, booking_id: b.id, requested_by: u.id, reason: a.p_reason || null, status: free ? 'approved' : 'requested', is_eligible_for_refund: free, processed_by: null, processed_at: free ? nowIso() : null, refund_amount: free ? b.total_amount : 0, created_at: nowIso() };
        db.t.cancellations.push(c);
        if (free) { b.status = 'cancelled'; refund(db, b); } else { b.status = 'cancellation_requested'; }
        return null;
      },
      my_bookings: function (db) {
        var u = needSignedIn(); expireHolds(db);
        return db.t.bookings.filter(function (b) { return b.customer_id === u.id; }).sort(function (x, y) { return y.id - x.id; }).map(function (b) {
          var p = pay(db, b), c = canc(db, b), r = roomOf(db, b.room_id), show = ['confirmed', 'checked_in', 'checked_out'].indexOf(b.status) >= 0;
          return { id: b.id, reference: b.reference, status: b.status, check_in: b.check_in, check_out: b.check_out, nights: b.nights, guests: b.guests, room_type: typeName(db, b.room_type_id), total_amount: b.total_amount, currency: b.currency, checkout_expires_at: b.checkout_expires_at, room_number: show && r ? r.number : null, payment_status: p ? p.status : null, cancellation_status: c ? c.status : null };
        });
      },

      /* front desk */
      admin_list_bookings: function (db, a) {
        needMember(); expireHolds(db);
        return db.t.bookings.filter(function (b) { return !a.p_status || b.status === a.p_status; }).sort(function (x, y) { return y.id - x.id; }).map(function (b) { return bookingRow(db, b); });
      },
      todays_movements: function (db) {
        needMember(); var t = today();
        function row(b) { var r = roomOf(db, b.room_id); return { id: b.id, room_type_id: b.room_type_id, room_id: b.room_id, reference: b.reference, guest_name: b.guest_name, guests: b.guests, room_type: typeName(db, b.room_type_id), room_number: r ? r.number : null, status: b.status }; }
        return {
          arrivals: db.t.bookings.filter(function (b) { return b.check_in === t && (b.status === 'confirmed' || b.status === 'checked_in'); }).map(row),
          departures: db.t.bookings.filter(function (b) { return b.check_out === t && (b.status === 'checked_in' || b.status === 'checked_out'); }).map(row)
        };
      },
      staff_find_bookings: function (db, a) {
        needMember(); var q = String(a.p_query || '').trim().toLowerCase();
        return db.t.bookings.filter(function (b) { return (b.status === 'confirmed' || b.status === 'checked_in') && (!q || b.guest_name.toLowerCase().indexOf(q) >= 0 || b.reference.toLowerCase().indexOf(q) >= 0); })
          .sort(function (x, y) { return x.check_in < y.check_in ? -1 : x.check_in > y.check_in ? 1 : x.id - y.id; }).slice(0, 40)
          .map(function (b) { var r = roomOf(db, b.room_id); return { id: b.id, reference: b.reference, status: b.status, guest_name: b.guest_name, check_in: b.check_in, check_out: b.check_out, nights: b.nights, guests: b.guests, room_type_id: b.room_type_id, room_type: typeName(db, b.room_type_id), room_id: b.room_id, room_number: r ? r.number : null }; });
      },
      free_rooms_for_booking: function (db, a) {
        needAdmin(); var b = getBooking(db, a.p_booking_id);
        return db.t.rooms.filter(function (r) { return r.room_type_id === b.room_type_id; }).filter(function (r) {
          return !db.t.bookings.some(function (o) { return o.id !== b.id && o.room_id === r.id && ['confirmed', 'checked_in'].indexOf(o.status) >= 0 && overlaps(o, b.check_in, b.check_out); });
        }).sort(function (x, y) { return x.number < y.number ? -1 : 1; }).map(function (r) { return { id: r.id, number: r.number, floor: r.floor, status: r.status, current: r.id === b.room_id }; });
      },
      room_occupancy: function (db) {
        needMember(); var t = today();
        return db.t.bookings.filter(function (b) { return b.room_id && (b.status === 'checked_in' || (b.status === 'confirmed' && b.check_in === t)); })
          .map(function (b) { return { room_id: b.room_id, state: b.status === 'checked_in' ? 'in_house' : 'arrives_today', until: b.check_out }; });
      },
      admin_confirm_booking: function (db, a) { needAdmin(); var b = getBooking(db, a.p_booking_id); if (b.status !== 'pending') fail('Only a pending booking can be confirmed'); b.status = 'confirmed'; b.confirmed_at = nowIso(); return null; },
      admin_reject_booking: function (db, a) { needAdmin(); var b = getBooking(db, a.p_booking_id); if (b.status !== 'pending') fail('Only a pending booking can be declined'); b.status = 'rejected'; b.room_id = null; refund(db, b); return null; },
      admin_process_cancellation: function (db, a) {
        needAdmin(); var b = getBooking(db, a.p_booking_id); var c = canc(db, b);
        if (b.status !== 'cancellation_requested' || !c) fail('No cancellation request to process');
        c.processed_at = nowIso(); c.processed_by = me().id;
        if (a.p_approve) { c.status = 'approved'; b.status = 'cancelled'; b.room_id = null; if (a.p_refund !== false) { refund(db, b); c.refund_amount = b.total_amount; c.is_eligible_for_refund = true; } }
        else { c.status = 'rejected'; b.status = 'confirmed'; }
        return null;
      },
      admin_assign_room: function (db, a) {
        needAdmin(); var b = getBooking(db, a.p_booking_id);
        if (['confirmed', 'pending', 'checked_in'].indexOf(b.status) < 0) fail('This booking cannot be assigned a room');
        if (a.p_room_id == null) { b.room_id = null; return null; }
        var r = roomOf(db, Number(a.p_room_id)); if (!r) fail('Room not found');
        if (r.room_type_id !== b.room_type_id) fail('That room is not of the booked type');
        if (db.t.bookings.some(function (o) { return o.id !== b.id && o.room_id === r.id && ['confirmed', 'checked_in'].indexOf(o.status) >= 0 && overlaps(o, b.check_in, b.check_out); })) fail('That room is taken for these dates');
        b.room_id = r.id; return null;
      },
      admin_check_in: function (db, a) {
        needMember(); var b = getBooking(db, a.p_booking_id);
        if (b.status !== 'confirmed') fail('Only a confirmed booking can be checked in');
        if (!b.room_id) fail('Assign a room first');
        if (b.check_in > today()) fail('Check-in date has not arrived yet');
        b.status = 'checked_in'; b.checked_in_at = nowIso(); return null;
      },
      admin_check_out: function (db, a) {
        needMember(); var b = getBooking(db, a.p_booking_id);
        if (b.status !== 'checked_in') fail('Only a checked-in booking can be checked out');
        b.status = 'checked_out'; b.checked_out_at = nowIso();
        var r = roomOf(db, b.room_id);
        if (r) {
          r.status = 'dirty'; r.updated_at = nowIso();
          ['cleaning', 'linen', 'minibar'].forEach(function (ty, i) {
            if (db.t.tasks.some(function (t) { return t.room_id === r.id && t.type === ty && t.status !== 'done'; })) return;
            db.seq.tasks = (db.seq.tasks || 0) + 1;
            db.t.tasks.push({ id: db.seq.tasks, room_id: r.id, type: ty, status: 'pending', assignee_id: null, blocked_reason: null, sequence: i, updated_at: nowIso(), created_at: nowIso(), demo: false });
          });
        }
        return null;
      },
      admin_delete_booking: function (db, a) {
        needAdmin(); var b = getBooking(db, a.p_booking_id);
        if (['checkout_pending', 'pending', 'confirmed', 'checked_in', 'cancellation_requested'].indexOf(b.status) >= 0) fail('Only finished bookings can be deleted');
        db.t.bookings = db.t.bookings.filter(function (x) { return x.id !== b.id; });
        db.t.payments = db.t.payments.filter(function (p) { return p.booking_id !== b.id; });
        db.t.cancellations = db.t.cancellations.filter(function (c) { return c.booking_id !== b.id; });
        return null;
      },
      admin_mark_manual_paid: function (db, a) {
        needAdmin(); expireHolds(db); var b = getBooking(db, a.p_booking_id);
        if (b.status !== 'checkout_pending') return 'expired';
        var approval = setting(db, 'require_approval', true) === true, p = pay(db, b);
        if (p) { p.status = 'paid'; p.gateway = a.p_method || 'manual'; p.paid_at = nowIso(); }
        b.status = approval ? 'pending' : 'confirmed'; b.checkout_expires_at = null;
        return 'confirmed';
      },
      admin_record_manual_refund: function (db, a) { needAdmin(); var b = getBooking(db, a.p_booking_id); refund(db, b); return null; }
    };
    return function rpc(name, args) {
      return Promise.resolve().then(function () {
        var h = H[name];
        if (!h) return { data: null, error: { message: 'Could not find the function ' + name + ' in the schema cache', code: 'PGRST202' } };
        var db = client.db();
        try {
          var data = h(db, args || {});
          save(db);
          return { data: data === undefined ? null : clone(data), error: null };
        } catch (e) {
          return { data: null, error: { message: e.message } };
        }
      });
    };
  }

  /* ── Client ──────────────────────────────────────────────────────────────── */
  /* scope: 'staff' (password sign-in) or 'customer' (the one-click "Google" sign-in signs in as the demo guest). */
  function createDemoClient(scope) {
    var SESSION_KEY = 'accommodation:demo:session:' + scope;
    var listeners = [];
    var cache = null;
    var client = {
      demo: true,
      db: function () { if (!cache) cache = load(); return cache; },
      session: function () { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (_) { return null; } }
    };
    // Another tab may have changed the data: re-read before every operation.
    var origDb = client.db;
    client.db = function () { cache = null; return origDb(); };

    function emit(event, session) { listeners.slice().forEach(function (cb) { setTimeout(function () { try { cb(event, session); } catch (_) { /* ignore */ } }, 0); }); }
    function setSession(u) {
      var s = u ? { access_token: 'demo-token', user: { id: u.id, email: u.email, user_metadata: { full_name: u.displayName } } } : null;
      if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s)); else localStorage.removeItem(SESSION_KEY);
      return s;
    }
    client.auth = {
      getSession: function () { return Promise.resolve({ data: { session: client.session() }, error: null }); },
      getUser: function () { var s = client.session(); return Promise.resolve({ data: { user: s ? s.user : null }, error: null }); },
      onAuthStateChange: function (cb) {
        listeners.push(cb);
        return { data: { subscription: { unsubscribe: function () { listeners = listeners.filter(function (l) { return l !== cb; }); } } } };
      },
      signInWithPassword: function (c) {
        var email = String(c.email || '').toLowerCase();
        var u = USERS.filter(function (x) { return x.email === email && x.password === c.password; })[0];
        if (!u) return Promise.resolve({ data: { session: null }, error: { message: 'Invalid login credentials', status: 400 } });
        var s = setSession(u); emit('SIGNED_IN', s);
        return Promise.resolve({ data: { session: s, user: s.user }, error: null });
      },
      signInWithOAuth: function () {
        if (scope !== 'customer') return Promise.resolve({ data: null, error: { message: 'Google sign-in is not available in demo mode. Use a demo username and password.' } });
        var u = USERS.filter(function (x) { return x.id === 'u-guest'; })[0];
        var s = setSession(u); emit('SIGNED_IN', s);
        return Promise.resolve({ data: { provider: 'google' }, error: null });
      },
      signOut: function () { setSession(null); emit('SIGNED_OUT', null); return Promise.resolve({ error: null }); },
      signUp: function () { return Promise.resolve({ data: { user: null, session: null }, error: { message: 'Sign-up is disabled in demo mode.' } }); },
      resetPasswordForEmail: function () { return Promise.resolve({ data: {}, error: null }); },
      updateUser: function () { return Promise.resolve({ data: {}, error: { message: 'Password changes are disabled in demo mode.' } }); }
    };
    client.from = function (table) { return new Query(client, table); };
    client.rpc = makeRpc(client);
    client.storage = {
      from: function () {
        return {
          upload: function (path, file) {
            return new Promise(function (resolve) {
              var fr = new FileReader();
              fr.onload = function () { client._photos = client._photos || {}; client._photos[path] = fr.result; resolve({ data: { path: path }, error: null }); };
              fr.onerror = function () { resolve({ data: null, error: { message: 'Could not read the file' } }); };
              fr.readAsDataURL(file);
            });
          },
          getPublicUrl: function (path) { return { data: { publicUrl: (client._photos && client._photos[path]) || '' } }; }
        };
      }
    };
    var channel = { on: function () { return channel; }, subscribe: function (cb) { if (cb) setTimeout(function () { cb('SUBSCRIBED'); }, 0); return channel; } };
    client.channel = function () { return channel; };
    client.removeChannel = function () { return Promise.resolve('ok'); };
    return client;
  }

  window.createDemoClient = createDemoClient;
  window.DEMO_ACCOUNTS = USERS.map(function (u) { return { username: u.username, password: u.password, role: u.isAdmin ? 'admin' : (u.isMember ? 'staff' : 'guest') }; });
})();
