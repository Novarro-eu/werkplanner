-- Deeltaken: een taak kan een lijstje kleinere taken hebben, die je apart afvinkt.
alter table public.tasks add column subtasks jsonb not null default '[]'
  check (jsonb_typeof(subtasks) = 'array' and jsonb_array_length(subtasks) <= 60 and char_length(subtasks::text) <= 12000);

-- Elk deelvinkje is een eigen rij, zodat twee toestellen nooit elkaars vinkjes overschrijven.
-- Bij eenmalige taken staat 'due' vast op 2000-01-01: zo blijven de vinkjes staan als je de datum verschuift.
create table public.subticks (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  task_id uuid not null,
  due date not null,
  sub_id uuid not null,
  done_at timestamptz not null default now(),
  task_name text not null default '' check (char_length(task_name) <= 120),
  sub_name text not null default '' check (char_length(sub_name) <= 80),
  primary key (user_id, task_id, due, sub_id)
);
alter table public.subticks enable row level security;
revoke all on public.subticks from public, anon, authenticated;
grant all on public.subticks to service_role;
grant select, insert, update, delete on public.subticks to authenticated;
create policy alleen_eigenaar on public.subticks for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create trigger bump after insert or update or delete on public.subticks for each row execute function private.bump();

create or replace function public.state_of(p_user uuid, p_from date) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'rev', (select rev from public.sync_state where user_id = p_user),
    'from', p_from,
    'tasks', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' order by t.created_at) from public.tasks t where t.user_id = p_user and t.deleted_at is null), '[]'),
    'completions', coalesce((select jsonb_agg(to_jsonb(c) - 'user_id') from public.completions c where c.user_id = p_user
        and (c.due >= p_from or c.task_id in (select id from public.tasks where user_id = p_user and kind = 'once' and deleted_at is null))), '[]'),
    'subticks', coalesce((select jsonb_agg(to_jsonb(x) - 'user_id') from public.subticks x where x.user_id = p_user
        and (x.due >= p_from or x.done_at >= p_from or x.task_id in (select id from public.tasks where user_id = p_user and kind = 'once' and deleted_at is null))), '[]'),
    'days_off', coalesce((select jsonb_agg(jsonb_build_object('day', d.day) order by d.day) from public.days_off d where d.user_id = p_user and d.day >= p_from), '[]'),
    'settings', (select to_jsonb(s) - 'user_id' from public.settings s where s.user_id = p_user),
    'snoozes', coalesce((select jsonb_agg(to_jsonb(z) - 'user_id') from public.snoozes z where z.user_id = p_user and z.until > now() - interval '3 days'), '[]'),
    'notices', coalesce((select jsonb_agg(to_jsonb(n) - 'user_id' - 'created_at') from public.notices n where n.user_id = p_user and n.created_at > now() - interval '4 days'), '[]'),
    'devices', coalesce((select jsonb_agg(to_jsonb(v) - 'user_id' - 'endpoint' - 'p256dh' - 'auth' order by v.name) from public.devices v where v.user_id = p_user), '[]')
  );
$$;

create or replace function public.apply_op(op jsonb) returns jsonb language plpgsql set search_path = '' as $$
declare
  me uuid := auth.uid();
  t public.tasks; s public.settings; m jsonb; k text;
  fields text[] := array['name','note','kind','weekdays','month_day','shift_friday','once_date','deadline','reminders','repeat','paused','active_from','subtasks'];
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
  when 'subtick' then
    insert into public.subticks (user_id, task_id, due, sub_id, done_at, task_name, sub_name)
    values (me, (op->>'task_id')::uuid, (op->>'due')::date, (op->>'sub_id')::uuid, stamp, coalesce(op->>'task_name',''), coalesce(op->>'sub_name',''))
    on conflict do nothing;
  when 'subuntick' then
    delete from public.subticks where user_id = me and task_id = (op->>'task_id')::uuid and due = (op->>'due')::date and sub_id = (op->>'sub_id')::uuid;
  when 'create_task' then
    t := jsonb_populate_record(null::public.tasks, op->'task');
    insert into public.tasks (id, user_id, name, note, kind, weekdays, month_day, shift_friday, once_date, deadline, reminders, repeat, paused, active_from, subtasks, created_at)
    values (t.id, me, btrim(t.name), coalesce(t.note,''), t.kind, coalesce(t.weekdays,'{}'), t.month_day, coalesce(t.shift_friday,false), t.once_date,
      t.deadline, coalesce(t.reminders,'[]'), coalesce(t.repeat,false), coalesce(t.paused,false), coalesce(t.active_from, current_date), coalesce(t.subtasks,'[]'), stamp)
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
      once_date = t.once_date, deadline = t.deadline, reminders = t.reminders, repeat = t.repeat, paused = t.paused, active_from = t.active_from, subtasks = t.subtasks,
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

create or replace function public.restore_backup(data jsonb) returns jsonb language plpgsql set search_path = '' as $$
declare me uuid := auth.uid(); n int; c int;
begin
  if me is null then raise exception 'Niet ingelogd' using errcode = '42501'; end if;
  if jsonb_typeof(data->'tasks') is distinct from 'array' or jsonb_typeof(data->'completions') is distinct from 'array' then
    raise exception 'Dit is geen geldige back-up'; end if;
  delete from public.snoozes where user_id = me; delete from public.completions where user_id = me; delete from public.subticks where user_id = me;
  delete from public.days_off where user_id = me; delete from public.tasks where user_id = me;
  insert into public.tasks (id, user_id, name, note, kind, weekdays, month_day, shift_friday, once_date, deadline, reminders, repeat, paused, active_from, subtasks, created_at)
    select r.id, me, r.name, coalesce(r.note,''), r.kind, coalesce(r.weekdays,'{}'), r.month_day, coalesce(r.shift_friday,false), r.once_date, r.deadline,
      coalesce(r.reminders,'[]'), coalesce(r.repeat,false), coalesce(r.paused,false), coalesce(r.active_from,current_date), coalesce(r.subtasks,'[]'), coalesce(r.created_at,now())
    from jsonb_populate_recordset(null::public.tasks, data->'tasks') r;
  get diagnostics n = row_count;
  insert into public.completions (user_id, task_id, due, status, done_at, task_name, deadline)
    select me, r.task_id, r.due, r.status, r.done_at, coalesce(r.task_name,''), r.deadline from jsonb_populate_recordset(null::public.completions, data->'completions') r;
  get diagnostics c = row_count;
  insert into public.subticks (user_id, task_id, due, sub_id, done_at, task_name, sub_name)
    select me, r.task_id, r.due, r.sub_id, r.done_at, coalesce(r.task_name,''), coalesce(r.sub_name,'') from jsonb_populate_recordset(null::public.subticks, coalesce(data->'subticks','[]')) r;
  insert into public.days_off (user_id, day) select me, r.day from jsonb_populate_recordset(null::public.days_off, coalesce(data->'days_off','[]')) r;
  if data ? 'settings' then
    update public.settings x set morning_on = r.morning_on, morning_at = r.morning_at, repeat_minutes = r.repeat_minutes, repeat_until = r.repeat_until, version = x.version + 1
      from jsonb_populate_record(null::public.settings, data->'settings') r where x.user_id = me;
  end if;
  return jsonb_build_object('tasks', n, 'completions', c);
end $$;
