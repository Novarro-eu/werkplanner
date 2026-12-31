-- Werkplanner: tabellen, toegangsregels en serverfuncties.
-- Alles is per gebruiker afgeschermd (row level security). Bezoekers zonder login (anon) krijgen nergens rechten.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table public.tasks (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  note text not null default '' check (char_length(note) <= 1000),
  kind text not null check (kind in ('daily','weekly','monthly','once')),
  weekdays int[] not null default '{}' check (weekdays <@ array[1,2,3,4,5,6,7]),
  month_day int check (month_day between 1 and 31),
  shift_friday boolean not null default false,
  once_date date,
  deadline text not null check (deadline ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  reminders jsonb not null default '[]' check (jsonb_typeof(reminders) = 'array' and jsonb_array_length(reminders) <= 10),
  repeat boolean not null default false,
  paused boolean not null default false,
  active_from date not null default current_date,
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (kind not in ('daily','weekly') or cardinality(weekdays) > 0),
  check (kind <> 'once' or once_date is not null)
);
create table public.completions (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  task_id uuid not null,
  due date not null,
  status text not null check (status in ('done','skipped')),
  done_at timestamptz not null default now(),
  task_name text not null default '' check (char_length(task_name) <= 120),
  deadline text,
  primary key (user_id, task_id, due)
);
create index on public.completions (user_id, due);
create table public.days_off (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  day date not null,
  primary key (user_id, day)
);
create table public.settings (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  morning_on boolean not null default true,
  morning_at text not null default '07:00' check (morning_at ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  repeat_minutes int not null default 10 check (repeat_minutes between 5 and 240),
  repeat_until text not null default '18:00' check (repeat_until ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  version int not null default 1
);
create table public.snoozes (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  task_id uuid not null,
  due date not null,
  until timestamptz not null,
  primary key (user_id, task_id, due)
);
create table public.notices ( -- welke meldingen verstuurd en gezien zijn
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  key text not null check (char_length(key) <= 200),
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  seen_at timestamptz,
  primary key (user_id, key)
);
create table public.devices (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  push_on boolean not null default false,
  endpoint text check (endpoint is null or endpoint ~ '^https://'),
  p256dh text,
  auth text,
  last_seen timestamptz not null default now(),
  last_push timestamptz,
  last_error text
);
create table public.sync_state ( -- teller die bij elke wijziging oploopt; toestellen kijken alleen hiernaar
  user_id uuid primary key references auth.users(id) on delete cascade,
  rev bigint not null default 1
);

-- ---------- toegangsregels ----------
do $$ declare t text; begin
  foreach t in array array['tasks','completions','days_off','settings','snoozes','notices','devices','sync_state'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    if t = 'sync_state' then
      execute 'grant select on public.sync_state to authenticated';
      execute 'create policy alleen_eigenaar on public.sync_state for select to authenticated using (user_id = (select auth.uid()))';
    else
      execute format('grant select, insert, update, delete on public.%I to authenticated', t);
      execute format('create policy alleen_eigenaar on public.%I for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
    end if;
  end loop;
end $$;

-- Er kan maar één account bestaan: elke volgende aanmelding wordt door de database geweigerd.
create function private.one_user_only() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(4711);
  if exists (select 1 from auth.users where id <> new.id) then
    raise exception 'Nieuwe accounts zijn niet toegelaten';
  end if;
  return new;
end $$;
create trigger werkplanner_one_user before insert on auth.users for each row execute function private.one_user_only();

create function private.setup_user() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.settings (user_id) values (new.id) on conflict do nothing;
  insert into public.sync_state (user_id) values (new.id) on conflict do nothing;
  return new;
end $$;
create trigger werkplanner_setup_user after insert on auth.users for each row execute function private.setup_user();
insert into public.settings (user_id) select id from auth.users on conflict do nothing;
insert into public.sync_state (user_id) select id from auth.users on conflict do nothing;

create function private.bump() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.sync_state set rev = rev + 1 where user_id = coalesce(new.user_id, old.user_id);
  return null;
end $$;
do $$ declare t text; begin
  foreach t in array array['tasks','completions','days_off','settings','snoozes','notices','devices'] loop
    execute format('create trigger bump after insert or update or delete on public.%I for each row execute function private.bump()', t);
  end loop;
end $$;

-- ---------- lezen ----------
-- Draait met de rechten van de aanroeper: de toegangsregels hierboven blijven dus gelden.
create function public.state_of(p_user uuid, p_from date) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'rev', (select rev from public.sync_state where user_id = p_user),
    'from', p_from,
    'tasks', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' order by t.created_at) from public.tasks t where t.user_id = p_user and t.deleted_at is null), '[]'),
    'completions', coalesce((select jsonb_agg(to_jsonb(c) - 'user_id') from public.completions c where c.user_id = p_user
        and (c.due >= p_from or c.task_id in (select id from public.tasks where user_id = p_user and kind = 'once' and deleted_at is null))), '[]'),
    'days_off', coalesce((select jsonb_agg(jsonb_build_object('day', d.day) order by d.day) from public.days_off d where d.user_id = p_user and d.day >= p_from), '[]'),
    'settings', (select to_jsonb(s) - 'user_id' from public.settings s where s.user_id = p_user),
    'snoozes', coalesce((select jsonb_agg(to_jsonb(z) - 'user_id') from public.snoozes z where z.user_id = p_user and z.until > now() - interval '3 days'), '[]'),
    'notices', coalesce((select jsonb_agg(to_jsonb(n) - 'user_id' - 'created_at') from public.notices n where n.user_id = p_user and n.created_at > now() - interval '4 days'), '[]'),
    'devices', coalesce((select jsonb_agg(to_jsonb(v) - 'user_id' - 'endpoint' - 'p256dh' - 'auth' order by v.name) from public.devices v where v.user_id = p_user), '[]')
  );
$$;
create function public.get_state(p_from date) returns jsonb language sql stable set search_path = '' as $$
  select public.state_of(auth.uid(), p_from);
$$;

-- ---------- wijzigen ----------
-- Voegt een wijziging veld per veld samen. Is hetzelfde veld intussen elders anders gewijzigd,
-- dan wordt er niets overschreven en krijgt de gebruiker de keuze.
create function private.merge(cur jsonb, base jsonb, patch jsonb, allowed text[]) returns jsonb language plpgsql immutable set search_path = '' as $$
declare k text; todo jsonb := '{}'; clash text[] := '{}';
begin
  for k in select jsonb_object_keys(patch) loop
    if not k = any(allowed) then raise exception 'Onbekend veld: %', k; end if;
    if cur->k is not distinct from patch->k then continue; end if;
    if base is not null and cur->k is distinct from base->k then clash := clash || k; end if;
    todo := todo || jsonb_build_object(k, patch->k);
  end loop;
  return jsonb_build_object('todo', todo, 'clash', to_jsonb(clash));
end $$;

create function public.apply_op(op jsonb) returns jsonb language plpgsql set search_path = '' as $$
declare
  me uuid := auth.uid();
  t public.tasks; s public.settings; m jsonb; k text;
  fields text[] := array['name','note','kind','weekdays','month_day','shift_friday','once_date','deadline','reminders','repeat','paused','active_from'];
  force boolean := coalesce((op->>'force')::boolean, false);
  stamp timestamptz := least(coalesce(to_timestamp((op->>'at')::double precision / 1000), now()), now());
begin
  if me is null then raise exception 'Niet ingelogd' using errcode = '42501'; end if;
  case op->>'type'
  when 'complete' then
    insert into public.completions (user_id, task_id, due, status, done_at, task_name, deadline)
    values (me, (op->>'task_id')::uuid, (op->>'due')::date, op->>'status', stamp, coalesce(op->>'task_name',''), op->>'deadline')
    on conflict do nothing;
    delete from public.snoozes where user_id = me and task_id = (op->>'task_id')::uuid and due = (op->>'due')::date;
  when 'uncomplete' then
    delete from public.completions where user_id = me and task_id = (op->>'task_id')::uuid and due = (op->>'due')::date;
  when 'create_task' then
    t := jsonb_populate_record(null::public.tasks, op->'task');
    insert into public.tasks (id, user_id, name, note, kind, weekdays, month_day, shift_friday, once_date, deadline, reminders, repeat, paused, active_from, created_at)
    values (t.id, me, btrim(t.name), coalesce(t.note,''), t.kind, coalesce(t.weekdays,'{}'), t.month_day, coalesce(t.shift_friday,false), t.once_date,
      t.deadline, coalesce(t.reminders,'[]'), coalesce(t.repeat,false), coalesce(t.paused,false), coalesce(t.active_from, current_date), stamp)
    on conflict (id) do nothing;
  when 'update_task' then
    select * into t from public.tasks where id = (op->>'task_id')::uuid and user_id = me for update;
    if not found then return jsonb_build_object('conflict', 'deleted'); end if;
    if t.deleted_at is not null and not force then return jsonb_build_object('conflict', 'deleted', 'current', to_jsonb(t) - 'user_id'); end if;
    m := private.merge(to_jsonb(t), case when force then null else op->'base' end, op->'patch', fields);
    if jsonb_array_length(m->'clash') > 0 then
      return jsonb_build_object('conflict', 'changed', 'fields', m->'clash', 'current', to_jsonb(t) - 'user_id');
    end if;
    if m->'todo' = '{}'::jsonb and t.deleted_at is null then return '{"ok":true}'; end if;
    t := jsonb_populate_record(t, m->'todo');
    update public.tasks set name = btrim(t.name), note = t.note, kind = t.kind, weekdays = t.weekdays, month_day = t.month_day, shift_friday = t.shift_friday,
      once_date = t.once_date, deadline = t.deadline, reminders = t.reminders, repeat = t.repeat, paused = t.paused, active_from = t.active_from,
      deleted_at = null, version = version + 1, updated_at = now() where id = t.id and user_id = me;
  when 'delete_task' then
    update public.tasks set deleted_at = now(), updated_at = now(), version = version + 1 where id = (op->>'task_id')::uuid and user_id = me and deleted_at is null;
  when 'day_off' then
    if (op->>'on')::boolean then insert into public.days_off (user_id, day) values (me, (op->>'day')::date) on conflict do nothing;
    else delete from public.days_off where user_id = me and day = (op->>'day')::date; end if;
  when 'update_settings' then
    select * into s from public.settings where user_id = me for update;
    m := private.merge(to_jsonb(s), case when force then null else op->'base' end, op->'patch', array['morning_on','morning_at','repeat_minutes','repeat_until']);
    if jsonb_array_length(m->'clash') > 0 then
      return jsonb_build_object('conflict', 'changed', 'fields', m->'clash', 'current', to_jsonb(s) - 'user_id');
    end if;
    s := jsonb_populate_record(s, m->'todo');
    update public.settings set morning_on = s.morning_on, morning_at = s.morning_at, repeat_minutes = s.repeat_minutes, repeat_until = s.repeat_until, version = version + 1 where user_id = me;
  when 'snooze' then
    insert into public.snoozes (user_id, task_id, due, until) values (me, (op->>'task_id')::uuid, (op->>'due')::date, (op->>'until')::timestamptz)
    on conflict (user_id, task_id, due) do update set until = greatest(excluded.until, public.snoozes.until);
  when 'seen' then
    for k in select jsonb_array_elements_text(op->'keys') loop
      insert into public.notices (user_id, key, seen_at) values (me, k, now())
      on conflict (user_id, key) do update set seen_at = coalesce(public.notices.seen_at, now());
    end loop;
  when 'device' then
    -- hetzelfde pushadres hoort maar bij één toestel
    if op->>'endpoint' is not null then delete from public.devices where user_id = me and endpoint = op->>'endpoint' and id <> (op->>'id')::uuid; end if;
    insert into public.devices (id, user_id, name, push_on, endpoint, p256dh, auth)
    values ((op->>'id')::uuid, me, op->>'name', coalesce((op->>'push_on')::boolean,false), op->>'endpoint', op->>'p256dh', op->>'auth')
    on conflict (id) do update set name = excluded.name, push_on = excluded.push_on, endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth,
      last_seen = now(), last_error = case when public.devices.endpoint is distinct from excluded.endpoint then null else public.devices.last_error end;
  when 'device_remove' then delete from public.devices where user_id = me and id = (op->>'id')::uuid;
  else raise exception 'Onbekende wijziging';
  end case;
  return '{"ok":true}';
end $$;

-- Back-up terugzetten: alles of niets.
create function public.restore_backup(data jsonb) returns jsonb language plpgsql set search_path = '' as $$
declare me uuid := auth.uid(); n int; c int;
begin
  if me is null then raise exception 'Niet ingelogd' using errcode = '42501'; end if;
  if jsonb_typeof(data->'tasks') is distinct from 'array' or jsonb_typeof(data->'completions') is distinct from 'array' then
    raise exception 'Dit is geen geldige back-up'; end if;
  delete from public.snoozes where user_id = me; delete from public.completions where user_id = me;
  delete from public.days_off where user_id = me; delete from public.tasks where user_id = me;
  insert into public.tasks (id, user_id, name, note, kind, weekdays, month_day, shift_friday, once_date, deadline, reminders, repeat, paused, active_from, created_at)
    select r.id, me, r.name, coalesce(r.note,''), r.kind, coalesce(r.weekdays,'{}'), r.month_day, coalesce(r.shift_friday,false), r.once_date, r.deadline,
      coalesce(r.reminders,'[]'), coalesce(r.repeat,false), coalesce(r.paused,false), coalesce(r.active_from,current_date), coalesce(r.created_at,now())
    from jsonb_populate_recordset(null::public.tasks, data->'tasks') r;
  get diagnostics n = row_count;
  insert into public.completions (user_id, task_id, due, status, done_at, task_name, deadline)
    select me, r.task_id, r.due, r.status, r.done_at, coalesce(r.task_name,''), r.deadline from jsonb_populate_recordset(null::public.completions, data->'completions') r;
  get diagnostics c = row_count;
  insert into public.days_off (user_id, day) select me, r.day from jsonb_populate_recordset(null::public.days_off, coalesce(data->'days_off','[]')) r;
  if data ? 'settings' then
    update public.settings x set morning_on = r.morning_on, morning_at = r.morning_at, repeat_minutes = r.repeat_minutes, repeat_until = r.repeat_until, version = x.version + 1
      from jsonb_populate_record(null::public.settings, data->'settings') r where x.user_id = me;
  end if;
  return jsonb_build_object('tasks', n, 'completions', c);
end $$;

-- ---------- meldingenserver ----------
create table private.config (name text primary key, value jsonb not null);
insert into private.config values ('cron_secret', to_jsonb(encode(extensions.gen_random_bytes(32), 'hex')));

create function public.srv_tick(p_secret text, p_from date) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_secret is null or p_secret <> (select value #>> '{}' from private.config where name = 'cron_secret') then return null; end if;
  return jsonb_build_object('vapid', (select value from private.config where name = 'vapid'),
    'users', coalesce((select jsonb_agg(jsonb_build_object('id', s.user_id, 'state', public.state_of(s.user_id, p_from))) from public.settings s), '[]'));
end $$;
create function public.srv_vapid(p_new jsonb default null) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_new is not null then insert into private.config values ('vapid', p_new) on conflict do nothing; end if;
  return (select value from private.config where name = 'vapid');
end $$;
-- Reserveert meldingen: elke melding wordt zo hooguit één keer verstuurd. Afgevinkte taken vallen op dit moment nog weg.
create function public.srv_claim(p_user uuid, p_items jsonb) returns text[] language sql security definer set search_path = '' as $$
  with x as (insert into public.notices (user_id, key, sent_at)
    select p_user, i->>'key', now() from jsonb_array_elements(p_items) i
    where i->>'task_id' is null or not exists (select 1 from public.completions c where c.user_id = p_user and c.task_id = (i->>'task_id')::uuid and c.due = (i->>'due')::date)
    on conflict do nothing returning key)
  select coalesce(array_agg(key), '{}') from x;
$$;
create function public.srv_devices(p_user uuid, p_device uuid default null) returns jsonb language sql security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'endpoint', endpoint, 'p256dh', p256dh, 'auth', auth)), '[]')
  from public.devices where user_id = p_user and push_on and endpoint is not null and (p_device is null or id = p_device);
$$;
create function public.srv_result(p_device uuid, p_ok boolean, p_gone boolean, p_error text) returns void language sql security definer set search_path = '' as $$
  update public.devices set last_push = case when p_ok then now() else last_push end, last_error = case when p_ok then null else left(p_error, 200) end,
    push_on = push_on and not p_gone, endpoint = case when p_gone then null else endpoint end where id = p_device;
$$;

create function private.tick() returns void language plpgsql security definer set search_path = '' as $$
declare u text := (select value #>> '{}' from private.config where name = 'function_url');
begin
  if u is null then return; end if;
  perform net.http_post(url := u, headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',(select value #>> '{}' from private.config where name = 'cron_secret')),
    body := '{"action":"tick"}'::jsonb, timeout_milliseconds := 20000);
end $$;
create function private.cleanup() returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.notices where created_at < now() - interval '30 days';
  delete from public.snoozes where until < now() - interval '30 days';
  delete from cron.job_run_details where end_time < now() - interval '3 days';
end $$;

-- Rechten op functies: standaard niemand.
revoke all on all functions in schema private from public, anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['state_of(uuid,date)','get_state(date)','apply_op(jsonb)','restore_backup(jsonb)','srv_tick(text,date)','srv_vapid(jsonb)','srv_claim(uuid,jsonb)','srv_devices(uuid,uuid)','srv_result(uuid,boolean,boolean,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
  foreach f in array array['state_of(uuid,date)','get_state(date)','apply_op(jsonb)','restore_backup(jsonb)'] loop
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
grant usage on schema private to authenticated;
grant execute on function private.merge(jsonb,jsonb,jsonb,text[]) to authenticated;

alter publication supabase_realtime add table public.sync_state;
