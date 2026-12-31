// Meldingenserver. Wordt elke minuut gewekt door de database en stuurt wat op dat moment nodig is.
import * as L from './logic.js';
import { newVapid, send } from './webpush.js';

const URL_ = Deno.env.get('SUPABASE_URL')!;
// Geheime sleutel: blijft op de server, staat nooit in de webpagina. Nieuwe soort eerst, oude als reserve.
const KEY: string = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const admin: Record<string, string> = KEY.startsWith('sb_') ? { apikey: KEY } : { apikey: KEY, Authorization: `Bearer ${KEY}` };
const LATE = 30 * 60000; // tot 30 minuten na een storing nog inhalen
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

async function rpc(name: string, args: unknown) {
  const r = await fetch(`${URL_}/rest/v1/rpc/${name}`, { method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`${name}: ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function vapidKeys() { return (await rpc('srv_vapid', {})) || (await rpc('srv_vapid', { p_new: await newVapid() })); }

async function toDevices(user: string, vapid: unknown, payload: unknown, device: string | null = null) {
  const devs = await rpc('srv_devices', { p_user: user, p_device: device });
  return await Promise.all(devs.map(async (d: { id: string }) => {
    const r = await send(d, payload, vapid, URL_.startsWith('https') ? URL_ : 'https://example.com');
    await rpc('srv_result', { p_device: d.id, p_ok: r.ok, p_gone: r.gone, p_error: r.error });
    return r;
  }));
}

async function tick(secret: string | null) {
  const now = Date.now();
  const day = L.today(now);
  const data = await rpc('srv_tick', { p_secret: secret, p_from: L.addDays(day, -2) });
  if (!data) return json({ error: 'geen toegang' }, 401);
  let sent = 0;
  for (const u of data.users) {
    const ix = L.index(u.state);
    const due = L.reminders(u.state, now - LATE, now, ix).filter((e) => !ix.sent.has(e.key) && !ix.seen.has(e.key));
    // Heeft één taak na een storing meerdere meldingen tegoed, dan volstaat de laatste.
    const last = new Map(due.map((e) => [`${e.task.id}|${e.due}`, e]));
    const items = due.map((e) => ({ key: e.key, task_id: e.task.id, due: e.due }));
    const s = u.state.settings;
    const mAt = s.morning_on ? L.instant(day, s.morning_at) : Infinity;
    const mKey = `morning|${day}`;
    let overview = null;
    if (mAt <= now && mAt > now - LATE && !ix.sent.has(mKey)) {
      overview = L.morning(await rpc('state_of', { p_user: u.id, p_from: L.addDays(day, -75) }), now);
      if (overview) items.push({ key: mKey, task_id: null, due: null } as never);
    }
    if (!items.length) continue;
    const won = new Set(await rpc('srv_claim', { p_user: u.id, p_items: items }));
    const vapid = data.vapid || (await vapidKeys());
    const out = [];
    if (overview && won.has(mKey)) out.push({ ...overview, tag: 'morning', hash: 'vandaag' });
    for (const e of last.values()) if (won.has(e.key)) out.push({ ...L.eventText(e, now), tag: `${e.task.id}|${e.due}`, task: e.task.id, due: e.due });
    for (const p of out) { await toDevices(u.id, vapid, p); sent++; }
  }
  return json({ ok: true, sent });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action === 'tick') return await tick(req.headers.get('x-cron-secret'));
    // Al de rest mag alleen de ingelogde eigenaar.
    const auth = req.headers.get('authorization') || '';
    const who = await fetch(`${URL_}/auth/v1/user`, { headers: { apikey: KEY, Authorization: auth } });
    if (!auth || !who.ok) return json({ error: 'Niet ingelogd' }, 401);
    const user = (await who.json()).id;
    if (!user) return json({ error: 'Niet ingelogd' }, 401);
    if (body.action === 'key') return json({ publicKey: (await vapidKeys()).publicKey });
    if (body.action === 'test') {
      const r = await toDevices(user, await vapidKeys(), { title: 'Testmelding', body: 'Het werkt: dit toestel ontvangt meldingen.', tag: 'test', hash: 'meer' }, body.device);
      return json(r[0] || { ok: false, error: 'Meldingen staan uit op dit toestel' });
    }
    return json({ error: 'Onbekende vraag' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: 'Serverfout' }, 500);
  }
});
