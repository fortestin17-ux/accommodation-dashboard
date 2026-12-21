-- 0001: Accommodation schema: rooms, room types, tasks, bookings, payments, gateways, accounts, RLS

set check_function_bodies = off;

create extension if not exists btree_gist with schema extensions;
create extension if not exists supabase_vault with schema vault;

CREATE SCHEMA accommodation;


--
-- Name: _account(uuid); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation._account(p_id uuid) RETURNS TABLE(id uuid, email text, username text, display_name text, letter_code text, is_active boolean, role text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select u.id,
         case when u.email like '%@users.noemail.invalid' then null else u.email end,
         coalesce(mu.username,
                  case when u.email like '%@users.noemail.invalid'
                       then nullif(trim(u.raw_user_meta_data->>'username_requested'), '')
                       else split_part(u.email, '@', 1) end),
         coalesce(u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name',
                  case when u.email like '%@users.noemail.invalid'
                       then nullif(trim(u.raw_user_meta_data->>'username_requested'), '')
                       else u.email end),
         null::text, true, case when m.is_admin then 'ADMIN' else 'STAFF' end
    from auth.users u
    left join accommodation.member_usernames mu on mu.user_id = u.id
    left join accommodation.members m on m.user_id = u.id
   where u.id = p_id
   limit 1;
$$;


--
-- Name: add_member_or_invite(text, boolean); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.add_member_or_invite(p_login text, p_admin boolean DEFAULT false) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare v_login text := lower(trim(coalesce(p_login, ''))); v_id uuid; v_email text;
begin
  if auth.uid() is not null and not accommodation.is_admin() then raise exception 'admin only'; end if;
  if v_login = '' then raise exception 'no account %', p_login; end if;
  select id into v_id from auth.users where lower(email) = v_login limit 1;
  if v_id is null then
    select user_id into v_id from accommodation.member_usernames where lower(username) = v_login;
  end if;
  if v_id is not null then
    perform accommodation.set_member(p_login, p_admin);
    select lower(a.email) into v_email from accommodation._account(v_id) a;
    delete from accommodation.access_invites where email = v_email;
    return 'added';
  end if;
  if v_login !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then raise exception 'no account %', p_login; end if;
  insert into accommodation.access_invites (email, is_admin, invited_by)
  values (v_login, coalesce(p_admin, false), auth.uid())
  on conflict (email) do update set is_admin = excluded.is_admin, invited_by = excluded.invited_by, created_at = now();
  return 'invited';
end $_$;


--
-- Name: admin_assign_room(bigint, bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_assign_room(p_booking_id bigint, p_room_id bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  b accommodation.bookings%rowtype;
  r accommodation.rooms%rowtype;
begin
  perform accommodation.require_member();
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status not in ('pending','confirmed','checked_in') then
    raise exception 'A room can only be assigned to a pending, confirmed or checked-in booking';
  end if;
  if p_room_id is not null then
    select * into r from accommodation.rooms where id = p_room_id;
    if not found or r.room_type_id is distinct from b.room_type_id then
      raise exception 'Room does not belong to the booked room type';
    end if;
  elsif b.status = 'checked_in' then
    raise exception 'A checked-in booking must keep its room';
  end if;
  update accommodation.bookings set room_id = p_room_id where id = b.id;
  perform accommodation.log_event(b.id, 'room_assigned', jsonb_build_object('room_id', p_room_id));
exception when exclusion_violation then
  raise exception 'That room is already booked for these dates';
end $$;


--
-- Name: admin_check_in(bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_check_in(p_booking_id bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare b accommodation.bookings%rowtype;
begin
  perform accommodation.require_member();
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'confirmed' then raise exception 'Only a confirmed booking can be checked in'; end if;
  if b.room_id is null then raise exception 'Assign a room first'; end if;
  if b.check_in > accommodation.local_today() then raise exception 'Check-in date has not arrived yet'; end if;
  update accommodation.bookings set status = 'checked_in', checked_in_at = now() where id = b.id;
  perform accommodation.log_event(b.id, 'checked_in');
end $$;


--
-- Name: admin_check_out(bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_check_out(p_booking_id bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare b accommodation.bookings%rowtype;
begin
  perform accommodation.require_member();
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'checked_in' then raise exception 'Only a checked-in booking can be checked out'; end if;
  update accommodation.bookings set status = 'checked_out', checked_out_at = now() where id = b.id;
  update accommodation.rooms set status = 'dirty' where id = b.room_id;
  insert into accommodation.tasks (room_id, type, sequence)
  select b.room_id, v.type, v.seq
    from (values ('cleaning', 0), ('linen', 1), ('minibar', 2)) as v(type, seq)
   where not exists (select 1 from accommodation.tasks t
                      where t.room_id = b.room_id and t.type = v.type and t.status <> 'done');
  perform accommodation.log_event(b.id, 'checked_out');
end $$;


--
-- Name: admin_confirm_booking(bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_confirm_booking(p_booking_id bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare b accommodation.bookings%rowtype;
begin
  perform accommodation.require_admin();
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'pending' then raise exception 'Only a pending booking can be confirmed'; end if;
  update accommodation.bookings set status = 'confirmed', confirmed_at = now() where id = b.id;
  perform accommodation.log_event(b.id, 'confirmed');
  perform accommodation.notify(b.customer_id, 'booking_confirmed', 'Booking confirmed',
    b.reference || ' · ' || b.check_in || ' → ' || b.check_out, b.id);
end $$;


--
-- Name: admin_delete_booking(bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_delete_booking(p_booking_id bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  b accommodation.bookings%rowtype;
  v_real_paid boolean;
begin
  if not accommodation.is_admin() then raise exception 'Not authorized'; end if;
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status = 'checked_in' then raise exception 'The guest is checked in; check them out first'; end if;
  select exists (select 1 from accommodation.payments
                  where booking_id = b.id and status = 'paid' and coalesce(gateway, '') <> 'mock')
    into v_real_paid;
  if v_real_paid then raise exception 'This booking has a real payment; refund or cancel it first'; end if;
  delete from accommodation.bookings where id = b.id;
end $$;


--
-- Name: admin_ids(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_ids() RETURNS SETOF uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select user_id from accommodation.members where is_admin
$$;


--
-- Name: admin_list_bookings(text, date, date); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_list_bookings(p_status text DEFAULT NULL::text, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform accommodation.require_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
        'id', b.id, 'reference', b.reference, 'status', b.status,
        'guest_name', b.guest_name, 'guest_phone', b.guest_phone, 'email', u.email, 'note', b.note,
        'check_in', b.check_in, 'check_out', b.check_out, 'nights', b.nights, 'guests', b.guests,
        'room_type_id', b.room_type_id, 'room_type', t.name,
        'room_id', b.room_id, 'room_number', r.number,
        'total_amount', b.total_amount, 'currency', b.currency,
        'payment_status', p.status, 'payment_gateway', p.gateway, 'cancellation_status', c.status,
        'cancellation_reason', c.reason, 'cancellation_refund_eligible', c.is_eligible_for_refund,
        'created_at', b.created_at)
      order by b.check_in desc, b.id desc)
    from accommodation.bookings b
    join accommodation.room_types t on t.id = b.room_type_id
    join auth.users u on u.id = b.customer_id
    left join accommodation.rooms r on r.id = b.room_id
    left join accommodation.payments p on p.booking_id = b.id
    left join accommodation.cancellations c on c.booking_id = b.id
    where (p_status is null or b.status = p_status)
      and (p_from is null or b.check_out >= p_from)
      and (p_to is null or b.check_in <= p_to)), '[]'::jsonb);
end $$;


--
-- Name: admin_mark_manual_paid(bigint, text, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_mark_manual_paid(p_booking_id bigint, p_method text, p_note text DEFAULT NULL::text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  b accommodation.bookings%rowtype;
  p accommodation.payments%rowtype;
  v_res text;
begin
  perform accommodation.require_admin();
  if p_method is null or p_method not in ('bank_transfer', 'payid', 'cash', 'card', 'other') then
    raise exception 'Choose how it was paid';
  end if;
  perform accommodation.expire_stale_holds();      -- a lapsed hold is flipped to 'expired' first (committed: no exception below)
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  select * into p from accommodation.payments where booking_id = b.id for update;
  if p.gateway is distinct from 'manual' then raise exception 'This booking was not set up for manual payment'; end if;
  if p.status = 'paid' then raise exception 'Already marked paid'; end if;
  if b.status <> 'checkout_pending' then return 'expired'; end if;

  v_res := accommodation.confirm_gateway_payment('manual', 'manual-' || b.id, b.id, p.transaction_id, 'manual:' || p_method, p.amount, p.currency);
  if v_res = 'late' then return 'expired'; end if;
  perform accommodation.log_event(b.id, 'manual_payment_recorded',
    jsonb_build_object('method', p_method, 'note', nullif(trim(coalesce(p_note, '')), '')));
  return 'confirmed';
end $$;


--
-- Name: admin_process_cancellation(bigint, boolean, boolean); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_process_cancellation(p_booking_id bigint, p_approve boolean, p_refund boolean DEFAULT NULL::boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  b accommodation.bookings%rowtype;
  c accommodation.cancellations%rowtype;
  v_refund boolean;
  v_paid numeric;
begin
  perform accommodation.require_admin();
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'cancellation_requested' then raise exception 'No cancellation request to process'; end if;
  select * into c from accommodation.cancellations where booking_id = b.id;

  if p_approve then
    v_refund := coalesce(p_refund, c.is_eligible_for_refund);
    select coalesce(sum(amount), 0) into v_paid from accommodation.payments where booking_id = b.id and status = 'paid';
    update accommodation.bookings set status = 'cancelled' where id = b.id;
    if v_refund then
      update accommodation.payments set status = 'refunded' where booking_id = b.id and status = 'paid';
    end if;
    update accommodation.cancellations
       set status = 'approved', processed_by = auth.uid(), processed_at = now(),
           refund_amount = case when v_refund then v_paid else 0 end
     where booking_id = b.id;
    perform accommodation.log_event(b.id, 'cancellation_approved', jsonb_build_object('refund', v_refund));
    perform accommodation.notify(b.customer_id, 'cancellation_approved', 'Cancellation approved', b.reference, b.id);
  else
    update accommodation.bookings
       set status = case when b.confirmed_at is not null then 'confirmed' else 'pending' end
     where id = b.id;
    update accommodation.cancellations
       set status = 'rejected', processed_by = auth.uid(), processed_at = now()
     where booking_id = b.id;
    perform accommodation.log_event(b.id, 'cancellation_rejected');
    perform accommodation.notify(b.customer_id, 'cancellation_rejected', 'Cancellation declined', b.reference, b.id);
  end if;
end $$;


--
-- Name: admin_record_manual_refund(bigint, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_record_manual_refund(p_booking_id bigint, p_note text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform accommodation.require_admin();
  update accommodation.payments set status = 'refunded'
   where booking_id = p_booking_id and gateway = 'manual' and status = 'refund_pending';
  if not found then raise exception 'No manual refund is waiting for this booking'; end if;
  perform accommodation.log_event(p_booking_id, 'manual_refunded', jsonb_build_object('note', nullif(trim(coalesce(p_note, '')), '')));
end $$;


--
-- Name: admin_reject_booking(bigint, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.admin_reject_booking(p_booking_id bigint, p_reason text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare b accommodation.bookings%rowtype;
begin
  perform accommodation.require_admin();
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'pending' then raise exception 'Only a pending booking can be rejected'; end if;
  update accommodation.bookings set status = 'rejected', room_id = null where id = b.id;
  update accommodation.payments set status = 'refunded' where booking_id = b.id and status = 'paid';
  perform accommodation.log_event(b.id, 'rejected', jsonb_build_object('reason', p_reason));
  perform accommodation.notify(b.customer_id, 'booking_rejected', 'Booking declined',
    b.reference || coalesce(' · ' || nullif(trim(p_reason), ''), ''), b.id);
end $$;


--
-- Name: booking_policy(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.booking_policy() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'check_in_time', '14:00',
    'check_out_time', coalesce(accommodation.setting_json('check_out_time') #>> '{}', '11:00'),
    'cancel_cutoff_hours', coalesce((accommodation.setting_json('cancel_cutoff_hours') #>> '{}')::numeric, 0),
    'require_approval', coalesce(accommodation.setting_json('require_approval') = 'true'::jsonb, false),
    'allow_mock_payment', coalesce(accommodation.setting_json('allow_mock_payment') = 'true'::jsonb, false))
$$;


--
-- Name: claim_invite(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.claim_invite() RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_email text; v_admin boolean;
begin
  if auth.uid() is null then return false; end if;
  select lower(u.email) into v_email
    from auth.users u
   where u.id = auth.uid() and u.email_confirmed_at is not null
     and exists (select 1 from auth.identities i
                  where i.user_id = u.id and i.provider = 'google'
                    and lower(i.identity_data->>'email') = lower(u.email));
  if v_email is null then return false; end if;
  select i.is_admin into v_admin from accommodation.access_invites i where i.email = v_email;
  if not found then return false; end if;
  if not exists (select 1 from accommodation._account(auth.uid()) a where a.is_active) then return false; end if;
  insert into accommodation.members (user_id, is_admin) values (auth.uid(), v_admin)
  on conflict (user_id) do nothing;
  delete from accommodation.access_invites where email = v_email;
  return true;
end $$;


--
-- Name: complete_mock_payment(bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.complete_mock_payment(p_booking_id bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_uid uuid := auth.uid();
  b accommodation.bookings%rowtype;
  v_approval boolean;
begin
  if v_uid is null then raise exception 'Sign in required'; end if;
  if coalesce(accommodation.setting_json('allow_mock_payment') = 'true'::jsonb, false) is not true then
    raise exception 'Simulated payment is disabled';
  end if;
  perform accommodation.expire_stale_holds();
  select * into b from accommodation.bookings where id = p_booking_id and customer_id = v_uid for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'checkout_pending' then
    raise exception 'Booking is not awaiting payment (it may have expired)';
  end if;

  v_approval := coalesce(accommodation.setting_json('require_approval') = 'true'::jsonb, false);
  update accommodation.payments
     set status = 'paid', gateway = 'mock', transaction_id = 'mock-' || b.id, paid_at = now()
   where booking_id = b.id;
  update accommodation.bookings
     set status = case when v_approval then 'pending' else 'confirmed' end,
         checkout_expires_at = null,
         confirmed_at = case when v_approval then null else now() end
   where id = b.id;

  perform accommodation.log_event(b.id, 'payment_completed', jsonb_build_object('gateway', 'mock'));
  perform accommodation.notify_admins(
    case when v_approval then 'booking_pending' else 'booking_confirmed' end,
    case when v_approval then 'New booking awaiting approval' else 'New booking confirmed' end,
    b.reference || ' · ' || b.guest_name || ' · ' || b.check_in || ' → ' || b.check_out, b.id);
  if not v_approval then
    perform accommodation.notify(v_uid, 'booking_confirmed', 'Booking confirmed',
      b.reference || ' · ' || b.check_in || ' → ' || b.check_out, b.id);
  end if;
end $$;


--
-- Name: confirm_gateway_payment(text, text, bigint, text, text, numeric, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.confirm_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text, p_payment_ref text, p_amount numeric, p_currency text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  b accommodation.bookings%rowtype;
  p accommodation.payments%rowtype;
  v_approval boolean;
begin
  insert into accommodation.payment_events (gateway, event_id) values (p_gateway, p_event_id) on conflict do nothing;
  if not found then return 'duplicate'; end if;

  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  select * into p from accommodation.payments where booking_id = b.id for update;
  if p.status = 'paid' then return 'duplicate'; end if;
  if p.gateway is distinct from p_gateway or p.transaction_id is distinct from p_order_ref then
    raise exception 'Order does not match this booking';
  end if;
  if p.amount <> p_amount or lower(p.currency) <> lower(p_currency) then
    raise exception 'Paid amount % % does not match booking % %', p_amount, p_currency, p.amount, p.currency;
  end if;

  -- paid after the hold lapsed: the room may have been re-booked, so never confirm.
  if b.status <> 'checkout_pending' then
    update accommodation.payments set gateway_ref = p_payment_ref where id = p.id;
    perform accommodation.log_event(b.id, p_gateway || '_payment_late', jsonb_build_object('status', b.status));
    return 'late';
  end if;

  v_approval := coalesce(accommodation.setting_json('require_approval') = 'true'::jsonb, false);
  update accommodation.payments
     set status = 'paid', paid_at = now(), gateway_ref = p_payment_ref where id = p.id;
  update accommodation.bookings
     set status = case when v_approval then 'pending' else 'confirmed' end,
         checkout_expires_at = null,
         confirmed_at = case when v_approval then null else now() end
   where id = b.id;
  perform accommodation.log_event(b.id, 'payment_completed', jsonb_build_object('gateway', p_gateway));
  perform accommodation.notify_admins(
    case when v_approval then 'booking_pending' else 'booking_confirmed' end,
    case when v_approval then 'New booking awaiting approval' else 'New booking confirmed' end,
    b.reference || ' · ' || b.guest_name || ' · ' || b.check_in || ' → ' || b.check_out, b.id);
  if not v_approval then
    perform accommodation.notify(b.customer_id, 'booking_confirmed', 'Booking confirmed',
      b.reference || ' · ' || b.check_in || ' → ' || b.check_out, b.id);
  end if;
  return 'confirmed';
end $$;


--
-- Name: confirm_stripe_payment(text, bigint, text, text, numeric, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.confirm_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text, p_payment_intent text, p_amount numeric, p_currency text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  b accommodation.bookings%rowtype;
  p accommodation.payments%rowtype;
  v_approval boolean;
begin
  insert into accommodation.stripe_events (event_id) values (p_event_id) on conflict do nothing;
  if not found then return 'duplicate'; end if;

  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  select * into p from accommodation.payments where booking_id = b.id for update;
  if p.status = 'paid' then return 'duplicate'; end if;
  if p.transaction_id is distinct from p_session_id then raise exception 'Session does not match this booking'; end if;
  if p.amount <> p_amount or lower(p.currency) <> lower(p_currency) then
    raise exception 'Paid amount % % does not match booking % %', p_amount, p_currency, p.amount, p.currency;
  end if;

  -- paid after the hold lapsed: the room may have been re-booked, so never confirm.
  if b.status <> 'checkout_pending' then
    update accommodation.payments set gateway_ref = p_payment_intent where id = p.id;
    perform accommodation.log_event(b.id, 'stripe_payment_late', jsonb_build_object('status', b.status));
    return 'late';
  end if;

  v_approval := coalesce(accommodation.setting_json('require_approval') = 'true'::jsonb, false);
  update accommodation.payments
     set status = 'paid', paid_at = now(), gateway_ref = p_payment_intent where id = p.id;
  update accommodation.bookings
     set status = case when v_approval then 'pending' else 'confirmed' end,
         checkout_expires_at = null,
         confirmed_at = case when v_approval then null else now() end
   where id = b.id;
  perform accommodation.log_event(b.id, 'payment_completed', jsonb_build_object('gateway', 'stripe'));
  perform accommodation.notify_admins(
    case when v_approval then 'booking_pending' else 'booking_confirmed' end,
    case when v_approval then 'New booking awaiting approval' else 'New booking confirmed' end,
    b.reference || ' · ' || b.guest_name || ' · ' || b.check_in || ' → ' || b.check_out, b.id);
  if not v_approval then
    perform accommodation.notify(b.customer_id, 'booking_confirmed', 'Booking confirmed',
      b.reference || ' · ' || b.check_in || ' → ' || b.check_out, b.id);
  end if;
  return 'confirmed';
end $$;


--
-- Name: create_booking_hold(bigint, date, date, integer, text, text, text, integer); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.create_booking_hold(p_room_type_id bigint, p_check_in date, p_check_out date, p_guests integer, p_name text, p_phone text DEFAULT NULL::text, p_note text DEFAULT NULL::text, p_hold_minutes integer DEFAULT 15) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_uid uuid := auth.uid();
  v_type accommodation.room_types%rowtype;
  v_nights int;
  v_id bigint;
begin
  if v_uid is null then raise exception 'Sign in required'; end if;
  if p_hold_minutes < 1 or p_hold_minutes > 30 then raise exception 'Hold must be 1-30 minutes'; end if;
  if p_check_in is null or p_check_out is null or p_check_out <= p_check_in then
    raise exception 'Check-out must be after check-in';
  end if;
  v_nights := p_check_out - p_check_in;
  if v_nights > 60 then raise exception 'Stays are limited to 60 nights'; end if;
  if p_check_in < accommodation.local_today() then raise exception 'Check-in cannot be in the past'; end if;
  if length(trim(coalesce(p_name, ''))) < 2 then raise exception 'Guest name is required'; end if;

  -- The row lock serialises concurrent bookings of the same type, so the last room cannot
  -- be sold twice between the availability count and the insert.
  select * into v_type from accommodation.room_types where id = p_room_type_id for update;
  if not found or not v_type.is_active then raise exception 'Room type not available'; end if;
  if p_guests is null or p_guests < 1 or p_guests > v_type.capacity then
    raise exception 'This room type sleeps % guests at most', v_type.capacity;
  end if;

  perform accommodation.expire_stale_holds();
  if accommodation.type_rooms_left(p_room_type_id, p_check_in, p_check_out) < 1 then
    raise exception 'No rooms left for these dates';
  end if;

  insert into accommodation.customers (user_id, name, phone)
  values (v_uid, trim(p_name), nullif(trim(coalesce(p_phone, '')), ''))
  on conflict (user_id) do update
    set name = excluded.name, phone = coalesce(excluded.phone, accommodation.customers.phone);

  insert into accommodation.bookings
    (customer_id, room_type_id, check_in, check_out, guests, guest_name, guest_phone, note,
     total_amount, currency, status, checkout_expires_at)
  values (v_uid, p_room_type_id, p_check_in, p_check_out, p_guests, trim(p_name),
          nullif(trim(coalesce(p_phone, '')), ''), nullif(trim(coalesce(p_note, '')), ''),
          v_type.base_price * v_nights, v_type.currency, 'checkout_pending',
          now() + make_interval(mins => p_hold_minutes))
  returning id into v_id;

  insert into accommodation.payments (booking_id, amount, currency)
  values (v_id, v_type.base_price * v_nights, v_type.currency);

  perform accommodation.log_event(v_id, 'checkout_started',
    jsonb_build_object('room_type_id', p_room_type_id, 'check_in', p_check_in, 'check_out', p_check_out));
  return v_id;
end $$;


--
-- Name: delete_account(uuid); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.delete_account(p_user_id uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if not accommodation.is_admin() then raise exception 'admin only'; end if;
  if p_user_id is null then raise exception 'no account'; end if;
  if p_user_id = auth.uid() then raise exception 'you cannot delete your own account'; end if;
  if not exists (select 1 from auth.users where id = p_user_id) then raise exception 'no account'; end if;
  if exists (select 1 from accommodation.members where user_id = p_user_id and is_admin)
     and (select count(*) from accommodation.members where is_admin) <= 1 then
    raise exception 'cannot delete the last admin';
  end if;
  if exists (select 1 from accommodation.customers where user_id = p_user_id) then
    return 'in_use';   -- a guest account of the public booking page
  end if;

  begin
    update accommodation.access_requests set reviewed_by = null where reviewed_by = p_user_id;
    delete from auth.users where id = p_user_id;
  exception when foreign_key_violation then
    return 'in_use';   -- the sub-transaction rolls the update back
  end;
  return 'deleted';
end $$;


--
-- Name: deny_access_request(uuid); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.deny_access_request(p_user_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if not accommodation.is_admin() then raise exception 'admin only'; end if;
  update accommodation.access_requests
     set status = 'rejected', reviewed_by = auth.uid(), reviewed_at = now()
   where user_id = p_user_id and status = 'pending';
end $$;


--
-- Name: expire_stale_holds(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.expire_stale_holds() RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  with e as (
    update accommodation.bookings set status = 'expired'
     where status = 'checkout_pending' and checkout_expires_at < now()
    returning id)
  update accommodation.payments p set status = 'failed'
   where p.booking_id in (select id from e) and p.status = 'checkout_pending'
$$;


--
-- Name: fail_gateway_payment(text, text, bigint, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.fail_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  insert into accommodation.payment_events (gateway, event_id) values (p_gateway, p_event_id) on conflict do nothing;
  if not found then return; end if;
  update accommodation.payments set status = 'failed'
   where booking_id = p_booking_id and gateway = p_gateway and transaction_id = p_order_ref and status = 'checkout_pending';
  if found then
    update accommodation.bookings set status = 'expired', checkout_expires_at = null
     where id = p_booking_id and status = 'checkout_pending';
  end if;
  perform accommodation.log_event(p_booking_id, p_gateway || '_checkout_failed', jsonb_build_object('order', p_order_ref));
end $$;


--
-- Name: fail_stripe_payment(text, bigint, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.fail_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  insert into accommodation.stripe_events (event_id) values (p_event_id) on conflict do nothing;
  if not found then return; end if;
  update accommodation.payments set status = 'failed'
   where booking_id = p_booking_id and transaction_id = p_session_id and status = 'checkout_pending';
  if found then
    update accommodation.bookings set status = 'expired', checkout_expires_at = null
     where id = p_booking_id and status = 'checkout_pending';
  end if;
  perform accommodation.log_event(p_booking_id, 'stripe_checkout_failed', jsonb_build_object('session', p_session_id));
end $$;


--
-- Name: free_rooms_for_booking(bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.free_rooms_for_booking(p_booking_id bigint) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare b accommodation.bookings%rowtype;
begin
  if not accommodation.is_member() then raise exception 'Not authorized'; end if;
  select * into b from accommodation.bookings where id = p_booking_id;
  if not found then raise exception 'Booking not found'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', r.id, 'number', r.number, 'floor', r.floor,
             'status', r.status, 'current', r.id is not distinct from b.room_id)
           order by r.floor, r.number)
      from accommodation.rooms r
     where r.room_type_id = b.room_type_id
       and not exists (
         select 1 from accommodation.bookings o
          where o.room_id = r.id and o.id <> b.id
            and o.status in ('checkout_pending','pending','confirmed','cancellation_requested','checked_in')
            and daterange(o.check_in, o.check_out) && daterange(b.check_in, b.check_out))
  ), '[]'::jsonb);
end $$;


--
-- Name: get_my_access(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.get_my_access() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'id', a.id, 'email', a.email, 'username', a.username, 'displayName', a.display_name,
    'letterCode', a.letter_code, 'isActive', a.is_active,
    'isAdmin', accommodation.is_admin(),
    'isMember', accommodation.is_member())
  from accommodation._account(auth.uid()) a;
$$;


--
-- Name: is_admin(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.is_admin() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select exists (select 1 from accommodation.members m where m.user_id = auth.uid() and m.is_admin);
$$;


--
-- Name: is_member(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.is_member() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select exists (select 1 from accommodation.members m where m.user_id = auth.uid());
$$;


--
-- Name: kpi_now(interval); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.kpi_now(p_window interval DEFAULT '7 days'::interval) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if not accommodation.is_member() then raise exception 'Not authorized'; end if;
  return accommodation.kpi_now_core(p_window);
end $$;


--
-- Name: kpi_now_core(interval); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.kpi_now_core(p_window interval DEFAULT '7 days'::interval) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  with turnarounds as (
    select r.changed_at - d.changed_at as duration
    from accommodation.room_status_log r
    join lateral (
      select changed_at from accommodation.room_status_log d2
      where d2.room_id = r.room_id and d2.to_status = 'dirty' and d2.changed_at < r.changed_at
      order by d2.changed_at desc limit 1
    ) d on true
    where r.to_status = 'ready' and r.changed_at > now() - p_window
  ),
  log_with_next as (
    select room_id, to_status, changed_at,
      lead(to_status) over (partition by room_id order by changed_at) as next_status
    from accommodation.room_status_log
    where changed_at > now() - p_window
  ),
  backlog as (
    select coalesce(jsonb_object_agg(type, cnt), '{}'::jsonb) as by_team
    from (select type, count(*) cnt from accommodation.tasks where status <> 'done' group by type) t
  )
  select jsonb_build_object(
    'sellableRooms', (select count(*) from accommodation.rooms where status = 'ready'),
    'avgTurnaroundMin', (select coalesce(round(avg(extract(epoch from duration)) / 60), 0)::int from turnarounds),
    'reinspectionRate', (
      select case when count(*) filter (where to_status = 'inspect' and next_status is not null) = 0 then 0
        else round(100.0 * count(*) filter (where to_status = 'inspect' and next_status in ('dirty', 'cleaning'))
                    / count(*) filter (where to_status = 'inspect' and next_status is not null), 1)
      end
      from log_with_next
    ),
    'backlogByTeam', (select by_team from backlog),
    'takenAt', now()
  );
$$;




--
-- Name: kpi_snapshots; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.kpi_snapshots (
    id bigint CONSTRAINT kpi_snapshots_id_not_null NOT NULL,
    taken_at timestamp with time zone DEFAULT now() CONSTRAINT kpi_snapshots_taken_at_not_null NOT NULL,
    sellable_rooms integer CONSTRAINT kpi_snapshots_sellable_rooms_not_null NOT NULL,
    avg_turnaround_min integer CONSTRAINT kpi_snapshots_avg_turnaround_min_not_null NOT NULL,
    reinspection_rate numeric CONSTRAINT kpi_snapshots_reinspection_rate_not_null NOT NULL,
    backlog_by_team jsonb DEFAULT '{}'::jsonb CONSTRAINT kpi_snapshots_backlog_by_team_not_null NOT NULL
);


--
-- Name: kpi_snapshot_save(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.kpi_snapshot_save() RETURNS accommodation.kpi_snapshots
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v jsonb; v_row accommodation.kpi_snapshots;
begin
  if not accommodation.page_access('kpi') then raise exception 'admin only'; end if;
  v := accommodation.kpi_now();
  insert into accommodation.kpi_snapshots (sellable_rooms, avg_turnaround_min, reinspection_rate, backlog_by_team)
  values ((v->>'sellableRooms')::int, (v->>'avgTurnaroundMin')::int, (v->>'reinspectionRate')::numeric, v->'backlogByTeam')
  returning * into v_row;
  return v_row;
end $$;


--
-- Name: list_assignable_staff(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.list_assignable_staff() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select case when accommodation.page_access('task-board') then
    coalesce((
      select jsonb_agg(jsonb_build_object(
          'userId', a.id, 'username', a.username, 'displayName', a.display_name,
          'isAdmin', m.is_admin, 'isMember', true)
        order by a.username)
      from accommodation.members m
      join accommodation._account(m.user_id) a on true
    ), '[]'::jsonb)
  else '[]'::jsonb end;
$$;


--
-- Name: list_invites(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.list_invites() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select case when accommodation.is_admin() then
    coalesce((select jsonb_agg(jsonb_build_object('email', i.email, 'isAdmin', i.is_admin, 'createdAt', i.created_at)
                               order by i.created_at) from accommodation.access_invites i), '[]'::jsonb)
  else '[]'::jsonb end;
$$;


--
-- Name: list_members(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.list_members() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select case when accommodation.is_admin() then
    coalesce((
      select jsonb_agg(jsonb_build_object(
          'userId', a.id, 'email', a.email, 'username', a.username, 'displayName', a.display_name,
          'isAdmin', coalesce(m.is_admin, false),
          'isMember', (m.user_id is not null),
          'requested', (r.user_id is not null), 'requestedAt', r.requested_at)
        order by (r.user_id is null), a.username)
      from (
        select m2.user_id as id from accommodation.members m2
        union select r2.user_id from accommodation.access_requests r2 where r2.status = 'pending'
      ) ids
      join accommodation._account(ids.id) a on true
      left join accommodation.members m on m.user_id = ids.id
      left join accommodation.access_requests r on r.user_id = ids.id and r.status = 'pending'
    ), '[]'::jsonb)
  else '[]'::jsonb end;
$$;


--
-- Name: local_today(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.local_today() RETURNS date
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select (now() at time zone 'Asia/Ho_Chi_Minh')::date
$$;


--
-- Name: log_event(bigint, text, jsonb); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.log_event(p_booking bigint, p_type text, p_payload jsonb DEFAULT '{}'::jsonb) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  insert into accommodation.booking_events (booking_id, event_type, actor_id, actor_role, payload)
  values (p_booking, p_type, auth.uid(),
          case when accommodation.is_admin() then 'admin'
               when accommodation.is_member() then 'staff' else 'customer' end,
          p_payload)
$$;


--
-- Name: log_room_status(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.log_room_status() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if (tg_op = 'INSERT') or (old.status is distinct from new.status) then
    insert into accommodation.room_status_log (room_id, from_status, to_status)
    values (new.id, case when tg_op = 'INSERT' then null else old.status end, new.status);
  end if;
  return new;
end $$;


--
-- Name: login_email(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.login_email(p_login text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select u.email
    from accommodation.member_usernames mu
    join accommodation.members m on m.user_id = mu.user_id
    join auth.users u on u.id = mu.user_id
   where lower(mu.username) = lower(trim(p_login))
   limit 1;
$$;


--
-- Name: my_bookings(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.my_bookings() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'reference', b.reference, 'status', b.status,
      'check_in', b.check_in, 'check_out', b.check_out, 'nights', b.nights, 'guests', b.guests,
      'room_type', t.name, 'total_amount', b.total_amount, 'currency', b.currency,
      'checkout_expires_at', b.checkout_expires_at,
      'room_number', case when b.status in ('confirmed','checked_in','checked_out') then r.number end,
      'payment_status', p.status,
      'cancellation_status', c.status)
    order by b.check_in desc, b.id desc), '[]'::jsonb)
  from accommodation.bookings b
  join accommodation.room_types t on t.id = b.room_type_id
  left join accommodation.rooms r on r.id = b.room_id
  left join accommodation.payments p on p.booking_id = b.id
  left join accommodation.cancellations c on c.booking_id = b.id
  where b.customer_id = auth.uid()
$$;


--
-- Name: notify(uuid, text, text, text, bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.notify(p_recipient uuid, p_type text, p_title text, p_body text, p_booking bigint) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  insert into accommodation.notifications (recipient_id, type, title, body, booking_id)
  values (p_recipient, p_type, p_title, p_body, p_booking)
$$;


--
-- Name: notify_admins(text, text, text, bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.notify_admins(p_type text, p_title text, p_body text, p_booking bigint) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  insert into accommodation.notifications (recipient_id, type, title, body, booking_id)
  select a, p_type, p_title, p_body, p_booking from accommodation.admin_ids() a
$$;


--
-- Name: page_access(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.page_access(p text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select accommodation.is_admin() or (
    p in ('bookings', 'room-types', 'task-board', 'kpi')
    and accommodation.is_member()
    and coalesce((
      select s.value -> p -> 'staff' = 'true'::jsonb
      from accommodation.app_settings s where s.key = 'nav_perms'
    ), false)
  );
$$;


--
-- Name: payment_gateway_clear(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.payment_gateway_clear(p_gateway text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare c accommodation.payment_gateways%rowtype;
begin
  select * into c from accommodation.payment_gateways where gateway = p_gateway;
  if found then
    if c.secret_id is not null then delete from vault.secrets where id = c.secret_id; end if;
    delete from accommodation.payment_gateways where gateway = p_gateway;
  end if;
end $$;


--
-- Name: payment_gateway_get(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.payment_gateway_get(p_gateway text) RETURNS TABLE(config jsonb, mode text, enabled boolean, updated_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce((select s.decrypted_secret::jsonb from vault.decrypted_secrets s where s.id = c.secret_id), '{}'::jsonb),
         c.mode, c.enabled, c.updated_at
    from accommodation.payment_gateways c
   where c.gateway = p_gateway
$$;


--
-- Name: payment_gateway_set(text, jsonb, text, boolean, uuid); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.payment_gateway_set(p_gateway text, p_config jsonb, p_mode text, p_enabled boolean, p_user uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  c accommodation.payment_gateways%rowtype;
  v_old jsonb := '{}'::jsonb;
  v_new jsonb;
  v_merged jsonb;
begin
  insert into accommodation.payment_gateways (gateway) values (p_gateway) on conflict (gateway) do nothing;
  select * into c from accommodation.payment_gateways where gateway = p_gateway for update;

  if c.secret_id is not null then
    select coalesce(s.decrypted_secret::jsonb, '{}'::jsonb) into v_old from vault.decrypted_secrets s where s.id = c.secret_id;
  end if;
  select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) into v_new
    from jsonb_each(coalesce(p_config, '{}'::jsonb)) e
   where nullif(e.value #>> '{}', '') is not null;
  v_merged := coalesce(v_old, '{}'::jsonb) || v_new;

  if v_merged <> '{}'::jsonb then
    if c.secret_id is null then
      c.secret_id := vault.create_secret(v_merged::text, 'accommodation_gateway_' || p_gateway, p_gateway || ' credentials (Settings > Payments)');
    else
      perform vault.update_secret(c.secret_id, v_merged::text);
    end if;
  end if;

  update accommodation.payment_gateways
     set secret_id = c.secret_id,
         mode = coalesce(p_mode, c.mode),
         enabled = coalesce(p_enabled, c.enabled),
         updated_at = now(), updated_by = p_user
   where gateway = p_gateway;
end $$;


--
-- Name: payments_hold_stripe_refund(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.payments_hold_stripe_refund() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if old.status = 'paid' and new.status = 'refunded' and old.gateway in ('stripe', 'paypal', 'square', 'eway', 'manual')
     and coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'authenticated' then
    new.status := 'refund_pending';
  end if;
  return new;
end $$;


--
-- Name: protect_demo_tag(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.protect_demo_tag() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  -- auth.uid() is null for a direct SQL-editor/service-role session (this file's
  -- own seed insert below included) — same idiom as set_member()/remove_member()
  -- in 0001/0003, so admin tooling run by hand isn't blocked by a check meant
  -- for the app's own authenticated sessions.
  if auth.uid() is not null and not accommodation.is_admin() then
    if (tg_op = 'UPDATE' and new.demo is distinct from old.demo)
       or (tg_op = 'INSERT' and new.demo) then
      raise exception 'only an admin may change the demo tag' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;


--
-- Name: purge_demo_data(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.purge_demo_data() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if not accommodation.is_admin() then raise exception 'admin only' using errcode = '42501'; end if;
  delete from accommodation.tasks where demo;
  delete from accommodation.rooms where demo;
end $$;


--
-- Name: record_gateway_refund(text, bigint, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.record_gateway_refund(p_gateway text, p_booking_id bigint, p_refund_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  update accommodation.payments set status = 'refunded'
   where booking_id = p_booking_id and gateway = p_gateway
     and (status in ('paid', 'checkout_pending', 'refund_pending') or (status = 'failed' and gateway_ref is not null));
  perform accommodation.log_event(p_booking_id, p_gateway || '_refunded', jsonb_build_object('refund', p_refund_id));
end $$;


--
-- Name: record_stripe_refund(bigint, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.record_stripe_refund(p_booking_id bigint, p_refund_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  update accommodation.payments set status = 'refunded'
   where booking_id = p_booking_id
     and (status in ('paid', 'checkout_pending', 'refund_pending')
          or (status = 'failed' and gateway_ref is not null));
  perform accommodation.log_event(p_booking_id, 'stripe_refunded', jsonb_build_object('refund', p_refund_id));
end $$;


--
-- Name: refund_pending_gateway_payments(text, bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.refund_pending_gateway_payments(p_gateway text, p_booking_id bigint DEFAULT NULL::bigint) RETURNS TABLE(payment_id bigint, booking_id bigint, gateway_ref text, amount numeric, currency text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select p.id, p.booking_id, p.gateway_ref, p.amount, p.currency
    from accommodation.payments p
   where p.status = 'refund_pending' and p.gateway = p_gateway and p.gateway_ref is not null
     and (p_booking_id is null or p.booking_id = p_booking_id)
$$;


--
-- Name: refund_pending_payments(bigint); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.refund_pending_payments(p_booking_id bigint DEFAULT NULL::bigint) RETURNS TABLE(payment_id bigint, booking_id bigint, gateway_ref text, amount numeric)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select p.id, p.booking_id, p.gateway_ref, p.amount
    from accommodation.payments p
   where p.status = 'refund_pending' and p.gateway = 'stripe' and p.gateway_ref is not null
     and (p_booking_id is null or p.booking_id = p_booking_id)
$$;


--
-- Name: remove_invite(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.remove_invite(p_email text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if not accommodation.is_admin() then raise exception 'admin only'; end if;
  delete from accommodation.access_invites where email = lower(trim(p_email));
end $$;


--
-- Name: remove_member(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.remove_member(p_login text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_id uuid;
begin
  if auth.uid() is not null and not accommodation.is_admin() then raise exception 'admin only'; end if;
  select id into v_id from auth.users where lower(email) = lower(trim(p_login)) limit 1;
  if v_id is null then
    select user_id into v_id from accommodation.member_usernames where lower(username) = lower(trim(p_login));
  end if;
  if v_id is null then raise exception 'no account %', p_login; end if;
  -- never leave the system without an admin
  if exists (select 1 from accommodation.members where user_id = v_id and is_admin)
     and (select count(*) from accommodation.members where is_admin) <= 1 then
    raise exception 'cannot remove the last admin';
  end if;
  delete from accommodation.members where user_id = v_id;
  delete from accommodation.member_usernames where user_id = v_id;
end $$;


--
-- Name: request_access(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.request_access() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_email text; v_username text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select lower(u.email), nullif(trim(u.raw_user_meta_data->>'username_requested'), '')
    into v_email, v_username from auth.users u where u.id = auth.uid();
  if v_email is null or v_email not like '%@users.noemail.invalid' then v_username := null; end if;
  if v_username is not null and (char_length(v_username) not between 2 and 32 or v_username ~ '[@[:cntrl:]]') then
    v_username := null;
  end if;
  insert into accommodation.access_requests (user_id, requested_at, status, reviewed_by, reviewed_at, username)
  values (auth.uid(), now(), 'pending', null, null, v_username)
  on conflict (user_id) do update
    set requested_at = now(), status = 'pending', reviewed_by = null, reviewed_at = null, username = excluded.username
    where accommodation.access_requests.status <> 'approved'
       or not exists (select 1 from accommodation.members m where m.user_id = auth.uid());
end $$;


--
-- Name: request_booking_cancellation(bigint, text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.request_booking_cancellation(p_booking_id bigint, p_reason text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_uid uuid := auth.uid();
  b accommodation.bookings%rowtype;
  v_cutoff numeric;
  v_free boolean;
  v_paid numeric;
begin
  if v_uid is null then raise exception 'Sign in required'; end if;
  select * into b from accommodation.bookings where id = p_booking_id and customer_id = v_uid for update;
  if not found then raise exception 'Booking not found'; end if;

  if b.status = 'checkout_pending' then          -- abandoning an unpaid hold just releases it
    update accommodation.bookings set status = 'cancelled', checkout_expires_at = null where id = b.id;
    update accommodation.payments set status = 'failed' where booking_id = b.id and status = 'checkout_pending';
    perform accommodation.log_event(b.id, 'hold_cancelled');
    return;
  end if;
  if b.status not in ('pending','confirmed') then
    raise exception 'This booking can no longer be cancelled online';
  end if;

  v_cutoff := coalesce((accommodation.setting_json('cancel_cutoff_hours') #>> '{}')::numeric, 0);
  -- check-in time is fixed at 14:00 property time
  v_free := now() <= ((b.check_in + time '14:00') at time zone 'Asia/Ho_Chi_Minh') - make_interval(hours => v_cutoff::int);
  select coalesce(sum(amount), 0) into v_paid from accommodation.payments where booking_id = b.id and status = 'paid';

  if v_free then
    update accommodation.bookings set status = 'cancelled' where id = b.id;
    update accommodation.payments set status = 'refunded' where booking_id = b.id and status = 'paid';
    insert into accommodation.cancellations
      (booking_id, requested_by, reason, status, is_eligible_for_refund, processed_at, refund_amount)
    values (b.id, v_uid, p_reason, 'approved', true, now(), v_paid)
    on conflict (booking_id) do update
      set requested_by = excluded.requested_by, reason = excluded.reason, status = 'approved',
          is_eligible_for_refund = true, processed_at = now(), refund_amount = excluded.refund_amount;
    perform accommodation.log_event(b.id, 'cancelled_free', jsonb_build_object('refund', v_paid));
    perform accommodation.notify_admins('booking_cancelled', 'Booking cancelled',
      b.reference || ' · ' || b.guest_name, b.id);
  else
    update accommodation.bookings set status = 'cancellation_requested' where id = b.id;
    insert into accommodation.cancellations (booking_id, requested_by, reason, status, is_eligible_for_refund)
    values (b.id, v_uid, p_reason, 'requested', false)
    on conflict (booking_id) do update
      set requested_by = excluded.requested_by, reason = excluded.reason, status = 'requested',
          is_eligible_for_refund = false, processed_by = null, processed_at = null, refund_amount = 0;
    perform accommodation.log_event(b.id, 'cancellation_requested');
    perform accommodation.notify_admins('cancellation_requested', 'Cancellation requested',
      b.reference || ' · ' || b.guest_name, b.id);
  end if;
end $$;


--
-- Name: require_admin(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.require_admin() RETURNS void
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if not accommodation.page_access('bookings') then raise exception 'Not authorized'; end if;
end $$;


--
-- Name: require_member(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.require_member() RETURNS void
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if not accommodation.is_member() then raise exception 'Not authorized'; end if;
end $$;


--
-- Name: room_occupancy(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.room_occupancy() RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_today date := accommodation.local_today();
begin
  if not accommodation.is_member() then raise exception 'Not authorized'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('room_id', b.room_id, 'state',
             case when b.status = 'checked_in' then 'in_house' else 'arrives_today' end,
             'until', b.check_out))
      from accommodation.bookings b
     where b.room_id is not null
       and ((b.status = 'checked_in')
         or (b.status = 'confirmed' and b.check_in = v_today))), '[]'::jsonb);
end $$;


--
-- Name: rooms_protect_identity(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.rooms_protect_identity() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  -- auth.uid() is null for a direct SQL-editor/service-role session: allowed, as in 0004.
  if (new.floor is distinct from old.floor
      or new.number is distinct from old.number
      or new.room_type_id is distinct from old.room_type_id)
     and auth.uid() is not null and not accommodation.is_admin() then
    raise exception 'only an admin may change a room''s floor, number or type' using errcode = '42501';
  end if;
  return new;
end $$;


--
-- Name: search_availability(date, date, integer); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.search_availability(p_check_in date, p_check_out date, p_guests integer DEFAULT 1) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_nights int;
begin
  if p_check_in is null or p_check_out is null or p_check_out <= p_check_in then
    raise exception 'Check-out must be after check-in';
  end if;
  v_nights := p_check_out - p_check_in;
  if v_nights > 60 then raise exception 'Stays are limited to 60 nights'; end if;
  if p_check_in < accommodation.local_today() then raise exception 'Check-in cannot be in the past'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', t.id, 'name', t.name, 'description', t.description, 'capacity', t.capacity,
             'amenities', t.amenities, 'photo_url', t.photo_url, 'currency', t.currency,
             'nightly_price', t.base_price, 'nights', v_nights, 'total', t.base_price * v_nights,
             'rooms_left', greatest(accommodation.type_rooms_left(t.id, p_check_in, p_check_out), 0))
           order by t.sort_order, t.id)
      from accommodation.room_types t
     where t.is_active and t.capacity >= greatest(coalesce(p_guests, 1), 1)), '[]'::jsonb);
end $$;


--
-- Name: set_member(text, boolean); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.set_member(p_login text, p_admin boolean DEFAULT false) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_id uuid; v_req_username text;
begin
  if auth.uid() is not null and not accommodation.is_admin() then raise exception 'admin only'; end if;
  select id into v_id from auth.users where lower(email) = lower(trim(p_login)) limit 1;
  if v_id is null then
    select user_id into v_id from accommodation.member_usernames where lower(username) = lower(trim(p_login));
  end if;
  if v_id is null then
    select user_id into v_id from accommodation.access_requests
     where status = 'pending' and lower(username) = lower(trim(p_login)) order by requested_at desc limit 1;
  end if;
  if v_id is null then raise exception 'no account %', p_login; end if;

  select r.username into v_req_username from accommodation.access_requests r
   where r.user_id = v_id and r.username is not null;
  if v_req_username is not null
     and not exists (select 1 from accommodation.member_usernames where user_id = v_id) then
    begin
      insert into accommodation.member_usernames (user_id, username) values (v_id, v_req_username);
    exception when unique_violation then
      raise exception 'username % is already used by another account', v_req_username;
    end;
  end if;

  insert into accommodation.members (user_id, is_admin) values (v_id, p_admin)
  on conflict (user_id) do update set is_admin = excluded.is_admin;
  update accommodation.access_requests
     set status = 'approved', reviewed_by = auth.uid(), reviewed_at = now()
   where user_id = v_id and status = 'pending';
end $$;


--
-- Name: setting_json(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.setting_json(p_key text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select value from accommodation.app_settings where key = p_key
$$;


--
-- Name: signup_attempt(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.signup_attempt(p_ip_hash text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_mine int; v_all int;
begin
  delete from accommodation.signup_throttle where created_at < now() - interval '1 day';
  select count(*) into v_mine from accommodation.signup_throttle
   where ip_hash = p_ip_hash and created_at >= now() - interval '1 hour';
  select count(*) into v_all from accommodation.signup_throttle where created_at >= now() - interval '1 hour';
  insert into accommodation.signup_throttle (ip_hash) values (p_ip_hash);   -- every attempt counts
  return v_mine < 5 and v_all < 100;
end $$;


--
-- Name: staff_find_bookings(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.staff_find_bookings(p_query text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare q text := nullif(trim(p_query), '');
begin
  perform accommodation.require_member();
  return coalesce((
    select jsonb_agg(x.j order by x.check_in, x.id) from (
      select b.id, b.check_in, jsonb_build_object(
          'id', b.id, 'reference', b.reference, 'status', b.status, 'guest_name', b.guest_name,
          'check_in', b.check_in, 'check_out', b.check_out, 'nights', b.nights, 'guests', b.guests,
          'room_type_id', b.room_type_id, 'room_type', t.name,
          'room_id', b.room_id, 'room_number', r.number) as j
        from accommodation.bookings b
        join accommodation.room_types t on t.id = b.room_type_id
        left join accommodation.rooms r on r.id = b.room_id
       where b.status in ('confirmed','checked_in')
         and (q is null or b.guest_name ilike '%' || q || '%' or b.reference ilike '%' || upper(q) || '%')
       order by b.check_in, b.id
       limit 40) x), '[]'::jsonb);
end $$;


--
-- Name: start_gateway_checkout(bigint, text, text, timestamp with time zone); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.start_gateway_checkout(p_booking_id bigint, p_gateway text, p_ref text, p_expires_at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  b accommodation.bookings%rowtype;
  p accommodation.payments%rowtype;
begin
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'checkout_pending' or b.checkout_expires_at <= now() then
    raise exception 'Booking is not awaiting payment (it may have expired)';
  end if;
  select * into p from accommodation.payments where booking_id = b.id for update;
  if p.gateway is not null and p.gateway <> p_gateway and p.transaction_id is not null and p.status = 'checkout_pending' then
    raise exception 'Another payment (%) is already in progress for this booking; wait for it to expire or finish it', p.gateway;
  end if;
  update accommodation.payments
     set gateway = p_gateway, transaction_id = p_ref
   where id = p.id and status = 'checkout_pending';
  update accommodation.bookings set checkout_expires_at = greatest(checkout_expires_at, p_expires_at) where id = b.id;
  perform accommodation.log_event(b.id, p_gateway || '_checkout_started', jsonb_build_object('order', p_ref));
end $$;


--
-- Name: start_stripe_checkout(bigint, text, timestamp with time zone); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.start_stripe_checkout(p_booking_id bigint, p_session_id text, p_expires_at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare b accommodation.bookings%rowtype;
begin
  select * into b from accommodation.bookings where id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'checkout_pending' or b.checkout_expires_at <= now() then
    raise exception 'Booking is not awaiting payment (it may have expired)';
  end if;
  update accommodation.payments
     set gateway = 'stripe', transaction_id = p_session_id
   where booking_id = b.id and status = 'checkout_pending';
  update accommodation.bookings set checkout_expires_at = greatest(checkout_expires_at, p_expires_at) where id = b.id;
  perform accommodation.log_event(b.id, 'stripe_checkout_started', jsonb_build_object('session', p_session_id));
end $$;


--
-- Name: stripe_config_clear(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.stripe_config_clear() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare c accommodation.stripe_config%rowtype;
begin
  select * into c from accommodation.stripe_config where id = 1;
  if found then
    delete from vault.secrets where id in (c.secret_key_id, c.webhook_secret_id);
    delete from accommodation.stripe_config where id = 1;
  end if;
end $$;


--
-- Name: stripe_config_get(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.stripe_config_get() RETURNS TABLE(secret_key text, webhook_secret text, updated_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select (select s.decrypted_secret from vault.decrypted_secrets s where s.id = c.secret_key_id),
         (select s.decrypted_secret from vault.decrypted_secrets s where s.id = c.webhook_secret_id),
         c.updated_at
    from accommodation.stripe_config c
   where c.id = 1
$$;


--
-- Name: stripe_config_set(text, text, uuid); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.stripe_config_set(p_secret_key text, p_webhook_secret text, p_user uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare c accommodation.stripe_config%rowtype;
begin
  insert into accommodation.stripe_config (id) values (1) on conflict (id) do nothing;
  select * into c from accommodation.stripe_config where id = 1 for update;

  if nullif(p_secret_key, '') is not null then
    if c.secret_key_id is null then
      c.secret_key_id := vault.create_secret(p_secret_key, 'accommodation_stripe_secret_key', 'Stripe secret key (Settings > Payments)');
    else
      perform vault.update_secret(c.secret_key_id, p_secret_key);
    end if;
  end if;
  if nullif(p_webhook_secret, '') is not null then
    if c.webhook_secret_id is null then
      c.webhook_secret_id := vault.create_secret(p_webhook_secret, 'accommodation_stripe_webhook_secret', 'Stripe webhook signing secret (Settings > Payments)');
    else
      perform vault.update_secret(c.webhook_secret_id, p_webhook_secret);
    end if;
  end if;

  update accommodation.stripe_config
     set secret_key_id = c.secret_key_id, webhook_secret_id = c.webhook_secret_id,
         updated_at = now(), updated_by = p_user
   where id = 1;
end $$;


--
-- Name: todays_movements(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.todays_movements() RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_today date := accommodation.local_today();
begin
  if not accommodation.is_member() then raise exception 'Not authorized'; end if;
  return jsonb_build_object(
    'arrivals', coalesce((
      select jsonb_agg(jsonb_build_object('id', b.id, 'room_type_id', b.room_type_id, 'room_id', b.room_id, 'reference', b.reference, 'guest_name', b.guest_name,
               'guests', b.guests, 'room_type', t.name, 'room_number', r.number, 'status', b.status)
             order by b.guest_name)
        from accommodation.bookings b
        join accommodation.room_types t on t.id = b.room_type_id
        left join accommodation.rooms r on r.id = b.room_id
       where b.check_in = v_today and b.status in ('confirmed','checked_in')), '[]'::jsonb),
    'departures', coalesce((
      select jsonb_agg(jsonb_build_object('id', b.id, 'room_type_id', b.room_type_id, 'room_id', b.room_id, 'reference', b.reference, 'guest_name', b.guest_name,
               'guests', b.guests, 'room_type', t.name, 'room_number', r.number, 'status', b.status)
             order by r.number)
        from accommodation.bookings b
        join accommodation.room_types t on t.id = b.room_type_id
        left join accommodation.rooms r on r.id = b.room_id
       where b.check_out = v_today and b.status = 'checked_in'), '[]'::jsonb));
end $$;


--
-- Name: touch(); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.touch() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  new.updated_at := clock_timestamp();
  new.updated_by := auth.uid();
  return new;
end $$;


--
-- Name: type_rooms_left(bigint, date, date); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.type_rooms_left(p_type bigint, p_in date, p_out date) RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select (select count(*) from accommodation.rooms r
           where r.room_type_id = p_type and not r.demo)::int
       - (select count(*) from accommodation.bookings b
           where b.room_type_id = p_type
             and b.check_in < p_out and b.check_out > p_in
             and (b.status in ('pending','confirmed','cancellation_requested','checked_in')
                  or (b.status = 'checkout_pending' and b.checkout_expires_at > now())))::int
$$;


--
-- Name: username_available(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.username_available(p_username text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select not accommodation.username_taken(p_username);
$$;


--
-- Name: username_taken(text); Type: FUNCTION; Schema: accommodation; Owner: -
--

CREATE FUNCTION accommodation.username_taken(p_username text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select exists (select 1 from accommodation.member_usernames where lower(username) = lower(trim(p_username)))
      or exists (select 1 from accommodation.access_requests
                  where status = 'pending' and lower(username) = lower(trim(p_username)));
$$;


--
-- Name: access_invites; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.access_invites (
    email text NOT NULL,
    is_admin boolean DEFAULT false NOT NULL,
    invited_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT access_invites_email_check CHECK (((email = lower(email)) AND (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'::text)))
);


--
-- Name: access_requests; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.access_requests (
    user_id uuid NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    reviewed_by uuid,
    reviewed_at timestamp with time zone,
    username text,
    CONSTRAINT access_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: app_settings; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.app_settings (
    key text CONSTRAINT app_settings_key_not_null NOT NULL,
    value jsonb CONSTRAINT app_settings_value_not_null NOT NULL,
    admin_only boolean DEFAULT true CONSTRAINT app_settings_admin_only_not_null NOT NULL,
    updated_at timestamp with time zone DEFAULT now() CONSTRAINT app_settings_updated_at_not_null NOT NULL,
    updated_by uuid DEFAULT auth.uid()
);


--
-- Name: booking_events; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.booking_events (
    id bigint NOT NULL,
    booking_id bigint NOT NULL,
    event_type text NOT NULL,
    actor_id uuid,
    actor_role text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: booking_events_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.booking_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.booking_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: bookings; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.bookings (
    id bigint NOT NULL,
    reference text DEFAULT upper(substr(replace((gen_random_uuid())::text, '-'::text, ''::text), 1, 8)) NOT NULL,
    customer_id uuid NOT NULL,
    room_type_id bigint NOT NULL,
    room_id bigint,
    check_in date NOT NULL,
    check_out date NOT NULL,
    nights integer GENERATED ALWAYS AS ((check_out - check_in)) STORED,
    guests integer NOT NULL,
    guest_name text NOT NULL,
    guest_phone text,
    note text,
    total_amount numeric(12,2) NOT NULL,
    currency text NOT NULL,
    status text DEFAULT 'checkout_pending'::text NOT NULL,
    checkout_expires_at timestamp with time zone,
    confirmed_at timestamp with time zone,
    checked_in_at timestamp with time zone,
    checked_out_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by uuid,
    CONSTRAINT bookings_check CHECK ((check_out > check_in)),
    CONSTRAINT bookings_guests_check CHECK ((guests >= 1)),
    CONSTRAINT bookings_status_check CHECK ((status = ANY (ARRAY['checkout_pending'::text, 'pending'::text, 'confirmed'::text, 'cancellation_requested'::text, 'cancelled'::text, 'rejected'::text, 'expired'::text, 'checked_in'::text, 'checked_out'::text]))),
    CONSTRAINT bookings_total_amount_check CHECK ((total_amount >= (0)::numeric))
);


--
-- Name: bookings_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.bookings ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.bookings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: cancellations; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.cancellations (
    id bigint NOT NULL,
    booking_id bigint NOT NULL,
    requested_by uuid,
    reason text,
    status text DEFAULT 'requested'::text NOT NULL,
    is_eligible_for_refund boolean DEFAULT false NOT NULL,
    processed_by uuid,
    processed_at timestamp with time zone,
    refund_amount numeric(12,2) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cancellations_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: cancellations_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.cancellations ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.cancellations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: customers; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.customers (
    user_id uuid NOT NULL,
    name text NOT NULL,
    phone text,
    locale text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: kpi_snapshots_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.kpi_snapshots ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.kpi_snapshots_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: member_usernames; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.member_usernames (
    user_id uuid NOT NULL,
    username text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT member_usernames_username_check CHECK ((((char_length(username) >= 2) AND (char_length(username) <= 32)) AND (username !~ '[@[:cntrl:]]'::text)))
);


--
-- Name: members; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.members (
    user_id uuid CONSTRAINT members_user_id_not_null NOT NULL,
    is_admin boolean DEFAULT false CONSTRAINT members_is_admin_not_null NOT NULL,
    created_at timestamp with time zone DEFAULT now() CONSTRAINT members_created_at_not_null NOT NULL
);


--
-- Name: notifications; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.notifications (
    id bigint NOT NULL,
    recipient_id uuid NOT NULL,
    type text NOT NULL,
    title text NOT NULL,
    body text,
    booking_id bigint,
    is_read boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: notifications_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.notifications ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.notifications_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: payment_events; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.payment_events (
    gateway text NOT NULL,
    event_id text NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: payment_gateways; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.payment_gateways (
    gateway text NOT NULL,
    secret_id uuid,
    mode text DEFAULT 'sandbox'::text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by uuid,
    CONSTRAINT payment_gateways_gateway_check CHECK ((gateway ~ '^[a-z0-9_]+$'::text)),
    CONSTRAINT payment_gateways_mode_check CHECK ((mode = ANY (ARRAY['sandbox'::text, 'live'::text])))
);


--
-- Name: payments; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.payments (
    id bigint NOT NULL,
    booking_id bigint NOT NULL,
    amount numeric(12,2) NOT NULL,
    currency text NOT NULL,
    status text DEFAULT 'checkout_pending'::text NOT NULL,
    gateway text,
    transaction_id text,
    paid_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    gateway_ref text,
    CONSTRAINT payments_status_check CHECK ((status = ANY (ARRAY['checkout_pending'::text, 'paid'::text, 'failed'::text, 'refunded'::text, 'refund_pending'::text])))
);


--
-- Name: payments_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.payments ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.payments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: reassign_logs; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.reassign_logs (
    id bigint CONSTRAINT reassign_logs_id_not_null NOT NULL,
    room_id bigint CONSTRAINT reassign_logs_room_id_not_null NOT NULL,
    from_user_id uuid,
    to_user_id uuid CONSTRAINT reassign_logs_to_user_id_not_null NOT NULL,
    task_ids bigint[] DEFAULT '{}'::bigint[] CONSTRAINT reassign_logs_task_ids_not_null NOT NULL,
    reason text,
    created_at timestamp with time zone DEFAULT now() CONSTRAINT reassign_logs_created_at_not_null NOT NULL,
    created_by uuid DEFAULT auth.uid()
);


--
-- Name: reassign_logs_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.reassign_logs ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.reassign_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: room_status_log; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.room_status_log (
    id bigint CONSTRAINT room_status_log_id_not_null NOT NULL,
    room_id bigint CONSTRAINT room_status_log_room_id_not_null NOT NULL,
    from_status text,
    to_status text CONSTRAINT room_status_log_to_status_not_null NOT NULL,
    changed_at timestamp with time zone DEFAULT now() CONSTRAINT room_status_log_changed_at_not_null NOT NULL,
    changed_by uuid DEFAULT auth.uid()
);


--
-- Name: room_status_log_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.room_status_log ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.room_status_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: room_types; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.room_types (
    id bigint NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    capacity integer NOT NULL,
    base_price numeric(12,2) NOT NULL,
    currency text DEFAULT 'USD'::text NOT NULL,
    amenities jsonb DEFAULT '[]'::jsonb NOT NULL,
    photo_url text,
    is_active boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by uuid,
    CONSTRAINT room_types_capacity_check CHECK (((capacity >= 1) AND (capacity <= 20)))
);


--
-- Name: room_types_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.room_types ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.room_types_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: rooms; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.rooms (
    id bigint CONSTRAINT rooms_id_not_null NOT NULL,
    floor integer CONSTRAINT rooms_floor_not_null NOT NULL,
    number text CONSTRAINT rooms_number_not_null NOT NULL,
    status text DEFAULT 'dirty'::text CONSTRAINT rooms_status_not_null NOT NULL,
    updated_at timestamp with time zone DEFAULT now() CONSTRAINT rooms_updated_at_not_null NOT NULL,
    updated_by uuid DEFAULT auth.uid(),
    created_at timestamp with time zone DEFAULT now() CONSTRAINT rooms_created_at_not_null NOT NULL,
    demo boolean DEFAULT false CONSTRAINT rooms_demo_not_null NOT NULL,
    room_type_id bigint,
    CONSTRAINT rooms_status_check CHECK ((status = ANY (ARRAY['dirty'::text, 'cleaning'::text, 'inspect'::text, 'ready'::text])))
);


--
-- Name: rooms_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.rooms ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.rooms_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: signup_throttle; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.signup_throttle (
    id bigint NOT NULL,
    ip_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: signup_throttle_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.signup_throttle ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.signup_throttle_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: stripe_config; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.stripe_config (
    id smallint DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by uuid,
    secret_key_id uuid,
    webhook_secret_id uuid,
    CONSTRAINT stripe_config_id_check CHECK ((id = 1))
);


--
-- Name: stripe_events; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.stripe_events (
    event_id text NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: tasks; Type: TABLE; Schema: accommodation; Owner: -
--

CREATE TABLE accommodation.tasks (
    id bigint CONSTRAINT tasks_id_not_null NOT NULL,
    room_id bigint CONSTRAINT tasks_room_id_not_null NOT NULL,
    type text CONSTRAINT tasks_type_not_null NOT NULL,
    status text DEFAULT 'pending'::text CONSTRAINT tasks_status_not_null NOT NULL,
    assignee_id uuid,
    blocked_reason text,
    sequence integer DEFAULT 0 CONSTRAINT tasks_sequence_not_null NOT NULL,
    updated_at timestamp with time zone DEFAULT now() CONSTRAINT tasks_updated_at_not_null NOT NULL,
    updated_by uuid DEFAULT auth.uid(),
    created_at timestamp with time zone DEFAULT now() CONSTRAINT tasks_created_at_not_null NOT NULL,
    demo boolean DEFAULT false CONSTRAINT tasks_demo_not_null NOT NULL,
    CONSTRAINT tasks_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'in_progress'::text, 'blocked'::text, 'done'::text]))),
    CONSTRAINT tasks_type_check CHECK ((type = ANY (ARRAY['cleaning'::text, 'linen'::text, 'minibar'::text, 'facility_check'::text])))
);


--
-- Name: tasks_id_seq; Type: SEQUENCE; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.tasks ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accommodation.tasks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: access_invites access_invites_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.access_invites
    ADD CONSTRAINT access_invites_pkey PRIMARY KEY (email);


--
-- Name: access_requests access_requests_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.access_requests
    ADD CONSTRAINT access_requests_pkey PRIMARY KEY (user_id);


--
-- Name: app_settings app_settings_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.app_settings
    ADD CONSTRAINT app_settings_pkey PRIMARY KEY (key);


--
-- Name: booking_events booking_events_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.booking_events
    ADD CONSTRAINT booking_events_pkey PRIMARY KEY (id);


--
-- Name: bookings bookings_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.bookings
    ADD CONSTRAINT bookings_pkey PRIMARY KEY (id);


--
-- Name: bookings bookings_reference_key; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.bookings
    ADD CONSTRAINT bookings_reference_key UNIQUE (reference);


--
-- Name: bookings bookings_room_no_overlap; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.bookings
    ADD CONSTRAINT bookings_room_no_overlap EXCLUDE USING gist (room_id WITH =, daterange(check_in, check_out) WITH &&) WHERE (((room_id IS NOT NULL) AND (status = ANY (ARRAY['checkout_pending'::text, 'pending'::text, 'confirmed'::text, 'cancellation_requested'::text, 'checked_in'::text]))));


--
-- Name: cancellations cancellations_booking_id_key; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.cancellations
    ADD CONSTRAINT cancellations_booking_id_key UNIQUE (booking_id);


--
-- Name: cancellations cancellations_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.cancellations
    ADD CONSTRAINT cancellations_pkey PRIMARY KEY (id);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (user_id);


--
-- Name: kpi_snapshots kpi_snapshots_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.kpi_snapshots
    ADD CONSTRAINT kpi_snapshots_pkey PRIMARY KEY (id);


--
-- Name: member_usernames member_usernames_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.member_usernames
    ADD CONSTRAINT member_usernames_pkey PRIMARY KEY (user_id);


--
-- Name: members members_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.members
    ADD CONSTRAINT members_pkey PRIMARY KEY (user_id);


--
-- Name: notifications notifications_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);


--
-- Name: payment_events payment_events_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.payment_events
    ADD CONSTRAINT payment_events_pkey PRIMARY KEY (gateway, event_id);


--
-- Name: payment_gateways payment_gateways_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.payment_gateways
    ADD CONSTRAINT payment_gateways_pkey PRIMARY KEY (gateway);


--
-- Name: payments payments_booking_id_key; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.payments
    ADD CONSTRAINT payments_booking_id_key UNIQUE (booking_id);


--
-- Name: payments payments_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.payments
    ADD CONSTRAINT payments_pkey PRIMARY KEY (id);


--
-- Name: payments payments_transaction_id_key; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.payments
    ADD CONSTRAINT payments_transaction_id_key UNIQUE (transaction_id);


--
-- Name: reassign_logs reassign_logs_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.reassign_logs
    ADD CONSTRAINT reassign_logs_pkey PRIMARY KEY (id);


--
-- Name: room_status_log room_status_log_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.room_status_log
    ADD CONSTRAINT room_status_log_pkey PRIMARY KEY (id);


--
-- Name: room_types room_types_base_price_positive; Type: CHECK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.room_types
    ADD CONSTRAINT room_types_base_price_positive CHECK ((base_price > (0)::numeric)) NOT VALID;


--
-- Name: room_types room_types_name_key; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.room_types
    ADD CONSTRAINT room_types_name_key UNIQUE (name);


--
-- Name: room_types room_types_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.room_types
    ADD CONSTRAINT room_types_pkey PRIMARY KEY (id);


--
-- Name: rooms rooms_number_key; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.rooms
    ADD CONSTRAINT rooms_number_key UNIQUE (number);


--
-- Name: rooms rooms_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.rooms
    ADD CONSTRAINT rooms_pkey PRIMARY KEY (id);


--
-- Name: signup_throttle signup_throttle_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.signup_throttle
    ADD CONSTRAINT signup_throttle_pkey PRIMARY KEY (id);


--
-- Name: stripe_config stripe_config_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.stripe_config
    ADD CONSTRAINT stripe_config_pkey PRIMARY KEY (id);


--
-- Name: stripe_events stripe_events_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.stripe_events
    ADD CONSTRAINT stripe_events_pkey PRIMARY KEY (event_id);


--
-- Name: tasks tasks_pkey; Type: CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);


--
-- Name: ix_accommodation_bookings_customer; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_bookings_customer ON accommodation.bookings USING btree (customer_id, check_in DESC);


--
-- Name: ix_accommodation_bookings_status; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_bookings_status ON accommodation.bookings USING btree (status);


--
-- Name: ix_accommodation_bookings_type_dates; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_bookings_type_dates ON accommodation.bookings USING btree (room_type_id, check_in, check_out);


--
-- Name: ix_accommodation_events_booking; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_events_booking ON accommodation.booking_events USING btree (booking_id);


--
-- Name: ix_accommodation_kpi_taken_at; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_kpi_taken_at ON accommodation.kpi_snapshots USING btree (taken_at);


--
-- Name: ix_accommodation_notifications_recipient; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_notifications_recipient ON accommodation.notifications USING btree (recipient_id, is_read);


--
-- Name: ix_accommodation_reassign_room; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_reassign_room ON accommodation.reassign_logs USING btree (room_id);


--
-- Name: ix_accommodation_rooms_demo; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_rooms_demo ON accommodation.rooms USING btree (demo);


--
-- Name: ix_accommodation_rooms_floor; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_rooms_floor ON accommodation.rooms USING btree (floor);


--
-- Name: ix_accommodation_rooms_status; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_rooms_status ON accommodation.rooms USING btree (status);


--
-- Name: ix_accommodation_rooms_type; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_rooms_type ON accommodation.rooms USING btree (room_type_id);


--
-- Name: ix_accommodation_status_log_room; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_status_log_room ON accommodation.room_status_log USING btree (room_id, changed_at);


--
-- Name: ix_accommodation_status_log_to; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_status_log_to ON accommodation.room_status_log USING btree (to_status, changed_at);


--
-- Name: ix_accommodation_tasks_assignee; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_tasks_assignee ON accommodation.tasks USING btree (assignee_id);


--
-- Name: ix_accommodation_tasks_demo; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_tasks_demo ON accommodation.tasks USING btree (demo);


--
-- Name: ix_accommodation_tasks_room; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_tasks_room ON accommodation.tasks USING btree (room_id);


--
-- Name: ix_accommodation_tasks_status; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX ix_accommodation_tasks_status ON accommodation.tasks USING btree (status);


--
-- Name: member_usernames_username_uq; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE UNIQUE INDEX member_usernames_username_uq ON accommodation.member_usernames USING btree (lower(username));


--
-- Name: signup_throttle_ip; Type: INDEX; Schema: accommodation; Owner: -
--

CREATE INDEX signup_throttle_ip ON accommodation.signup_throttle USING btree (ip_hash, created_at);


--
-- Name: app_settings app_settings_touch; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER app_settings_touch BEFORE UPDATE ON accommodation.app_settings FOR EACH ROW EXECUTE FUNCTION accommodation.touch();


--
-- Name: bookings bookings_touch; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER bookings_touch BEFORE UPDATE ON accommodation.bookings FOR EACH ROW EXECUTE FUNCTION accommodation.touch();


--
-- Name: payments payments_hold_stripe_refund; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER payments_hold_stripe_refund BEFORE UPDATE OF status ON accommodation.payments FOR EACH ROW EXECUTE FUNCTION accommodation.payments_hold_stripe_refund();


--
-- Name: room_types room_types_touch; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER room_types_touch BEFORE UPDATE ON accommodation.room_types FOR EACH ROW EXECUTE FUNCTION accommodation.touch();


--
-- Name: rooms rooms_protect_demo_tag; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER rooms_protect_demo_tag BEFORE INSERT OR UPDATE ON accommodation.rooms FOR EACH ROW EXECUTE FUNCTION accommodation.protect_demo_tag();


--
-- Name: rooms rooms_protect_identity; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER rooms_protect_identity BEFORE UPDATE ON accommodation.rooms FOR EACH ROW EXECUTE FUNCTION accommodation.rooms_protect_identity();


--
-- Name: rooms rooms_status_log; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER rooms_status_log AFTER INSERT OR UPDATE ON accommodation.rooms FOR EACH ROW EXECUTE FUNCTION accommodation.log_room_status();


--
-- Name: rooms rooms_touch; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER rooms_touch BEFORE UPDATE ON accommodation.rooms FOR EACH ROW EXECUTE FUNCTION accommodation.touch();


--
-- Name: tasks tasks_protect_demo_tag; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER tasks_protect_demo_tag BEFORE INSERT OR UPDATE ON accommodation.tasks FOR EACH ROW EXECUTE FUNCTION accommodation.protect_demo_tag();


--
-- Name: tasks tasks_touch; Type: TRIGGER; Schema: accommodation; Owner: -
--

CREATE TRIGGER tasks_touch BEFORE UPDATE ON accommodation.tasks FOR EACH ROW EXECUTE FUNCTION accommodation.touch();


--
-- Name: access_invites access_invites_invited_by_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.access_invites
    ADD CONSTRAINT access_invites_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: access_requests access_requests_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.access_requests
    ADD CONSTRAINT access_requests_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES auth.users(id);


--
-- Name: access_requests access_requests_user_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.access_requests
    ADD CONSTRAINT access_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: booking_events booking_events_booking_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.booking_events
    ADD CONSTRAINT booking_events_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES accommodation.bookings(id) ON DELETE CASCADE;


--
-- Name: bookings bookings_customer_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.bookings
    ADD CONSTRAINT bookings_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE RESTRICT;


--
-- Name: bookings bookings_room_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.bookings
    ADD CONSTRAINT bookings_room_id_fkey FOREIGN KEY (room_id) REFERENCES accommodation.rooms(id) ON DELETE SET NULL;


--
-- Name: bookings bookings_room_type_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.bookings
    ADD CONSTRAINT bookings_room_type_id_fkey FOREIGN KEY (room_type_id) REFERENCES accommodation.room_types(id);


--
-- Name: cancellations cancellations_booking_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.cancellations
    ADD CONSTRAINT cancellations_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES accommodation.bookings(id) ON DELETE CASCADE;


--
-- Name: cancellations cancellations_processed_by_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.cancellations
    ADD CONSTRAINT cancellations_processed_by_fkey FOREIGN KEY (processed_by) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: cancellations cancellations_requested_by_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.cancellations
    ADD CONSTRAINT cancellations_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: customers customers_user_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.customers
    ADD CONSTRAINT customers_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: member_usernames member_usernames_user_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.member_usernames
    ADD CONSTRAINT member_usernames_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: members members_user_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.members
    ADD CONSTRAINT members_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: notifications notifications_booking_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.notifications
    ADD CONSTRAINT notifications_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES accommodation.bookings(id) ON DELETE CASCADE;


--
-- Name: notifications notifications_recipient_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.notifications
    ADD CONSTRAINT notifications_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: payments payments_booking_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.payments
    ADD CONSTRAINT payments_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES accommodation.bookings(id) ON DELETE CASCADE;


--
-- Name: reassign_logs reassign_logs_from_user_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.reassign_logs
    ADD CONSTRAINT reassign_logs_from_user_id_fkey FOREIGN KEY (from_user_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: reassign_logs reassign_logs_room_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.reassign_logs
    ADD CONSTRAINT reassign_logs_room_id_fkey FOREIGN KEY (room_id) REFERENCES accommodation.rooms(id) ON DELETE CASCADE;


--
-- Name: reassign_logs reassign_logs_to_user_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.reassign_logs
    ADD CONSTRAINT reassign_logs_to_user_id_fkey FOREIGN KEY (to_user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: room_status_log room_status_log_room_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.room_status_log
    ADD CONSTRAINT room_status_log_room_id_fkey FOREIGN KEY (room_id) REFERENCES accommodation.rooms(id) ON DELETE CASCADE;


--
-- Name: rooms rooms_room_type_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.rooms
    ADD CONSTRAINT rooms_room_type_id_fkey FOREIGN KEY (room_type_id) REFERENCES accommodation.room_types(id) ON DELETE SET NULL;


--
-- Name: tasks tasks_assignee_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.tasks
    ADD CONSTRAINT tasks_assignee_id_fkey FOREIGN KEY (assignee_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: tasks tasks_room_id_fkey; Type: FK CONSTRAINT; Schema: accommodation; Owner: -
--

ALTER TABLE ONLY accommodation.tasks
    ADD CONSTRAINT tasks_room_id_fkey FOREIGN KEY (room_id) REFERENCES accommodation.rooms(id) ON DELETE CASCADE;


--
-- Name: access_invites; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.access_invites ENABLE ROW LEVEL SECURITY;

--
-- Name: access_requests; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.access_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: app_settings; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.app_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: app_settings app_settings_insert; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY app_settings_insert ON accommodation.app_settings FOR INSERT TO authenticated WITH CHECK (( SELECT accommodation.is_admin() AS is_admin));


--
-- Name: app_settings app_settings_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY app_settings_read ON accommodation.app_settings FOR SELECT TO authenticated USING ((( SELECT accommodation.is_admin() AS is_admin) OR ((NOT admin_only) AND ( SELECT accommodation.is_member() AS is_member))));


--
-- Name: app_settings app_settings_update; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY app_settings_update ON accommodation.app_settings FOR UPDATE TO authenticated USING (( SELECT accommodation.is_admin() AS is_admin)) WITH CHECK (( SELECT accommodation.is_admin() AS is_admin));


--
-- Name: booking_events; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.booking_events ENABLE ROW LEVEL SECURITY;

--
-- Name: booking_events booking_events_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY booking_events_read ON accommodation.booking_events FOR SELECT TO authenticated USING (( SELECT accommodation.page_access('bookings'::text) AS page_access));


--
-- Name: bookings; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.bookings ENABLE ROW LEVEL SECURITY;

--
-- Name: bookings bookings_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY bookings_read ON accommodation.bookings FOR SELECT TO authenticated USING (((customer_id = ( SELECT auth.uid() AS uid)) OR ( SELECT accommodation.page_access('bookings'::text) AS page_access)));


--
-- Name: cancellations; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.cancellations ENABLE ROW LEVEL SECURITY;

--
-- Name: cancellations cancellations_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY cancellations_read ON accommodation.cancellations FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM accommodation.bookings b
  WHERE ((b.id = cancellations.booking_id) AND ((b.customer_id = ( SELECT auth.uid() AS uid)) OR ( SELECT accommodation.page_access('bookings'::text) AS page_access))))));


--
-- Name: customers; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.customers ENABLE ROW LEVEL SECURITY;

--
-- Name: customers customers_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY customers_read ON accommodation.customers FOR SELECT TO authenticated USING (((user_id = ( SELECT auth.uid() AS uid)) OR ( SELECT accommodation.page_access('bookings'::text) AS page_access)));


--
-- Name: customers customers_update; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY customers_update ON accommodation.customers FOR UPDATE TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: kpi_snapshots; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.kpi_snapshots ENABLE ROW LEVEL SECURITY;

--
-- Name: kpi_snapshots kpi_snapshots_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY kpi_snapshots_read ON accommodation.kpi_snapshots FOR SELECT TO authenticated USING (( SELECT accommodation.is_member() AS is_member));


--
-- Name: member_usernames; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.member_usernames ENABLE ROW LEVEL SECURITY;

--
-- Name: members; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.members ENABLE ROW LEVEL SECURITY;

--
-- Name: members members_self_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY members_self_read ON accommodation.members FOR SELECT TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: notifications; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.notifications ENABLE ROW LEVEL SECURITY;

--
-- Name: notifications notifications_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY notifications_read ON accommodation.notifications FOR SELECT TO authenticated USING ((recipient_id = ( SELECT auth.uid() AS uid)));


--
-- Name: notifications notifications_update; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY notifications_update ON accommodation.notifications FOR UPDATE TO authenticated USING ((recipient_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((recipient_id = ( SELECT auth.uid() AS uid)));


--
-- Name: payment_events; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.payment_events ENABLE ROW LEVEL SECURITY;

--
-- Name: payment_gateways; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.payment_gateways ENABLE ROW LEVEL SECURITY;

--
-- Name: payments; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.payments ENABLE ROW LEVEL SECURITY;

--
-- Name: payments payments_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY payments_read ON accommodation.payments FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM accommodation.bookings b
  WHERE ((b.id = payments.booking_id) AND ((b.customer_id = ( SELECT auth.uid() AS uid)) OR ( SELECT accommodation.page_access('bookings'::text) AS page_access))))));


--
-- Name: reassign_logs; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.reassign_logs ENABLE ROW LEVEL SECURITY;

--
-- Name: reassign_logs reassign_logs_insert; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY reassign_logs_insert ON accommodation.reassign_logs FOR INSERT TO authenticated WITH CHECK (( SELECT accommodation.page_access('task-board'::text) AS page_access));


--
-- Name: reassign_logs reassign_logs_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY reassign_logs_read ON accommodation.reassign_logs FOR SELECT TO authenticated USING (( SELECT accommodation.is_member() AS is_member));


--
-- Name: room_status_log; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.room_status_log ENABLE ROW LEVEL SECURITY;

--
-- Name: room_status_log room_status_log_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY room_status_log_read ON accommodation.room_status_log FOR SELECT TO authenticated USING (( SELECT accommodation.is_member() AS is_member));


--
-- Name: room_types; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.room_types ENABLE ROW LEVEL SECURITY;

--
-- Name: room_types room_types_delete; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY room_types_delete ON accommodation.room_types FOR DELETE TO authenticated USING (( SELECT accommodation.page_access('room-types'::text) AS page_access));


--
-- Name: room_types room_types_insert; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY room_types_insert ON accommodation.room_types FOR INSERT TO authenticated WITH CHECK (( SELECT accommodation.page_access('room-types'::text) AS page_access));


--
-- Name: room_types room_types_read_anon; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY room_types_read_anon ON accommodation.room_types FOR SELECT TO anon USING (is_active);


--
-- Name: room_types room_types_read_auth; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY room_types_read_auth ON accommodation.room_types FOR SELECT TO authenticated USING ((is_active OR ( SELECT accommodation.page_access('room-types'::text) AS page_access)));


--
-- Name: room_types room_types_update; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY room_types_update ON accommodation.room_types FOR UPDATE TO authenticated USING (( SELECT accommodation.page_access('room-types'::text) AS page_access)) WITH CHECK (( SELECT accommodation.page_access('room-types'::text) AS page_access));


--
-- Name: rooms; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.rooms ENABLE ROW LEVEL SECURITY;

--
-- Name: rooms rooms_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY rooms_read ON accommodation.rooms FOR SELECT TO authenticated USING ((( SELECT accommodation.is_member() AS is_member) AND ((NOT demo) OR ( SELECT accommodation.is_admin() AS is_admin))));


--
-- Name: rooms rooms_update; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY rooms_update ON accommodation.rooms FOR UPDATE TO authenticated USING (( SELECT accommodation.is_member() AS is_member)) WITH CHECK (( SELECT accommodation.is_member() AS is_member));


--
-- Name: rooms rooms_write; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY rooms_write ON accommodation.rooms FOR INSERT TO authenticated WITH CHECK (( SELECT accommodation.is_admin() AS is_admin));


--
-- Name: signup_throttle; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.signup_throttle ENABLE ROW LEVEL SECURITY;

--
-- Name: stripe_config; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.stripe_config ENABLE ROW LEVEL SECURITY;

--
-- Name: stripe_events; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.stripe_events ENABLE ROW LEVEL SECURITY;

--
-- Name: tasks; Type: ROW SECURITY; Schema: accommodation; Owner: -
--

ALTER TABLE accommodation.tasks ENABLE ROW LEVEL SECURITY;

--
-- Name: tasks tasks_delete; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY tasks_delete ON accommodation.tasks FOR DELETE TO authenticated USING (( SELECT accommodation.page_access('task-board'::text) AS page_access));


--
-- Name: tasks tasks_insert; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY tasks_insert ON accommodation.tasks FOR INSERT TO authenticated WITH CHECK (( SELECT accommodation.page_access('task-board'::text) AS page_access));


--
-- Name: tasks tasks_read; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY tasks_read ON accommodation.tasks FOR SELECT TO authenticated USING ((( SELECT accommodation.is_member() AS is_member) AND ((NOT demo) OR ( SELECT accommodation.is_admin() AS is_admin))));


--
-- Name: tasks tasks_update; Type: POLICY; Schema: accommodation; Owner: -
--

CREATE POLICY tasks_update ON accommodation.tasks FOR UPDATE TO authenticated USING ((( SELECT accommodation.page_access('task-board'::text) AS page_access) OR (assignee_id = ( SELECT auth.uid() AS uid)))) WITH CHECK ((( SELECT accommodation.page_access('task-board'::text) AS page_access) OR (assignee_id = ( SELECT auth.uid() AS uid))));


--
-- Name: SCHEMA accommodation; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA accommodation TO anon;
GRANT USAGE ON SCHEMA accommodation TO authenticated;
GRANT USAGE ON SCHEMA accommodation TO service_role;


--
-- Name: FUNCTION _account(p_id uuid); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation._account(p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation._account(p_id uuid) TO service_role;


--
-- Name: FUNCTION add_member_or_invite(p_login text, p_admin boolean); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.add_member_or_invite(p_login text, p_admin boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.add_member_or_invite(p_login text, p_admin boolean) TO service_role;
GRANT ALL ON FUNCTION accommodation.add_member_or_invite(p_login text, p_admin boolean) TO authenticated;


--
-- Name: FUNCTION admin_assign_room(p_booking_id bigint, p_room_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_assign_room(p_booking_id bigint, p_room_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_assign_room(p_booking_id bigint, p_room_id bigint) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_assign_room(p_booking_id bigint, p_room_id bigint) TO authenticated;


--
-- Name: FUNCTION admin_check_in(p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_check_in(p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_check_in(p_booking_id bigint) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_check_in(p_booking_id bigint) TO authenticated;


--
-- Name: FUNCTION admin_check_out(p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_check_out(p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_check_out(p_booking_id bigint) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_check_out(p_booking_id bigint) TO authenticated;


--
-- Name: FUNCTION admin_confirm_booking(p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_confirm_booking(p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_confirm_booking(p_booking_id bigint) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_confirm_booking(p_booking_id bigint) TO authenticated;


--
-- Name: FUNCTION admin_delete_booking(p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_delete_booking(p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_delete_booking(p_booking_id bigint) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_delete_booking(p_booking_id bigint) TO authenticated;


--
-- Name: FUNCTION admin_ids(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_ids() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_ids() TO service_role;


--
-- Name: FUNCTION admin_list_bookings(p_status text, p_from date, p_to date); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_list_bookings(p_status text, p_from date, p_to date) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_list_bookings(p_status text, p_from date, p_to date) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_list_bookings(p_status text, p_from date, p_to date) TO authenticated;


--
-- Name: FUNCTION admin_mark_manual_paid(p_booking_id bigint, p_method text, p_note text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_mark_manual_paid(p_booking_id bigint, p_method text, p_note text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_mark_manual_paid(p_booking_id bigint, p_method text, p_note text) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_mark_manual_paid(p_booking_id bigint, p_method text, p_note text) TO authenticated;


--
-- Name: FUNCTION admin_process_cancellation(p_booking_id bigint, p_approve boolean, p_refund boolean); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_process_cancellation(p_booking_id bigint, p_approve boolean, p_refund boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_process_cancellation(p_booking_id bigint, p_approve boolean, p_refund boolean) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_process_cancellation(p_booking_id bigint, p_approve boolean, p_refund boolean) TO authenticated;


--
-- Name: FUNCTION admin_record_manual_refund(p_booking_id bigint, p_note text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_record_manual_refund(p_booking_id bigint, p_note text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_record_manual_refund(p_booking_id bigint, p_note text) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_record_manual_refund(p_booking_id bigint, p_note text) TO authenticated;


--
-- Name: FUNCTION admin_reject_booking(p_booking_id bigint, p_reason text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.admin_reject_booking(p_booking_id bigint, p_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.admin_reject_booking(p_booking_id bigint, p_reason text) TO service_role;
GRANT ALL ON FUNCTION accommodation.admin_reject_booking(p_booking_id bigint, p_reason text) TO authenticated;


--
-- Name: FUNCTION booking_policy(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.booking_policy() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.booking_policy() TO service_role;
GRANT ALL ON FUNCTION accommodation.booking_policy() TO anon;
GRANT ALL ON FUNCTION accommodation.booking_policy() TO authenticated;


--
-- Name: FUNCTION claim_invite(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.claim_invite() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.claim_invite() TO service_role;
GRANT ALL ON FUNCTION accommodation.claim_invite() TO authenticated;


--
-- Name: FUNCTION complete_mock_payment(p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.complete_mock_payment(p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.complete_mock_payment(p_booking_id bigint) TO service_role;
GRANT ALL ON FUNCTION accommodation.complete_mock_payment(p_booking_id bigint) TO authenticated;


--
-- Name: FUNCTION confirm_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text, p_payment_ref text, p_amount numeric, p_currency text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.confirm_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text, p_payment_ref text, p_amount numeric, p_currency text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.confirm_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text, p_payment_ref text, p_amount numeric, p_currency text) TO service_role;


--
-- Name: FUNCTION confirm_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text, p_payment_intent text, p_amount numeric, p_currency text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.confirm_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text, p_payment_intent text, p_amount numeric, p_currency text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.confirm_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text, p_payment_intent text, p_amount numeric, p_currency text) TO service_role;


--
-- Name: FUNCTION create_booking_hold(p_room_type_id bigint, p_check_in date, p_check_out date, p_guests integer, p_name text, p_phone text, p_note text, p_hold_minutes integer); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.create_booking_hold(p_room_type_id bigint, p_check_in date, p_check_out date, p_guests integer, p_name text, p_phone text, p_note text, p_hold_minutes integer) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.create_booking_hold(p_room_type_id bigint, p_check_in date, p_check_out date, p_guests integer, p_name text, p_phone text, p_note text, p_hold_minutes integer) TO service_role;
GRANT ALL ON FUNCTION accommodation.create_booking_hold(p_room_type_id bigint, p_check_in date, p_check_out date, p_guests integer, p_name text, p_phone text, p_note text, p_hold_minutes integer) TO authenticated;


--
-- Name: FUNCTION delete_account(p_user_id uuid); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.delete_account(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.delete_account(p_user_id uuid) TO service_role;
GRANT ALL ON FUNCTION accommodation.delete_account(p_user_id uuid) TO authenticated;


--
-- Name: FUNCTION deny_access_request(p_user_id uuid); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.deny_access_request(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.deny_access_request(p_user_id uuid) TO service_role;
GRANT ALL ON FUNCTION accommodation.deny_access_request(p_user_id uuid) TO authenticated;


--
-- Name: FUNCTION expire_stale_holds(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.expire_stale_holds() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.expire_stale_holds() TO service_role;


--
-- Name: FUNCTION fail_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.fail_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.fail_gateway_payment(p_gateway text, p_event_id text, p_booking_id bigint, p_order_ref text) TO service_role;


--
-- Name: FUNCTION fail_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.fail_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.fail_stripe_payment(p_event_id text, p_booking_id bigint, p_session_id text) TO service_role;


--
-- Name: FUNCTION free_rooms_for_booking(p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.free_rooms_for_booking(p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.free_rooms_for_booking(p_booking_id bigint) TO service_role;
GRANT ALL ON FUNCTION accommodation.free_rooms_for_booking(p_booking_id bigint) TO authenticated;


--
-- Name: FUNCTION get_my_access(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.get_my_access() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.get_my_access() TO service_role;
GRANT ALL ON FUNCTION accommodation.get_my_access() TO authenticated;


--
-- Name: FUNCTION is_admin(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.is_admin() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.is_admin() TO service_role;
GRANT ALL ON FUNCTION accommodation.is_admin() TO authenticated;


--
-- Name: FUNCTION is_member(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.is_member() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.is_member() TO service_role;
GRANT ALL ON FUNCTION accommodation.is_member() TO authenticated;


--
-- Name: FUNCTION kpi_now(p_window interval); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.kpi_now(p_window interval) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.kpi_now(p_window interval) TO service_role;
GRANT ALL ON FUNCTION accommodation.kpi_now(p_window interval) TO authenticated;


--
-- Name: FUNCTION kpi_now_core(p_window interval); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.kpi_now_core(p_window interval) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.kpi_now_core(p_window interval) TO service_role;


--
-- Name: TABLE kpi_snapshots; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.kpi_snapshots TO service_role;
GRANT SELECT ON TABLE accommodation.kpi_snapshots TO authenticated;


--
-- Name: FUNCTION kpi_snapshot_save(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.kpi_snapshot_save() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.kpi_snapshot_save() TO service_role;
GRANT ALL ON FUNCTION accommodation.kpi_snapshot_save() TO authenticated;


--
-- Name: FUNCTION list_assignable_staff(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.list_assignable_staff() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.list_assignable_staff() TO service_role;
GRANT ALL ON FUNCTION accommodation.list_assignable_staff() TO authenticated;


--
-- Name: FUNCTION list_invites(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.list_invites() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.list_invites() TO service_role;
GRANT ALL ON FUNCTION accommodation.list_invites() TO authenticated;


--
-- Name: FUNCTION list_members(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.list_members() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.list_members() TO service_role;
GRANT ALL ON FUNCTION accommodation.list_members() TO authenticated;


--
-- Name: FUNCTION local_today(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.local_today() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.local_today() TO service_role;


--
-- Name: FUNCTION log_event(p_booking bigint, p_type text, p_payload jsonb); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.log_event(p_booking bigint, p_type text, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.log_event(p_booking bigint, p_type text, p_payload jsonb) TO service_role;


--
-- Name: FUNCTION log_room_status(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.log_room_status() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.log_room_status() TO service_role;


--
-- Name: FUNCTION login_email(p_login text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.login_email(p_login text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.login_email(p_login text) TO service_role;
GRANT ALL ON FUNCTION accommodation.login_email(p_login text) TO anon;
GRANT ALL ON FUNCTION accommodation.login_email(p_login text) TO authenticated;


--
-- Name: FUNCTION my_bookings(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.my_bookings() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.my_bookings() TO service_role;
GRANT ALL ON FUNCTION accommodation.my_bookings() TO authenticated;


--
-- Name: FUNCTION notify(p_recipient uuid, p_type text, p_title text, p_body text, p_booking bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.notify(p_recipient uuid, p_type text, p_title text, p_body text, p_booking bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.notify(p_recipient uuid, p_type text, p_title text, p_body text, p_booking bigint) TO service_role;


--
-- Name: FUNCTION notify_admins(p_type text, p_title text, p_body text, p_booking bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.notify_admins(p_type text, p_title text, p_body text, p_booking bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.notify_admins(p_type text, p_title text, p_body text, p_booking bigint) TO service_role;


--
-- Name: FUNCTION page_access(p text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.page_access(p text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.page_access(p text) TO service_role;
GRANT ALL ON FUNCTION accommodation.page_access(p text) TO authenticated;


--
-- Name: FUNCTION payment_gateway_clear(p_gateway text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.payment_gateway_clear(p_gateway text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.payment_gateway_clear(p_gateway text) TO service_role;


--
-- Name: FUNCTION payment_gateway_get(p_gateway text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.payment_gateway_get(p_gateway text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.payment_gateway_get(p_gateway text) TO service_role;


--
-- Name: FUNCTION payment_gateway_set(p_gateway text, p_config jsonb, p_mode text, p_enabled boolean, p_user uuid); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.payment_gateway_set(p_gateway text, p_config jsonb, p_mode text, p_enabled boolean, p_user uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.payment_gateway_set(p_gateway text, p_config jsonb, p_mode text, p_enabled boolean, p_user uuid) TO service_role;


--
-- Name: FUNCTION payments_hold_stripe_refund(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.payments_hold_stripe_refund() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.payments_hold_stripe_refund() TO service_role;


--
-- Name: FUNCTION protect_demo_tag(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.protect_demo_tag() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.protect_demo_tag() TO service_role;


--
-- Name: FUNCTION purge_demo_data(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.purge_demo_data() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.purge_demo_data() TO service_role;
GRANT ALL ON FUNCTION accommodation.purge_demo_data() TO authenticated;


--
-- Name: FUNCTION record_gateway_refund(p_gateway text, p_booking_id bigint, p_refund_id text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.record_gateway_refund(p_gateway text, p_booking_id bigint, p_refund_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.record_gateway_refund(p_gateway text, p_booking_id bigint, p_refund_id text) TO service_role;


--
-- Name: FUNCTION record_stripe_refund(p_booking_id bigint, p_refund_id text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.record_stripe_refund(p_booking_id bigint, p_refund_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.record_stripe_refund(p_booking_id bigint, p_refund_id text) TO service_role;


--
-- Name: FUNCTION refund_pending_gateway_payments(p_gateway text, p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.refund_pending_gateway_payments(p_gateway text, p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.refund_pending_gateway_payments(p_gateway text, p_booking_id bigint) TO service_role;


--
-- Name: FUNCTION refund_pending_payments(p_booking_id bigint); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.refund_pending_payments(p_booking_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.refund_pending_payments(p_booking_id bigint) TO service_role;


--
-- Name: FUNCTION remove_invite(p_email text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.remove_invite(p_email text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.remove_invite(p_email text) TO service_role;
GRANT ALL ON FUNCTION accommodation.remove_invite(p_email text) TO authenticated;


--
-- Name: FUNCTION remove_member(p_login text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.remove_member(p_login text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.remove_member(p_login text) TO service_role;
GRANT ALL ON FUNCTION accommodation.remove_member(p_login text) TO authenticated;


--
-- Name: FUNCTION request_access(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.request_access() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.request_access() TO service_role;
GRANT ALL ON FUNCTION accommodation.request_access() TO authenticated;


--
-- Name: FUNCTION request_booking_cancellation(p_booking_id bigint, p_reason text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.request_booking_cancellation(p_booking_id bigint, p_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.request_booking_cancellation(p_booking_id bigint, p_reason text) TO service_role;
GRANT ALL ON FUNCTION accommodation.request_booking_cancellation(p_booking_id bigint, p_reason text) TO authenticated;


--
-- Name: FUNCTION require_admin(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.require_admin() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.require_admin() TO service_role;


--
-- Name: FUNCTION require_member(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.require_member() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.require_member() TO service_role;


--
-- Name: FUNCTION room_occupancy(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.room_occupancy() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.room_occupancy() TO service_role;
GRANT ALL ON FUNCTION accommodation.room_occupancy() TO authenticated;


--
-- Name: FUNCTION rooms_protect_identity(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.rooms_protect_identity() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.rooms_protect_identity() TO service_role;


--
-- Name: FUNCTION search_availability(p_check_in date, p_check_out date, p_guests integer); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.search_availability(p_check_in date, p_check_out date, p_guests integer) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.search_availability(p_check_in date, p_check_out date, p_guests integer) TO service_role;
GRANT ALL ON FUNCTION accommodation.search_availability(p_check_in date, p_check_out date, p_guests integer) TO anon;
GRANT ALL ON FUNCTION accommodation.search_availability(p_check_in date, p_check_out date, p_guests integer) TO authenticated;


--
-- Name: FUNCTION set_member(p_login text, p_admin boolean); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.set_member(p_login text, p_admin boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.set_member(p_login text, p_admin boolean) TO service_role;
GRANT ALL ON FUNCTION accommodation.set_member(p_login text, p_admin boolean) TO authenticated;


--
-- Name: FUNCTION setting_json(p_key text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.setting_json(p_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.setting_json(p_key text) TO service_role;


--
-- Name: FUNCTION signup_attempt(p_ip_hash text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.signup_attempt(p_ip_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.signup_attempt(p_ip_hash text) TO service_role;


--
-- Name: FUNCTION staff_find_bookings(p_query text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.staff_find_bookings(p_query text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.staff_find_bookings(p_query text) TO service_role;
GRANT ALL ON FUNCTION accommodation.staff_find_bookings(p_query text) TO authenticated;


--
-- Name: FUNCTION start_gateway_checkout(p_booking_id bigint, p_gateway text, p_ref text, p_expires_at timestamp with time zone); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.start_gateway_checkout(p_booking_id bigint, p_gateway text, p_ref text, p_expires_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.start_gateway_checkout(p_booking_id bigint, p_gateway text, p_ref text, p_expires_at timestamp with time zone) TO service_role;


--
-- Name: FUNCTION start_stripe_checkout(p_booking_id bigint, p_session_id text, p_expires_at timestamp with time zone); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.start_stripe_checkout(p_booking_id bigint, p_session_id text, p_expires_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.start_stripe_checkout(p_booking_id bigint, p_session_id text, p_expires_at timestamp with time zone) TO service_role;


--
-- Name: FUNCTION stripe_config_clear(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.stripe_config_clear() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.stripe_config_clear() TO service_role;


--
-- Name: FUNCTION stripe_config_get(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.stripe_config_get() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.stripe_config_get() TO service_role;


--
-- Name: FUNCTION stripe_config_set(p_secret_key text, p_webhook_secret text, p_user uuid); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.stripe_config_set(p_secret_key text, p_webhook_secret text, p_user uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.stripe_config_set(p_secret_key text, p_webhook_secret text, p_user uuid) TO service_role;


--
-- Name: FUNCTION todays_movements(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.todays_movements() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.todays_movements() TO service_role;
GRANT ALL ON FUNCTION accommodation.todays_movements() TO authenticated;


--
-- Name: FUNCTION touch(); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.touch() FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.touch() TO service_role;


--
-- Name: FUNCTION type_rooms_left(p_type bigint, p_in date, p_out date); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.type_rooms_left(p_type bigint, p_in date, p_out date) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.type_rooms_left(p_type bigint, p_in date, p_out date) TO service_role;


--
-- Name: FUNCTION username_available(p_username text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.username_available(p_username text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.username_available(p_username text) TO service_role;
GRANT ALL ON FUNCTION accommodation.username_available(p_username text) TO anon;
GRANT ALL ON FUNCTION accommodation.username_available(p_username text) TO authenticated;


--
-- Name: FUNCTION username_taken(p_username text); Type: ACL; Schema: accommodation; Owner: -
--

REVOKE ALL ON FUNCTION accommodation.username_taken(p_username text) FROM PUBLIC;
GRANT ALL ON FUNCTION accommodation.username_taken(p_username text) TO service_role;


--
-- Name: TABLE access_invites; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.access_invites TO service_role;


--
-- Name: TABLE access_requests; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.access_requests TO service_role;


--
-- Name: TABLE app_settings; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.app_settings TO service_role;
GRANT SELECT,INSERT,UPDATE ON TABLE accommodation.app_settings TO authenticated;


--
-- Name: TABLE booking_events; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.booking_events TO service_role;
GRANT SELECT ON TABLE accommodation.booking_events TO authenticated;


--
-- Name: SEQUENCE booking_events_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.booking_events_id_seq TO service_role;


--
-- Name: TABLE bookings; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.bookings TO service_role;
GRANT SELECT ON TABLE accommodation.bookings TO authenticated;


--
-- Name: SEQUENCE bookings_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.bookings_id_seq TO service_role;


--
-- Name: TABLE cancellations; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.cancellations TO service_role;
GRANT SELECT ON TABLE accommodation.cancellations TO authenticated;


--
-- Name: SEQUENCE cancellations_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.cancellations_id_seq TO service_role;


--
-- Name: TABLE customers; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.customers TO service_role;
GRANT SELECT,UPDATE ON TABLE accommodation.customers TO authenticated;


--
-- Name: SEQUENCE kpi_snapshots_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.kpi_snapshots_id_seq TO service_role;


--
-- Name: TABLE member_usernames; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.member_usernames TO service_role;


--
-- Name: TABLE members; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.members TO service_role;
GRANT SELECT ON TABLE accommodation.members TO authenticated;


--
-- Name: TABLE notifications; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.notifications TO service_role;
GRANT SELECT ON TABLE accommodation.notifications TO authenticated;


--
-- Name: COLUMN notifications.is_read; Type: ACL; Schema: accommodation; Owner: -
--

GRANT UPDATE(is_read) ON TABLE accommodation.notifications TO authenticated;


--
-- Name: SEQUENCE notifications_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.notifications_id_seq TO service_role;


--
-- Name: TABLE payment_events; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.payment_events TO service_role;


--
-- Name: TABLE payment_gateways; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.payment_gateways TO service_role;


--
-- Name: TABLE payments; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.payments TO service_role;
GRANT SELECT ON TABLE accommodation.payments TO authenticated;


--
-- Name: SEQUENCE payments_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.payments_id_seq TO service_role;


--
-- Name: TABLE reassign_logs; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.reassign_logs TO service_role;
GRANT SELECT,INSERT ON TABLE accommodation.reassign_logs TO authenticated;


--
-- Name: SEQUENCE reassign_logs_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.reassign_logs_id_seq TO service_role;


--
-- Name: TABLE room_status_log; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.room_status_log TO service_role;
GRANT SELECT ON TABLE accommodation.room_status_log TO authenticated;


--
-- Name: SEQUENCE room_status_log_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.room_status_log_id_seq TO service_role;


--
-- Name: TABLE room_types; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.room_types TO service_role;
GRANT SELECT ON TABLE accommodation.room_types TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE accommodation.room_types TO authenticated;


--
-- Name: SEQUENCE room_types_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.room_types_id_seq TO service_role;


--
-- Name: TABLE rooms; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.rooms TO service_role;
GRANT SELECT,INSERT,UPDATE ON TABLE accommodation.rooms TO authenticated;


--
-- Name: SEQUENCE rooms_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.rooms_id_seq TO service_role;


--
-- Name: TABLE signup_throttle; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.signup_throttle TO service_role;


--
-- Name: SEQUENCE signup_throttle_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.signup_throttle_id_seq TO service_role;


--
-- Name: TABLE stripe_config; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.stripe_config TO service_role;


--
-- Name: TABLE stripe_events; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.stripe_events TO service_role;


--
-- Name: TABLE tasks; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON TABLE accommodation.tasks TO service_role;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE accommodation.tasks TO authenticated;


--
-- Name: SEQUENCE tasks_id_seq; Type: ACL; Schema: accommodation; Owner: -
--

GRANT ALL ON SEQUENCE accommodation.tasks_id_seq TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: accommodation; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA accommodation GRANT ALL ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: accommodation; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA accommodation GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: accommodation; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA accommodation GRANT ALL ON TABLES TO service_role;


--
-- PostgreSQL database dump complete
--




-- Default settings
insert into accommodation.app_settings (key, value, admin_only) values
  ('cancel_cutoff_hours', '0', true),
  ('allow_mock_payment', 'true', true),
  ('require_approval', 'true', true),
  ('check_out_time', '"11:00"', true)
on conflict (key) do nothing;

-- Room photo storage (public read, admin-only writes)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('room-photos', 'room-photos', true, 2097152, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = true, file_size_limit = 2097152, allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

drop policy if exists room_photos_insert on storage.objects;
drop policy if exists room_photos_update on storage.objects;
drop policy if exists room_photos_delete on storage.objects;
create policy room_photos_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'room-photos' and (select accommodation.is_admin()));
create policy room_photos_update on storage.objects for update to authenticated
  using (bucket_id = 'room-photos' and (select accommodation.is_admin()))
  with check (bucket_id = 'room-photos' and (select accommodation.is_admin()));
create policy room_photos_delete on storage.objects for delete to authenticated
  using (bucket_id = 'room-photos' and (select accommodation.is_admin()));

-- Expire unpaid booking holds every minute (requires pg_cron; skipped if unavailable)
do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname = 'expire-holds';
  perform cron.schedule('expire-holds', '* * * * *', 'select accommodation.expire_stale_holds()');
exception when others then
  raise notice 'pg_cron not available; schedule accommodation.expire_stale_holds() manually (every minute)';
end
$$;
