import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http'; import crypto from 'node:crypto'; import fs from 'node:fs';
import { execFileSync } from 'node:child_process'; import { createRequire } from 'node:module'; import * as L from '../site/logic.js'; import { make } from './seed.mjs';
const ece = createRequire(import.meta.url)('http_ece');
const env = Object.fromEntries(fs.readFileSync(new URL('stack/.env', import.meta.url), 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s)));
const U = 'http://localhost:54321', { ANON, SVC } = env;
const sql = (q, u = 'postgres') => execFileSync('docker', ['exec', '-i', '-e', 'PGPASSWORD=postgres', 'wp-db', 'psql', '-h', '127.0.0.1', '-U', u, '-d', 'postgres', '-tAc', q]).toString().trim();
const call = async (path, body, token, method = 'POST') => { const r = await fetch(U + path, { method, headers: { apikey: ANON, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { s: r.status, j }; };
const adm = (body) => fetch(U + '/auth/v1/admin/users', { method: 'POST', headers: { apikey: SVC, authorization: `Bearer ${SVC}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ s: r.status, j: await r.json() }));
const id = () => crypto.randomUUID(), clean = (t) => { const { deleted_at, version, created_at, ...x } = t; return { ...x, id: id() }; };
let A, uid; const op = async (o, t = A) => (await call('/rest/v1/rpc/apply_op', { op: o }, t)); const st = async (t = A) => (await call('/rest/v1/rpc/get_state', { p_from: '2026-01-01' }, t)).j;
sql('delete from auth.users', 'supabase_admin'); sql('alter table public.devices drop constraint if exists devices_endpoint_check');
const TABLES = ['tasks', 'completions', 'days_off', 'settings', 'snoozes', 'notices', 'devices', 'sync_state', 'subticks'];

test('maar één account: tweede aanmelding geweigerd', async () => {
  const a = await adm({ email: 'ik@test.be', password: 'Wachtwoord-123', email_confirm: true }); assert.equal(a.s, 200); uid = a.j.id;
  assert.notEqual((await adm({ email: 'x@test.be', password: 'Wachtwoord-123', email_confirm: true })).s, 200);
  assert.notEqual((await call('/auth/v1/signup', { email: 'y@test.be', password: 'Wachtwoord-123' })).s, 200);
  assert.equal(sql('select count(*) from auth.users'), '1');
  assert.equal((await call('/auth/v1/token?grant_type=password', { email: 'ik@test.be', password: 'fout' })).s, 400);
  A = (await call('/auth/v1/token?grant_type=password', { email: 'ik@test.be', password: 'Wachtwoord-123' })).j.access_token; assert.ok(A);
});
test('zonder login is niets te lezen of te wijzigen', async () => {
  await op({ type: 'create_task', task: clean(make({ name: 'Geheim', kind: 'daily', weekdays: [1] })) });
  for (const t of TABLES) {
    for (const [m, b] of [['GET'], ['POST', {}], ['PATCH', { user_id: uid }], ['DELETE']]) {
      const r = await call(`/rest/v1/${t}?user_id=eq.${uid}`, b, null, m); assert.ok(r.s === 401 || r.s === 403, `${m} ${t}: ${r.s}`); assert.ok(!JSON.stringify(r.j).includes('Geheim'));
    }
  }
  for (const [f, b] of [['get_state', { p_from: '2020-01-01' }], ['state_of', { p_user: uid, p_from: '2020-01-01' }], ['apply_op', { op: { type: 'day_off', day: '2027-01-01', on: true } }], ['restore_backup', { data: {} }], ['srv_tick', { p_secret: 'x', p_from: '2020-01-01' }], ['srv_vapid', {}], ['srv_devices', { p_user: uid }], ['srv_claim', { p_user: uid, p_items: [] }]]) {
    const r = await call(`/rest/v1/rpc/${f}`, b); assert.ok([401, 403, 404].includes(r.s), `${f}: ${r.s}`);
  }
});
test('een andere ingelogde gebruiker ziet niets en kan niets wijzigen; serverfuncties zijn ook voor jou dicht', async () => {
  const b = (x) => Buffer.from(JSON.stringify(x)).toString('base64url'), h = `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ role: 'authenticated', aud: 'authenticated', sub: id(), exp: 2000000000 })}`;
  const X = `${h}.${crypto.createHmac('sha256', 'super-secret-jwt-token-with-at-least-32-characters-long').update(h).digest('base64url')}`;
  for (const t of TABLES) { const r = await call(`/rest/v1/${t}`, null, X, 'GET'); assert.equal(r.s, 200); assert.deepEqual(r.j, [], t); }
  assert.deepEqual((await call('/rest/v1/rpc/state_of', { p_user: uid, p_from: '2020-01-01' }, X)).j.tasks, []);
  const mine = (await st()).tasks[0]; assert.equal((await op({ type: 'update_task', task_id: mine.id, base: {}, patch: { name: 'gehackt' } }, X)).j.conflict, 'deleted');
  await op({ type: 'delete_task', task_id: mine.id }, X); assert.equal((await st()).tasks[0].name, 'Geheim');
  assert.ok((await call('/rest/v1/tasks', { ...clean(make({ name: 'x', kind: 'daily', weekdays: [1] })), user_id: uid }, X)).s >= 400);
  for (const f of ['srv_vapid', 'srv_devices', 'srv_tick']) assert.ok([403, 404].includes((await call(`/rest/v1/rpc/${f}`, f === 'srv_devices' ? { p_user: uid } : f === 'srv_tick' ? { p_secret: 'x', p_from: '2020-01-01' } : {}, A)).s), f);
});
test('wijzigingen op twee toestellen: verschillende velden samengevoegd, zelfde veld wordt gevraagd', async () => {
  const t = (await st()).tasks[0], u = (patch, base, x = {}) => op({ type: 'update_task', task_id: t.id, patch, base, ...x });
  assert.deepEqual((await u({ deadline: '13:00' }, { deadline: '15:00' })).j, { ok: true });
  assert.deepEqual((await u({ note: 'van toestel 2' }, { note: '' })).j, { ok: true });
  let n = (await st()).tasks[0]; assert.equal(n.deadline, '13:00'); assert.equal(n.note, 'van toestel 2');
  const c = (await u({ deadline: '14:00' }, { deadline: '15:00' })).j; assert.equal(c.conflict, 'changed'); assert.deepEqual(c.fields, ['deadline']); assert.equal((await st()).tasks[0].deadline, '13:00');
  assert.deepEqual((await u({ deadline: '13:00' }, { deadline: '15:00' })).j, { ok: true }, 'dezelfde wijziging twee keer sturen mag');
  assert.deepEqual((await u({ deadline: '14:00' }, {}, { force: true })).j, { ok: true }); assert.equal((await st()).tasks[0].deadline, '14:00');
  await u({ weekdays: [2, 3], reminders: [{ n: 5, unit: 'min' }], active_from: '2026-02-01' }, { weekdays: [1], reminders: [{ n: 15, unit: 'min' }], active_from: '2026-01-01' });
  n = (await st()).tasks[0]; assert.deepEqual([n.weekdays, n.reminders, n.active_from], [[2, 3], [{ n: 5, unit: 'min' }], '2026-02-01']);
  await op({ type: 'delete_task', task_id: t.id }); assert.equal((await u({ name: 'Z' }, { name: 'Geheim' })).j.conflict, 'deleted'); assert.equal((await st()).tasks.length, 0);
  assert.ok((await u({ user_id: id() }, {}, { force: true })).s >= 400, 'verboden veld');
});
test('afvinken: dubbel afvinken bewaart het eerste tijdstip, teller loopt op', async () => {
  const task_id = id(), r0 = (await st()).rev; await op({ type: 'complete', task_id, due: '2026-12-01', status: 'done', task_name: 'A', at: Date.parse('2026-12-01T10:00:00Z') });
  await op({ type: 'complete', task_id, due: '2026-12-01', status: 'done', task_name: 'A', at: Date.parse('2026-12-01T11:00:00Z') });
  const s = await st(); assert.equal(s.completions.filter((c) => c.task_id === task_id).length, 1); assert.equal(Date.parse(s.completions[0].done_at), Date.parse('2026-12-01T10:00:00Z')); assert.ok(s.rev > r0);
});
test('deeltaken: bewaren, apart afvinken vanaf twee toestellen, wijzigen, en mee in de back-up', async () => {
  const sub = [id(), id()], task = { ...clean(make({ name: 'Groot', kind: 'once', once_date: '2027-01-29' })), subtasks: [{ id: sub[0], name: 'Een' }, { id: sub[1], name: 'Twee' }] };
  assert.deepEqual((await op({ type: 'create_task', task })).j, { ok: true }); const r0 = (await st()).rev, tick = (sub_id, type = 'subtick') => op({ type, task_id: task.id, due: '2000-01-01', sub_id, task_name: 'Groot', sub_name: 'x' });
  await Promise.all([tick(sub[0]), tick(sub[1]), tick(sub[0])]); let s = await st(); assert.equal(s.subticks.length, 2); assert.ok(s.rev > r0);
  await tick(sub[1], 'subuntick'); s = await st(); assert.deepEqual(s.subticks.map((x) => x.sub_id), [sub[0]]);
  const mine = s.tasks.find((t) => t.id === task.id); assert.deepEqual(mine.subtasks, task.subtasks);
  const more = [...task.subtasks, { id: id(), name: 'Drie' }]; assert.deepEqual((await op({ type: 'update_task', task_id: task.id, patch: { subtasks: more }, base: { subtasks: task.subtasks } })).j, { ok: true });
  assert.equal((await op({ type: 'update_task', task_id: task.id, patch: { subtasks: [] }, base: { subtasks: task.subtasks } })).j.conflict, 'changed');
  await op({ type: 'update_task', task_id: task.id, patch: { once_date: '2027-01-28' }, base: { once_date: '2027-01-29' } }); assert.equal((await st()).subticks.length, 1, 'vinkje blijft na verschuiven');
  const b = await st(); await tick(sub[0], 'subuntick'); await op({ type: 'delete_task', task_id: task.id });
  assert.equal((await call('/rest/v1/rpc/restore_backup', { data: b }, A)).s, 200); s = await st(); assert.deepEqual([s.subticks.length, s.tasks.find((t) => t.id === task.id).subtasks.length], [1, 3]);
  const { subticks, ...old } = b; assert.equal((await call('/rest/v1/rpc/restore_backup', { data: { ...old, tasks: old.tasks.map(({ subtasks, ...t }) => t) } }, A)).s, 200, 'oude back-up zonder deeltaken');
  assert.ok((await op({ type: 'create_task', task: { ...clean(make({ name: 'x', kind: 'daily', weekdays: [1] })), subtasks: { a: 1 } } })).s >= 400);
});
test('back-up en terugzetten geeft hetzelfde; foute back-up verandert niets', async () => {
  for (let i = 0; i < 3; i++) await op({ type: 'create_task', task: clean(make({ name: `B${i}`, kind: 'monthly', month_day: null, shift_friday: true })) });
  await op({ type: 'day_off', day: '2027-02-02', on: true }); await op({ type: 'update_settings', patch: { morning_at: '06:45' }, base: { morning_at: '07:00' } });
  const strip = (s) => JSON.stringify([s.tasks.map(({ updated_at, version, ...t }) => t).sort((a, b) => a.id < b.id ? -1 : 1), s.completions, s.days_off, s.settings.morning_at]);
  const a = await st(); await op({ type: 'delete_task', task_id: a.tasks[0].id }); await op({ type: 'day_off', day: '2027-02-02', on: false });
  const r = await call('/rest/v1/rpc/restore_backup', { data: a }, A); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(strip(await st()), strip(a));
  assert.ok((await call('/rest/v1/rpc/restore_backup', { data: { tasks: [{ id: id(), name: '', kind: 'x' }], completions: [] } }, A)).s >= 400); assert.equal(strip(await st()), strip(a));
});

// ---------- meldingen: een nagebootste pushdienst die de versleutelde melding echt ontcijfert ----------
const got = []; let answer = 201; const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); const authS = crypto.randomBytes(16); let vapidPub;
const srv = http.createServer((q, s) => { const c = []; q.on('data', (x) => c.push(x)); q.on('end', () => { got.push({ to: q.url, h: q.headers, msg: JSON.parse(ece.decrypt(Buffer.concat(c), { version: 'aes128gcm', privateKey: ecdh, authSecret: authS })) }); s.writeHead(answer).end(); }); }).listen(9555, '0.0.0.0');
test.after(() => srv.close());
const secret = () => sql("select value #>> '{}' from private.config where name='cron_secret'");
const tick = async (s = secret()) => { const r = await fetch(`${U}/functions/v1/push`, { method: 'POST', headers: { 'x-cron-secret': s }, body: '{"action":"tick"}' }); return { s: r.status, j: await r.json() }; };
const dev = [id(), id()]; const hhmm = (ms) => L.local(ms).time;

test('pushserver: alleen met geheime code of login, versleuteling en handtekening kloppen', async () => {
  assert.equal((await tick('fout')).s, 401); assert.equal((await call('/functions/v1/push', { action: 'test', device: dev[0] })).s, 401); assert.equal((await call('/functions/v1/push', { action: 'test' }, ANON)).s, 401);
  vapidPub = (await call('/functions/v1/push', { action: 'key' }, A)).j.publicKey; assert.equal(Buffer.from(vapidPub, 'base64url').length, 65);
  for (const [i, d] of dev.entries()) await op({ type: 'device', id: d, name: `Toestel ${i}`, push_on: true, endpoint: `http://host.docker.internal:9555/${i}`, p256dh: ecdh.getPublicKey('base64url'), auth: authS.toString('base64url') });
  const r = await call('/functions/v1/push', { action: 'test', device: dev[1] }, A); assert.equal(r.j.ok, true, JSON.stringify(r.j)); assert.equal(got.length, 1); assert.equal(got[0].to, '/1'); assert.equal(got[0].msg.title, 'Testmelding');
  const [, jwt, k] = got[0].h.authorization.match(/^vapid t=(.+), k=(.+)$/); assert.equal(k, vapidPub); const [h, p, sig] = jwt.split('.'), raw = Buffer.from(vapidPub, 'base64url');
  const pub = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))); assert.equal(JSON.parse(Buffer.from(p, 'base64url')).aud, 'http://host.docker.internal:9555');
  assert.ok(!JSON.stringify(await st()).includes('9555'), 'pushadressen worden niet teruggegeven');
});
test('melding gaat één keer naar elk toestel; afgevinkt, vrije dag of gezien: geen melding', async (t) => {
  const now = Date.now(), d = L.today(now), wd = L.weekday(d); if (hhmm(now - 5 * 60000) > hhmm(now) || hhmm(now + 60 * 60000) < hhmm(now)) return t.skip('te dicht bij middernacht');
  await call('/rest/v1/rpc/restore_backup', { data: { tasks: [], completions: [], days_off: [], settings: { morning_on: false, morning_at: '07:00', repeat_minutes: 10, repeat_until: '18:00' } } }, A);
  const mk = async (name) => { const x = { ...clean(make({ name, kind: 'daily', weekdays: [wd], deadline: hhmm(now + 28 * 60000), reminders: [{ n: 30, unit: 'min' }], active_from: d })) }; await op({ type: 'create_task', task: x, at: now - 3600000 }); return x; };
  const a = await mk('Open taak'), b = await mk('Al gedaan op pc'); await op({ type: 'complete', task_id: b.id, due: d, status: 'done', task_name: b.name });
  got.length = 0; assert.equal((await tick()).s, 200); assert.deepEqual(got.map((g) => [g.to, g.msg.title]).sort(), [['/0', 'Open taak'], ['/1', 'Open taak']]); assert.equal(got[0].msg.due, d);
  got.length = 0; await tick(); await Promise.all([tick(), tick(), tick()]); assert.equal(got.length, 0, 'niet dubbel');
  await op({ type: 'complete', task_id: a.id, due: d, status: 'done', task_name: a.name }); sql('delete from public.notices'); await tick(); assert.equal(got.length, 0, 'na afvinken');
  await op({ type: 'uncomplete', task_id: a.id, due: d }); await op({ type: 'day_off', day: d, on: true }); await tick(); assert.equal(got.length, 0, 'vrije dag');
  await op({ type: 'day_off', day: d, on: false }); await op({ type: 'snooze', task_id: a.id, due: d, until: new Date(now - 1000).toISOString() }); await tick(); assert.equal(got.length, 2, 'uitgesteld: één melding per toestel');
  got.length = 0; const s = L.instant(d, hhmm(now - 60000)); await op({ type: 'update_settings', patch: { morning_on: true, morning_at: hhmm(s) }, base: { morning_on: false, morning_at: '07:00' } }); await tick(); assert.equal(got.length, 2); assert.match(got[0].msg.title, /^Vandaag 1 taak/);
  await tick(); assert.equal(got.length, 2);
});
test('afgemeld toestel wordt uitgezet', async () => {
  answer = 410; const r = await call('/functions/v1/push', { action: 'test', device: dev[1] }, A); assert.equal(r.j.ok, false); answer = 201;
  assert.equal((await st()).devices.find((x) => x.id === dev[1]).push_on, false);
});
test('de databaseklok wekt de server', async () => {
  sql(`insert into private.config values ('function_url','"http://host.docker.internal:54321/functions/v1/push"') on conflict (name) do update set value=excluded.value`); sql('select private.tick()'); await new Promise((r) => setTimeout(r, 1500));
  assert.equal(sql('select status_code from net._http_response order by id desc limit 1'), '200'); sql("delete from private.config where name='function_url'");
});
