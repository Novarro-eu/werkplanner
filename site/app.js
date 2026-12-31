import * as L from './logic.js';
import { makeIcs } from './ics.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

// ---------- hulpjes ----------
const $ = (s, el = document) => el.querySelector(s);
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = (v) => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(esc).join('') : v === null || v === undefined || v === false ? '' : String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`));
const html = (p, ...v) => new Raw(p.reduce((a, s, i) => a + esc(v[i - 1]) + s)); // alles wat ingevuld wordt, wordt veilig gemaakt
const store = {
  get(k, d = null) { try { return JSON.parse(localStorage.getItem(`wp.${k}`)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`wp.${k}`, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(`wp.${k}`); } catch { /* geen opslag */ } },
};
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (+c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))).toString(16)));
const plural = (n, a, b) => `${n} ${n === 1 ? a : b}`;
const now = () => Date.now();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { storageKey: 'wp.auth', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
const deviceId = store.get('device') || (() => { const d = uuid(); store.set('device', d); return d; })();
const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

let base = store.get('base'); // laatst opgehaalde gegevens
let loggedIn = !!localStorage.getItem('wp.auth');
let recovering = false;
let online = navigator.onLine, lastSync = 0, busy = false, again = false, realtimeOn = false;
let ui = { subs: new Map(), view: 'vandaag', week: null, month: null, sel: null };
let conflicts = [];

// ---------- wijzigingen: eerst op het toestel, daarna online ----------
const queue = () => store.get('queue', []);
const unsent = () => queue().filter((o) => !o.sent);
let memo = {};
function view() { // online gegevens + wat nog moet worden opgeslagen
  const q = localStorage.getItem('wp.queue') || '';
  if (memo.base !== base || memo.q !== q) memo = { base, q, v: base && queue().reduce(L.applyOp, base) };
  return memo.v;
}
function push(...ops) {
  const ok = store.set('queue', [...queue(), ...ops.map((o) => ({ op: uuid(), at: now(), ...o }))]);
  if (!ok) toast('Dit toestel kan niets bewaren. Controleer of privémodus uit staat.');
  render(); sync();
}
const dropOps = (test) => store.set('queue', queue().filter((o) => !test(o)));

class Offline extends Error {}
async function rpc(name, args) {
  let r;
  try { r = await Promise.race([sb.rpc(name, args), new Promise((_, no) => setTimeout(() => no(new Offline()), 12000))]); } catch { throw new Offline(); }
  if (!r.error) return r.data;
  const s = r.status;
  if (!s || s >= 500 || s === 429 || s === 408) throw new Offline(r.error.message);
  const e = new Error(r.error.message); e.status = s; throw e;
}
const fromDate = () => { const std = L.addDays(L.today(now()), -75); return ui.from && ui.from < std ? ui.from : std; };

/** Stuurt wachtende wijzigingen door en haalt daarna de nieuwste gegevens op. */
async function sync(force = false) {
  if (!loggedIn) return;
  if (busy) { again = again || (force ? 'force' : 'yes'); return; }
  busy = true;
  try {
    const work = async () => {
      for (const o of unsent()) {
        const { op: id, sent, ...body } = o;
        let r;
        try { r = await rpc('apply_op', { op: body }); } catch (e) {
          if (e instanceof Offline || e.status === 401 || e.status === 403) throw e;
          dropOps((x) => x.op === id); toast(`Een wijziging is geweigerd en niet bewaard: ${e.message}`); continue;
        }
        if (r?.conflict) { dropOps((x) => x.op === id); conflicts.push({ ...r, op: o }); force = true; } else store.set('queue', queue().map((x) => (x.op === id ? { ...x, sent: true } : x)));
      }
      const done = new Set(queue().filter((o) => o.sent).map((o) => o.op));
      let rev = null;
      if (!force && !done.size && base && base.from <= fromDate()) {
        const r = await Promise.race([sb.from('sync_state').select('rev').maybeSingle(), new Promise((_, no) => setTimeout(() => no(new Offline()), 12000))]);
        if (r.error) throw Object.assign(!r.status || r.status >= 500 ? new Offline() : new Error(r.error.message), { status: r.status });
        rev = r.data?.rev;
      }
      if (rev === null || rev !== base.rev) {
        const fresh = await rpc('get_state', { p_from: fromDate() });
        if (!fresh?.settings) throw Object.assign(new Error('Geen gegevens'), { status: 401 });
        if (!loggedIn) return; // intussen uitgelogd: niets meer bewaren
        base = fresh; store.set('base', base);
      }
      dropOps((o) => done.has(o.op));
    };
    if (navigator.locks) await navigator.locks.request('wp-sync', work); else await work();
    online = true; lastSync = now();
  } catch (e) {
    if (e instanceof Offline || !navigator.onLine) online = false;
    else if (e.status === 401 || e.status === 403) {
      const { data, error } = await sb.auth.getUser();
      if (error && (error.status === 401 || error.status === 403 || error.name === 'AuthSessionMissingError')) signedOut();
      else if (!data?.user) online = false;
    } else { online = false; console.error(e); }
  }
  busy = false; render(); showConflict();
  if (again) { const f = again === 'force'; again = false; sync(f); }
}
// Een ander venster van dezelfde browser heeft iets gewijzigd.
addEventListener('storage', (e) => { if (e.key === 'wp.base') base = store.get('base'); if (e.key?.startsWith('wp.')) { loggedIn = !!localStorage.getItem('wp.auth'); render(); } });

function startRealtime() {
  if (realtimeOn) return; realtimeOn = true;
  sb.channel('teller').on('postgres_changes', { event: '*', schema: 'public', table: 'sync_state' }, () => sync()).on('system', {}, () => sync()).subscribe(); // 'system': de live-verbinding is (opnieuw) klaar
}
function signedOut() { loggedIn = false; base = null; for (const k of ['auth', 'base', 'endpoint']) store.del(k); realtimeOn = false; sb.removeAllChannels(); render(); }

// ---------- acties ----------
const taskById = (id) => view().tasks.find((t) => t.id === id);
const subsNow = (t, due) => L.subsOf(t, due, L.index(view()));
async function complete(id, due, status = 'done', all = false) {
  const t = taskById(id); if (!t) return;
  const left = status === 'done' && !all ? subsNow(t, due).filter((x) => !x.at) : [];
  if (left.length && !await ask('Nog niet alles gedaan', html`Bij "${t.name}" ${left.length === 1 ? 'staat nog 1 deeltaak' : `staan nog ${left.length} deeltaken`} open:<br>${left.map((x) => html`<br>${x.name}`)}`, 'Toch afvinken', 'Nog niet')) return;
  push({ type: 'complete', task_id: id, due, status, task_name: t.name, deadline: t.deadline }, ...seenOps(id, due));
  clearPush(id, due);
  toast(`${all ? 'Alle deeltaken gedaan, taak afgevinkt' : status === 'done' ? 'Gedaan' : 'Overgeslagen'}: ${t.name}`, 'Ongedaan maken', () => push({ type: 'uncomplete', task_id: id, due }));
}
/** Eén deeltaak aan- of uitvinken. Is alles gedaan, dan wordt ook de taak zelf afgevinkt. */
function tickSub(id, due, sub) {
  const t = taskById(id); if (!t) return; const all = subsNow(t, due), x = all.find((y) => y.id === sub); if (!x) return;
  const key = { task_id: id, due: L.subDue(t, due), sub_id: sub }, main = view().completions.find((c) => c.task_id === id && c.due === due);
  if (x.at) { push({ type: 'subuntick', ...key }, ...(main?.status === 'done' ? [{ type: 'uncomplete', task_id: id, due }] : [])); return; }
  push({ type: 'subtick', ...key, task_name: t.name, sub_name: x.name });
  if (!main && all.every((y) => y.at || y.id === sub)) complete(id, due, 'done', true);
}
const seenOps = (id, due) => { const keys = alarms().filter((e) => e.task.id === id && e.due === due).flatMap((e) => e.keys); return keys.length ? [{ type: 'seen', keys }] : []; };
function snooze(id, due) {
  push({ type: 'snooze', task_id: id, due, until: new Date(now() + 10 * 60000).toISOString() }, ...seenOps(id, due)); clearPush(id, due);
  toast(`Ik herinner je om ${L.local(now() + 10 * 60000).time} opnieuw.`);
}
async function clearPush(id, due) { try { const r = await navigator.serviceWorker?.getRegistration(); for (const n of await r?.getNotifications() || []) if (n.tag === `${id}|${due}`) n.close(); } catch { /* niet ondersteund */ } }

// ---------- meldingsbalk ----------
const opened = now(); let rung = new Set(); let audio;
/** Meldingen van de laatste 3 dagen die nog niet bekeken zijn, per taak de laatste. */
function alarms() {
  const v = view(); if (!v) return [];
  const ix = L.index(v), m = new Map();
  for (const e of L.reminders(v, now() - 3 * 86400000, now(), ix)) {
    if (ix.seen.has(e.key)) continue;
    const k = `${e.task.id}|${e.due}`; m.set(k, { ...e, keys: [...(m.get(k)?.keys || []), e.key] });
  }
  return [...m.values()].sort((a, b) => b.at - a.at);
}
addEventListener('pointerdown', () => { try { audio ||= new AudioContext(); if (audio.state !== 'running') audio.resume(); } catch { /* geen geluid */ } }, true);
function beep() {
  if (store.get('sound', true) === false || !audio || audio.state !== 'running') return;
  [0, 0.25, 0.5, 1.1, 1.35, 1.6].forEach((s, i) => {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + s; o.frequency.value = [660, 880, 1040][i % 3]; o.connect(g).connect(audio.destination);
    g.gain.setValueAtTime(0.001, t); g.gain.exponentialRampToValueAtTime(0.35, t + 0.02); g.gain.exponentialRampToValueAtTime(0.001, t + 0.22); o.start(t); o.stop(t + 0.24);
  });
}
function checkAlarms() {
  let ring = false;
  for (const e of alarms()) { if (rung.has(e.key)) continue; rung.add(e.key); if (e.at > opened - 90000) ring = true; }
  if (ring) beep();
}
function alarmBar() {
  const a = alarms(); if (!a.length) return '';
  const missed = (e) => e.at <= opened - 90000 || now() - e.at > 5 * 60000;
  return html`<section class="alarm" role="alert"><div>${a.slice(0, 3).map((e) => html`<div class="one">
    <strong>${missed(e) ? 'GEMISTE MELDING' : 'MELDING'}: ${e.task.name}</strong>
    <p>${L.eventText(e, now()).body}. Melding van ${L.local(e.at).date === L.today(now()) ? '' : `${L.shortDate(L.local(e.at).date)} `}${L.local(e.at).time}.</p>
    <div class="row"><button class="pri" data-a="done" data-id="${e.task.id}" data-due="${e.due}">Gedaan</button>
    <button data-a="snooze" data-id="${e.task.id}" data-due="${e.due}">Herinner me over 10 min</button>
    <button data-a="seen" data-id="${e.task.id}" data-due="${e.due}">Sluiten</button></div></div>`)}
    ${a.length > 3 && html`<p>En nog ${plural(a.length - 3, 'melding', 'meldingen')}.</p>`}
    ${a.length > 1 && html`<div class="row one"><button data-a="seen-all">Alles sluiten</button></div>`}
    ${store.get('sound', true) !== false && audio?.state !== 'running' && html`<p class="small one">Geluid staat nog uit: klik één keer ergens op de pagina.</p>`}
  </div></section>`;
}

// ---------- schermen ----------
const STATUS = { late: 'TE LAAT', open: 'NOG TE DOEN', done: 'GEDAAN', skipped: 'OVERGESLAGEN', off: 'VRIJE DAG' };
const check = html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l5 5 9-11" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const stamp = (iso) => { const l = L.local(Date.parse(iso)); return `${L.shortDate(l.date)} om ${l.time}`; };
/** Het lijstje deeltaken onder een taak, dat je kunt open- en dichtklappen. */
function subList(o, fin) {
  const n = o.subs?.length || 0, done = n && o.subs.filter((x) => x.at).length; if (!n || (fin && !done)) return '';
  const open = ui.subs.get(o.key) ?? (ui.view === 'vandaag' && !fin);
  return html`<div class="subs"><button class="sm" data-a="subs" data-id="${o.task.id}" data-due="${o.due}" data-on="${open ? '' : '1'}" aria-expanded="${open}">${done} van ${n} deeltaken gedaan (${open ? 'verbergen' : 'tonen'})</button>
    ${done === n && !fin && html`<p class="small">Alle deeltaken zijn gedaan. Vink nu de taak zelf af.</p>`}
    ${open && html`${o.subs.map((x) => html`<button class="sub" role="checkbox" aria-checked="${!!x.at}" data-a="sub" data-id="${o.task.id}" data-due="${o.due}" data-sub="${x.id}"><span class="box">${x.at && check}</span><span><span class="sn">${x.name}</span><span class="soft small">${x.at ? `Gedaan op ${stamp(x.at)}` : 'Nog te doen'}</span></span></button>`)}
      <button class="sm" data-a="edit" data-id="${o.task.id}">Deeltaken wijzigen</button>`}</div>`;
}
function item(o, { date = false, skip = false } = {}) {
  const t = o.task, fin = o.status === 'done' || o.status === 'skipped';
  const when = fin ? stamp(o.completion.done_at) : '';
  return html`<li class="item ${o.status}"><button class="tick" role="checkbox" aria-checked="${fin}" aria-label="${fin ? 'Ongedaan maken' : 'Afvinken'}: ${t.name}" data-a="${fin ? 'undo' : 'done'}" data-id="${t.id}" data-due="${o.due}">${fin && check}</button>
    <div class="txt"><div class="name">${t.name}</div>
    <div class="meta"><span class="tag ${o.status}">${STATUS[o.status]}</span><span>${date && `${L.shortDate(o.due)} `}voor ${t.deadline}</span>
    ${fin ? html`<span class="soft">${when}</span>` : o.status !== 'off' && html`<span class="left">${L.remaining(o.at, now())}</span>`}</div>
    ${t.note && html`<div class="soft small">${t.note}</div>`}
    ${subList(o, fin)}
    ${skip && html`<div class="row"><button data-a="skip" data-id="${t.id}" data-due="${o.due}" class="sm">Overslaan</button></div>`}</div></li>`;
}
const list = (os, opt) => html`<ul class="list">${os.map((o) => item(o, opt))}</ul>`;
const isOff = (d) => view().days_off.some((x) => x.day === d);
const offBtn = (d) => html`<button class="sm" data-a="off" data-day="${d}" data-on="${isOff(d) ? '' : '1'}">${isOff(d) ? 'Geen vrije dag meer' : 'Vrije dag'}</button>`;

const views = {
  vandaag() {
    const v = view(), t = now(), d = L.today(t), ix = L.index(v), os = L.occurrences(v, d, d, t, ix), before = L.lateBefore(v, d, t, ix);
    const late = os.filter((o) => o.status === 'late'), open = os.filter((o) => o.status === 'open'), fin = os.filter((o) => ['done', 'skipped'].includes(o.status)), off = os.filter((o) => o.status === 'off');
    const soon = L.upcomingMonthly(v, d, t, ix), going = L.ongoing(v, d, t, ix); let next = null;
    if (!open.length && !late.length) for (let i = 1; i < 32 && !next; i++) { const n = L.occurrences(v, L.addDays(d, i), L.addDays(d, i), t, ix).filter((o) => o.status === 'open'); if (n.length) next = [L.addDays(d, i), n.length]; }
    return html`<div class="row between"><div><h1>${L.longDate(d)}</h1><p class="soft">${os.length ? `${fin.length} van ${os.length} gedaan` : 'Geen taken vandaag'}</p></div>${offBtn(d)}</div>
      ${isOff(d) && html`<p class="card"><span class="tag off">VRIJE DAG</span> Taken van vandaag tellen niet als te laat en je krijgt vandaag geen meldingen.</p>`}
      ${(before.length > 0 || late.length > 0) && html`<h2 class="warn">TE LAAT (${before.length + late.length})</h2>${list(before, { date: true, skip: true })}${before.length > 0 && html`<p></p>`}${list(late)}
        ${before.length > 2 && html`<p></p><button data-a="skip-old">Alles van vorige dagen overslaan</button>`}`}
      ${open.length > 0 && html`<h2>Nog te doen</h2>${list(open)}`}
      ${off.length > 0 && html`<h2>Taken van je vrije dag</h2>${list(off)}`}
      ${next && html`<p class="card">Niets meer te doen vandaag. Volgende: ${L.longDate(next[0])}, ${plural(next[1], 'taak', 'taken')}.</p>`}
      ${going.length > 0 && html`<h2>Hier kun je al aan werken</h2>${list(going, { date: true })}`}
      ${soon.length > 0 && html`<h2>Maanddeadline die eraan komt</h2>${list(soon, { date: true })}`}
      ${fin.length > 0 && html`<h2>Afgewerkt</h2>${list(fin)}`}
      ${!v.tasks.length && html`<p class="card">Je hebt nog geen taken. Voeg er een toe bij <a href="#taken">Taken</a>.</p>`}`;
  },
  week() {
    const t = now(), d = L.today(t), a = ui.week || L.monday(d), v = view(), ix = L.index(v), os = L.occurrences(v, a, L.addDays(a, 6), t, ix);
    return html`<h1>Week van ${+a.slice(8)} ${L.MAANDEN[+a.slice(5, 7) - 1]} ${a.slice(0, 4)}</h1><p></p>
      <div class="row three"><button data-a="week" data-n="-7">Vorige</button><button data-a="week" data-n="0">Deze week</button><button data-a="week" data-n="7">Volgende</button></div><p></p>
      <div class="week">${[0, 1, 2, 3, 4, 5, 6].map((i) => { const x = L.addDays(a, i), l = os.filter((o) => o.due === x); return html`<section class="day ${x === d && 'now'}"><h3 class="cap">${L.DAGEN[i]} ${+x.slice(8)} ${L.MAANDEN_KORT[+x.slice(5, 7) - 1]}</h3>
        ${x === d && html`<span class="tag on">VANDAAG</span> `}${isOff(x) && html`<span class="tag off">VRIJE DAG</span>`}
        ${l.length ? list(l) : html`<p class="soft">Geen taken</p>`}<p></p>${offBtn(x)}</section>`; })}</div>`;
  },
  maand() {
    const t = now(), d = L.today(t), m = ui.month || d.slice(0, 7), [y, mm] = m.split('-').map(Number), v = view(), ix = L.index(v);
    const first = `${m}-01`, last = `${m}-${L.lastOfMonth(y, mm)}`, all = L.occurrences(v, first, last, t, ix), ms = all.filter((o) => o.task.kind === 'monthly' || o.task.kind === 'once');
    const start = L.monday(first), sel = ui.sel?.startsWith(m) ? ui.sel : null, weeks = Math.ceil((L.diffDays(start, last) + 1) / 7);
    return html`<h1>${L.MAANDEN[mm - 1]} ${y}</h1><p></p>
      <div class="row three"><button data-a="month" data-n="-1">Vorige</button><button data-a="month" data-n="0">Deze maand</button><button data-a="month" data-n="1">Volgende</button></div>
      <div class="cal">${L.DAGEN_KORT.map((x) => html`<div class="hd">${x}</div>`)}${Array.from({ length: weeks * 7 }, (_, i) => { const x = L.addDays(start, i); if (x.slice(0, 7) !== m) return html`<div class="out"></div>`;
        const l = ms.filter((o) => o.due === x); return html`<button data-a="sel" data-day="${x}" aria-pressed="${sel === x}" aria-label="${L.longDate(x)}${l.length ? `, ${l.map((o) => `${o.task.name}, ${STATUS[o.status]}`).join('; ')}` : ''}" class="${x === d && 'now'} ${sel === x && 'sel'}"><b>${+x.slice(8)}</b>${isOff(x) && html`<span>vrij</span>`}
          ${l.map((o) => html`<span class="m ${o.status === 'late' && 'late'}"><span class="long">${o.task.name}<br>${o.task.deadline}, ${STATUS[o.status].toLowerCase()}</span><span class="short">${o.task.deadline}</span></span>`)}</button>`; })}</div>
      ${sel && html`<h2 class="cap">${L.longDate(sel)}</h2>${all.some((o) => o.due === sel) ? list(all.filter((o) => o.due === sel)) : html`<p class="soft">Geen taken op deze dag</p>`}<p></p>${offBtn(sel)}`}
      <h2>Maandtaken en eenmalige taken in ${L.MAANDEN[mm - 1]}</h2>${ms.length ? list(ms, { date: true }) : html`<p class="soft">Geen</p>`}`;
  },
  taken() {
    const v = view(), g = [['daily', 'Dagelijks'], ['weekly', 'Wekelijks'], ['monthly', 'Maandelijks'], ['once', 'Eenmalig']];
    return html`<div class="row between"><h1>Taken beheren</h1><button class="pri" data-a="new">Taak toevoegen</button></div>
      ${g.map(([k, n]) => { const ts = v.tasks.filter((t) => t.kind === k).sort((a, b) => (a.once_date || '').localeCompare(b.once_date || '') || Math.min(...a.weekdays, 9) - Math.min(...b.weekdays, 9) || a.deadline.localeCompare(b.deadline)); return ts.length > 0 && html`<h2>${n}</h2>${ts.map((t) => html`<article class="card"><h3>${t.name}</h3>
        ${t.paused && html`<span class="tag">GEPAUZEERD</span>`}<p>${L.describe(t)}, voor ${t.deadline}</p>${t.note && html`<p class="soft">${t.note}</p>`}
        ${t.subtasks?.length > 0 && html`<p>${plural(t.subtasks.length, 'deeltaak', 'deeltaken')}: ${t.subtasks.map((x) => x.name).join(', ')}</p>`}<p class="small soft">${L.describeReminders(t, v.settings)}</p>
        <div class="row"><button data-a="edit" data-id="${t.id}">Wijzigen</button><button data-a="pause" data-id="${t.id}">${t.paused ? 'Hervatten' : 'Pauzeren'}</button><button class="danger" data-a="del" data-id="${t.id}">Verwijderen</button></div></article>`)}`; })}`;
  },
  meer() {
    const v = view(), s = v.settings, d = L.today(now()), me = v.devices.find((x) => x.id === deviceId), on = pushOn && me?.push_on;
    const off = v.days_off.map((x) => x.day).filter((x) => x >= d).sort(), hist = [...v.completions, ...(v.subticks || []).map((x) => ({ ...x, status: 'done' }))].sort((a, b) => b.done_at.localeCompare(a.done_at)); let prev = '';
    return html`<h1>Meer</h1>
      <h2>Meldingen op dit toestel</h2><div class="card"><p><span class="tag ${on ? 'on' : 'late'}">MELDINGEN ${on ? 'AAN' : 'UIT'}</span></p>${pushHelp(on)}
        <div class="row">${!on && pushCan() && html`<button class="pri" data-a="push-on">Meldingen aanzetten</button>`}<button data-a="test" ${on ? '' : new Raw('disabled')}>Testmelding</button>${on && html`<button data-a="push-off">Uitzetten</button>`}</div>
        <label class="row"><input type="checkbox" data-c="sound" ${store.get('sound', true) !== false ? new Raw('checked') : ''}>Geluid bij de meldingsbalk als de tool open is</label></div>
      <h2>Mijn toestellen</h2><div class="card">${v.devices.length ? html`<table>${v.devices.map((x) => html`<tr><td><strong>${x.name}</strong>${x.id === deviceId && ' (dit toestel)'}<br><span class="soft small">Laatst gezien ${L.shortDate(L.local(Date.parse(x.last_seen)).date)} ${L.local(Date.parse(x.last_seen)).time}${x.last_error && html`<br>${x.last_error}`}</span></td><td><span class="tag ${x.push_on ? 'on' : 'late'}">${x.push_on ? 'AAN' : 'UIT'}</span></td><td><button data-a="${x.id === deviceId ? 'dev-name' : 'dev-del'}" data-id="${x.id}">${x.id === deviceId ? 'Naam' : 'Verwijder'}</button></td></tr>`)}</table>` : 'Nog geen toestellen.'}</div>
      <h2>Instellingen</h2><div class="card"><label class="row"><input type="checkbox" data-c="morning_on" ${s.morning_on ? new Raw('checked') : ''}>Ochtendoverzicht sturen</label>
        <div class="grid2"><label>Uur van het ochtendoverzicht<input type="time" id="s1" data-c="morning_at" value="${s.morning_at}"></label><label>Herhalen om de … minuten<input type="number" id="s2" min="5" max="240" inputmode="numeric" data-c="repeat_minutes" value="${s.repeat_minutes}"></label><label>Stop met herhalen om<input type="time" id="s3" data-c="repeat_until" value="${s.repeat_until}"></label></div>
        <p></p><p class="small soft">Herhalen geldt voor taken waarbij "Blijven herhalen tot ik afvink" aan staat. Het stopt ten vroegste een uur na de deadline.</p></div>
      <h2>Vrije dagen</h2><div class="card">${off.length ? html`<table>${off.map((x) => html`<tr><td class="cap">${L.longDate(x)} ${x.slice(0, 4)}</td><td><button data-a="off" data-day="${x}" data-on="">Verwijder</button></td></tr>`)}</table>` : html`<p class="soft">Geen vrije dagen gepland.</p>`}<div class="row"><button data-a="off-add">Vrije dagen toevoegen</button></div></div>
      <h2>Agenda</h2><div class="card"><p>Reserveoplossing: een agendabestand (.ics) met al je terugkerende taken en alarmen.</p><p><strong>Let op: agendameldingen blijven komen, ook als je een taak al hebt afgevinkt.</strong></p><p class="small soft">Wijzig je later een taak, exporteer dan opnieuw en verwijder eerst de oude afspraken. Taken met "vrijdag ervoor" staan er voor 2 jaar in. Sommige agenda's, zoals Outlook, nemen per afspraak maar één alarm over.</p><div class="row"><button data-a="ics">Exporteer naar agenda</button></div></div>
      <h2>Back-up</h2><div class="card"><p>Bewaar een kopie van je taken, vinkjes, vrije dagen en instellingen.</p><div class="row"><button data-a="backup">Back-up downloaden</button><button data-a="restore">Back-up terugzetten</button></div><input type="file" id="file" accept=".json,application/json" hidden></div>
      <h2>Geschiedenis</h2><div class="card">${hist.length ? html`<table>${hist.slice(0, ui.hist || 40).map((c) => { const l = L.local(Date.parse(c.done_at)), h = l.date !== prev && html`<tr><td colspan="2"><strong class="cap">${L.longDate(l.date)} ${l.date.slice(0, 4)}</strong></td></tr>`; prev = l.date; return html`${h}<tr><td>${c.sub_id ? html`${c.sub_name}<br><span class="soft small">Deeltaak van ${c.task_name}</span>` : html`${c.task_name}<br><span class="soft small">Deadline ${L.shortDate(c.due)}${c.deadline && ` ${c.deadline}`}</span>`}</td><td>${STATUS[c.status]}<br><span class="small">om ${l.time}</span></td></tr>`; })}</table>` : html`<p class="soft">Nog niets afgevinkt.</p>`}<div class="row"><button data-a="hist">Ouder tonen</button></div></div>
      <h2>Account</h2><div class="card"><div class="row"><button data-a="pw">Wachtwoord wijzigen</button><button data-a="logout">Uitloggen op dit toestel</button></div></div>`;
  },
};

function render() {
  const app = $('#app');
  if (recovering) return;
  if (!loggedIn) {
    if ($('#login')) return;
    app.innerHTML = html`<form class="login" id="login"><h1>Werkplanner</h1><p class="soft">Log in om je taken te zien.</p><div class="field"><label for="em">E-mailadres</label><input id="em" type="email" autocomplete="username" required></div>
      <div class="field"><label for="pw">Wachtwoord</label><input id="pw" type="password" autocomplete="current-password" required></div><p class="warn" id="err" role="alert"></p><button class="pri">Inloggen</button> <button type="button" data-a="forgot">Wachtwoord vergeten</button></form>`; return;
  }
  if (!view()) { app.innerHTML = html`<p class="boot">${online ? 'Je gegevens worden opgehaald…' : 'GEEN INTERNET. Je gegevens verschijnen zodra de verbinding terug is.'}</p>`; return; }
  if (!$('#main')) app.innerHTML = '<div class="top"></div><div id="net"></div><div id="alarm"></div><nav id="nav" aria-label="Schermen"></nav><main id="main"></main>';
  const put = (el, h) => { h = String(h); if (el._h === h) return; el._h = h; const f = document.activeElement, k = el.contains(f) ? [f.id, f.dataset.a, f.dataset.id, f.dataset.due, f.dataset.day, f.dataset.n, f.dataset.sub] : null; el.innerHTML = h;
    if (k) [...el.querySelectorAll('button,input,a')].find((x) => same([x.id, x.dataset.a, x.dataset.id, x.dataset.due, x.dataset.day, x.dataset.n, x.dataset.sub], k))?.focus({ preventScroll: true }); };
  const n = unsent().length, stuck = n && (!online || now() - unsent()[0].at > 4000);
  put($('#net'), stuck ? html`<div class="net" role="alert">NIET OPGESLAGEN: ${plural(n, 'wijziging wacht', 'wijzigingen wachten')} op verbinding. Ze worden vanzelf opgeslagen.</div>`
    : !online ? html`<div class="net" role="alert">GEEN INTERNET. Nieuwe wijzigingen zijn NIET OPGESLAGEN tot de verbinding terug is.</div>`
      : html`<p class="saved">${n ? 'Bezig met opslaan…' : lastSync ? `Alles opgeslagen, bijgewerkt om ${L.local(lastSync).time}` : 'Bezig met ophalen…'}</p>`);
  put($('#alarm'), alarmBar());
  put($('#nav'), html`${Object.keys(views).map((k) => html`<a href="#${k}" ${ui.view === k ? new Raw('aria-current="page"') : ''}>${k[0].toUpperCase() + k.slice(1)}</a>`)}`);
  const main = $('#main'), f = document.activeElement;
  if (!(main.contains(f) && f.matches('input:not([type=checkbox])'))) { main.className = ['week', 'maand'].includes(ui.view) ? 'wide' : ''; put(main, views[ui.view]()); }
  document.title = `${alarms().length ? `(${alarms().length}) ` : ''}Werkplanner`;
}

// ---------- vensters ----------
const dlg = $('#dlg');
function dialog(content, { small = false } = {}) { if (dlg.open) dlg.close(); dlg.className = small ? 'small' : ''; dlg.innerHTML = html`${content}`; dlg.showModal(); dlg.scrollTop = 0; }
const ask = (title, text, yes, no = 'Annuleren', danger = false) => new Promise((ok) => {
  dialog(html`<h2>${title}</h2><p>${text}</p><div class="acts"><button id="y" class="${danger ? 'danger' : 'pri'}">${yes}</button>${no && html`<button id="n">${no}</button>`}</div>`, { small: true });
  let r = false; $('#y').onclick = () => { r = true; dlg.close(); }; if (no) $('#n').onclick = () => dlg.close(); dlg.addEventListener('close', () => ok(r), { once: true });
});
let toastT;
function toast(text, label, fn) {
  $('#toast').innerHTML = html`<div><span>${text}</span>${label && html`<button>${label}</button>`}</div>`; if (label) $('#toast button').onclick = () => { fn(); $('#toast').innerHTML = ''; };
  clearTimeout(toastT); toastT = setTimeout(() => { $('#toast').innerHTML = ''; }, 7000);
}

const subRow = (x) => html`<div class="subrow"><input class="sn" maxlength="80" aria-label="Naam van de deeltaak" data-id="${x.id || uuid()}" value="${x.name || ''}"><button type="button" class="sx">Verwijder</button></div>`;
const remRow = (r) => html`<div class="rem"><strong>Wanneer?</strong><input type="number" min="0" max="999" inputmode="numeric" class="rn" aria-label="Hoeveel minuten, uren of dagen vooraf" value="${r.n}" required><select class="ru" aria-label="Eenheid"><option value="min" ${r.unit === 'min' ? new Raw('selected') : ''}>minuten vooraf</option><option value="hour" ${r.unit === 'hour' ? new Raw('selected') : ''}>uren vooraf</option><option value="day" ${r.unit === 'day' ? new Raw('selected') : ''}>dagen vooraf</option></select>
  <label class="at" ${r.unit === 'day' ? '' : new Raw('hidden')}>om <input type="time" class="ra" aria-label="Uur van de melding" value="${r.at || '09:00'}"></label><button type="button" class="rx">Deze melding verwijderen</button></div>`;
function taskForm(t) {
  const isNew = !t, d = L.today(now()), orig = t ? { ...t, subtasks: t.subtasks || [] } : { name: '', note: '', subtasks: [], kind: 'daily', weekdays: [2, 3, 4, 5], month_day: null, shift_friday: false, once_date: null, deadline: '15:00', reminders: [{ n: 15, unit: 'min' }], repeat: false, active_from: d };
  const chk = (b) => (b ? new Raw('checked') : ''), K = [['daily', 'Dagelijks'], ['weekly', 'Wekelijks'], ['monthly', 'Maandelijks'], ['once', 'Eenmalig']];
  dialog(html`<form id="tf"><h2>${isNew ? 'Taak toevoegen' : 'Taak wijzigen'}</h2>
    <div class="field"><label for="f-name">Naam</label><input id="f-name" maxlength="120" required value="${orig.name}"></div>
    <div class="field"><label for="f-note">Korte notitie (mag leeg blijven)</label><textarea id="f-note" rows="2" maxlength="1000" aria-describedby="f-w">${orig.note}</textarea><span class="warn" id="f-w">Zet hier geen klantgegevens in.</span></div>
    <div class="field"><label>Deeltaken (mag leeg blijven)</label><p class="small soft">Een lijstje dat je apart kunt afvinken, bijvoorbeeld één regel per gesprek. Gebruik liefst alleen een voornaam of initialen, en geen gezondheidsgegevens.</p><div id="f-sub">${orig.subtasks.map(subRow)}</div><button type="button" id="f-sadd">Deeltaak toevoegen</button></div>
    <div class="field"><label for="f-kind">Herhaling</label><select id="f-kind">${K.map(([k, n]) => html`<option value="${k}" ${orig.kind === k ? new Raw('selected') : ''}>${n}</option>`)}</select></div>
    <div class="field" id="p-days"><label>Op welke dagen?</label><div class="days">${L.DAGEN.map((n, i) => html`<label class="row"><input type="checkbox" class="wd" value="${i + 1}" ${chk(orig.weekdays.includes(i + 1))}>${n}</label>`)}</div></div>
    <div class="field" id="p-month"><label class="row"><input type="radio" name="md" value="last" ${chk(!orig.month_day)}>Laatste dag van de maand</label><label class="row"><input type="radio" name="md" value="day" ${chk(orig.month_day)}>Vaste datum</label><label id="p-md">Dag van de maand (1 tot 31)<input type="number" id="f-md" min="1" max="31" inputmode="numeric" value="${orig.month_day || 1}"></label>
      <label class="row"><input type="checkbox" id="f-fri" ${chk(orig.shift_friday)}>Valt die dag op zaterdag, zondag of maandag, neem dan de vrijdag ervoor</label></div>
    <div class="field" id="p-once"><label for="f-date">Datum</label><input type="date" id="f-date" value="${orig.once_date || d}"></div>
    <div class="field"><label for="f-dl">Klaar voor (uur)</label><input type="time" id="f-dl" required value="${orig.deadline}"></div>
    <div class="field"><label>Meldingen</label><p class="small" id="f-sum" aria-live="polite"></p><div id="f-rem">${orig.reminders.map(remRow)}</div><button type="button" id="f-add">Nog een melding toevoegen</button></div>
    <div class="field"><label class="row"><input type="checkbox" id="f-rep" ${chk(orig.repeat)}>Blijven herhalen tot ik afvink</label></div>
    <div class="field" id="p-from"><label for="f-from">Telt mee vanaf</label><input type="date" id="f-from" value="${orig.active_from}"></div>
    <p class="warn" id="f-err" role="alert"></p><div class="acts"><button class="pri">Opslaan</button><button type="button" id="f-no">Annuleren</button></div></form>`);
  let touched = false; const f = $('#tf'), kind = $('#f-kind'), show = () => { const k = kind.value; $('#p-days').hidden = k !== 'daily' && k !== 'weekly'; $('#p-month').hidden = k !== 'monthly'; $('#p-once').hidden = k !== 'once'; $('#p-from').hidden = k === 'once'; $('#p-md').hidden = $('[name=md]:checked').value === 'last'; };
  const rems = () => [...f.querySelectorAll('.rem')].map((r) => { const unit = $('.ru', r).value, o = { n: +$('.rn', r).value, unit }; if (unit === 'day') o.at = $('.ra', r).value || '09:00'; return o; });
  const sum = () => { $('#f-sum').textContent = L.describeReminders({ reminders: rems(), repeat: $('#f-rep').checked, deadline: $('#f-dl').value }, view().settings); };
  const addSub = (name = '', after = null) => { if ($('#f-sub').children.length >= 60) return null; const h = String(subRow({ name })); if (after) after.insertAdjacentHTML('afterend', h); else $('#f-sub').insertAdjacentHTML('beforeend', h); return after ? after.nextElementSibling : $('#f-sub').lastElementChild; };
  $('#f-sadd').onclick = () => { const r = addSub(); if (r) $('.sn', r).focus(); else $('#f-err').textContent = 'Een taak kan hoogstens 60 deeltaken hebben.'; };
  f.onkeydown = (e) => { if (e.key === 'Enter' && e.target.matches('.sn')) { e.preventDefault(); const r = e.target.value.trim() && addSub('', e.target.parentNode); if (r) $('.sn', r).focus(); } };
  f.onpaste = (e) => { // een geplakt lijstje wordt één deeltaak per regel
    if (!e.target.matches('.sn')) return; const l = e.clipboardData.getData('text').split(/\r?\n/).map((x) => x.trim().slice(0, 80)).filter(Boolean); if (l.length < 2) return;
    e.preventDefault(); let r = e.target.parentNode; if (!e.target.value.trim()) e.target.value = l.shift(); for (const x of l) r = addSub(x, r) || r;
  };
  f.oninput = sum; show(); sum(); f.onchange = (e) => { show(); sum(); if (e.target.id === 'f-from') touched = true; if (e.target.matches('.ru')) $('.at', e.target.parentNode).hidden = e.target.value !== 'day'; };
  f.onclick = (e) => { if (e.target.matches('.rx,.sx')) { e.target.parentNode.remove(); sum(); } };
  $('#f-add').onclick = () => { if ($('#f-rem').children.length < 10) $('#f-rem').insertAdjacentHTML('beforeend', remRow({ n: 15, unit: 'min' })); sum(); }; $('#f-no').onclick = () => dlg.close();
  f.onsubmit = (e) => {
    e.preventDefault(); const k = kind.value, wd = [...f.querySelectorAll('.wd:checked')].map((x) => +x.value), week = k === 'daily' || k === 'weekly', fail = (m) => { $('#f-err').textContent = m; };
    const n = { name: $('#f-name').value.trim(), note: $('#f-note').value.trim(), kind: k, weekdays: week ? wd : [], month_day: k === 'monthly' && $('[name=md]:checked').value === 'day' ? +$('#f-md').value : null, shift_friday: k === 'monthly' && $('#f-fri').checked, once_date: k === 'once' ? $('#f-date').value : null, deadline: $('#f-dl').value,
      reminders: rems(), subtasks: [...f.querySelectorAll('.sn')].map((x) => ({ id: x.dataset.id, name: x.value.trim() })).filter((x) => x.name), repeat: $('#f-rep').checked, active_from: $('#f-from').value || d };
    if (!n.name) return fail('Vul een naam in.'); if (week && !wd.length) return fail('Kies minstens één dag.'); if (k === 'once' && !n.once_date) return fail('Kies een datum.'); if (k === 'monthly' && n.month_day !== null && !(n.month_day >= 1 && n.month_day <= 31)) return fail('Kies een dag van 1 tot 31.'); if (!n.deadline) return fail('Vul een uur in.');
    // Een nieuw schema telt pas vanaf nu, zodat het verleden niet plots "te laat" wordt.
    const sched = ['kind', 'weekdays', 'month_day', 'shift_friday'].some((x) => !same(n[x], orig[x])); let msg = '';
    if (!touched && k !== 'once') { if (isNew && L.instant(d, n.deadline) <= now()) { n.active_from = L.addDays(d, 1); if (L.dueDates({ ...n, active_from: null }, d, d).length) msg = ' Het uur is vandaag al voorbij, dus de taak start vanaf morgen.'; } else if (!isNew && sched && n.active_from < d) n.active_from = d; }
    dlg.close();
    if (isNew) { push({ type: 'create_task', task: { id: uuid(), paused: false, ...n } }); toast(`Toegevoegd: ${n.name}.${msg}`); return; }
    const keys = Object.keys(n).filter((x) => !same(n[x], orig[x])); if (!keys.length) return;
    push({ type: 'update_task', task_id: t.id, patch: Object.fromEntries(keys.map((x) => [x, n[x]])), base: Object.fromEntries(keys.map((x) => [x, orig[x]])) });
    // Komt er een deeltaak bij op een eenmalige taak die al klaar was, dan staat de taak weer open.
    if (k === 'once' && n.subtasks.some((x) => !orig.subtasks.some((y) => y.id === x.id)) && view().completions.some((c) => c.task_id === t.id && c.due === n.once_date)) push({ type: 'uncomplete', task_id: t.id, due: n.once_date });
    toast(`Gewijzigd: ${n.name}`);
  };
}

const FIELD = { name: 'Naam', note: 'Notitie', subtasks: 'Deeltaken', kind: 'Herhaling', weekdays: 'Dagen', month_day: 'Dag van de maand', shift_friday: 'Vrijdag ervoor', once_date: 'Datum', deadline: 'Klaar voor', reminders: 'Meldingen', repeat: 'Blijven herhalen', paused: 'Gepauzeerd', active_from: 'Telt mee vanaf', morning_on: 'Ochtendoverzicht', morning_at: 'Uur ochtendoverzicht', repeat_minutes: 'Herhalen om de (minuten)', repeat_until: 'Stop met herhalen om' };
const human = (k, v) => (k === 'weekdays' ? v.map((x) => L.DAGEN_KORT[x - 1]).join(', ') || 'geen' : k === 'subtasks' ? (v || []).map((x) => x.name).join(', ') || 'geen' : k === 'reminders' ? v.map(L.describeReminder).join('; ') || 'geen' : k === 'kind' ? { daily: 'dagelijks', weekly: 'wekelijks', monthly: 'maandelijks', once: 'eenmalig' }[v] : v === true ? 'aan' : v === false ? 'uit' : v === null && k === 'month_day' ? 'laatste dag' : v === null || v === '' ? 'leeg' : v);
async function showConflict() {
  if (dlg.open || !conflicts.length) return; const c = conflicts.shift(), o = c.op, name = o.type === 'update_settings' ? 'Instellingen' : c.current?.name || 'Deze taak';
  const mine = c.conflict === 'deleted'
    ? await ask('Taak is verwijderd', html`"${name}" is op een ander toestel verwijderd terwijl jij ze hier wijzigde. Wil je de taak met jouw wijziging terugzetten?`, 'Taak terugzetten', 'Verwijderd laten')
    : await ask('Op twee toestellen gewijzigd', html`"${name}" is intussen ook op een ander toestel gewijzigd.<br>${Object.keys(o.patch).filter((k) => c.fields.includes(k)).map((k) => html`<br><strong>${FIELD[k]}</strong><br>Ander toestel: ${human(k, c.current[k])}<br>Dit toestel: ${human(k, o.patch[k])}<br>`)}`, 'Versie van dit toestel', 'Versie van ander toestel');
  if (mine) { const { op, sent, at, ...rest } = o; push({ ...rest, force: true }); } else { // wat niet botst, blijft wel bewaard
    const ok = c.fields ? Object.keys(o.patch).filter((k) => !c.fields.includes(k)) : [];
    if (ok.length) push({ type: o.type, task_id: o.task_id, patch: Object.fromEntries(ok.map((k) => [k, o.patch[k]])), base: Object.fromEntries(ok.map((k) => [k, o.base[k]])) });
  }
  showConflict();
}

// ---------- pushmeldingen ----------
let pushOn = false;
const pushCan = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && Notification.permission !== 'denied';
function pushHelp(on) {
  if (on) return html`<p>Dit toestel krijgt meldingen, ook als de tool gesloten is.${!iOS && ' Op een pc moet de browser wel draaien.'}</p>`;
  if (iOS && !standalone) return html`<p>Zet de tool eerst op je beginscherm: open deze pagina in Safari, tik op <strong>Deel</strong> en kies <strong>Zet op beginscherm</strong>. Open de tool daarna via het nieuwe icoon.</p>`;
  if ('Notification' in window && Notification.permission === 'denied') return html`<p>Meldingen zijn geblokkeerd. ${iOS ? 'Ga naar Instellingen > Berichtgeving > Werkplanner en zet berichtgeving aan.' : 'Klik op het slotje naast het webadres, zet Meldingen op Toestaan en laad de pagina opnieuw.'}</p>`;
  if (!pushCan()) return html`<p>Deze browser ondersteunt geen meldingen. Gebruik op je pc Edge of Chrome, op je iPhone iOS 16.4 of nieuwer.</p>`;
  return html`<p>Tik op de knop en kies daarna <strong>Sta toe</strong>.</p>`;
}
const guess = () => (iOS ? (/iPhone/.test(navigator.userAgent) ? 'iPhone' : 'iPad') : `${/Windows/.test(navigator.userAgent) ? 'Pc' : /Android/.test(navigator.userAgent) ? 'Android' : 'Computer'} (${/Edg\//.test(navigator.userAgent) ? 'Edge' : /Firefox/.test(navigator.userAgent) ? 'Firefox' : /Chrome/.test(navigator.userAgent) ? 'Chrome' : 'Safari'})`);
async function subscription() { try { const r = await navigator.serviceWorker?.getRegistration(); return Notification.permission === 'granted' ? await r?.pushManager?.getSubscription() : null; } catch { return null; } }
function deviceOp(sub, name) { const j = sub?.toJSON(), me = view()?.devices.find((x) => x.id === deviceId); return { type: 'device', id: deviceId, name: name || me?.name || guess(), push_on: !!sub, endpoint: j?.endpoint || null, p256dh: j?.keys?.p256dh || null, auth: j?.keys?.auth || null }; }
/** Houdt de lijst met toestellen juist, bijvoorbeeld als je meldingen in de iPhone-instellingen uitzet. */
async function checkDevice() {
  if (!view() || !loggedIn) return; const sub = await subscription(); pushOn = !!sub; const me = view().devices.find((x) => x.id === deviceId);
  if (!me || me.push_on !== pushOn || (sub && store.get('endpoint') !== sub.endpoint) || now() - Date.parse(me.last_seen) > 12 * 3600000) { store.set('endpoint', sub?.endpoint || null); push(deviceOp(sub)); } else render();
}
async function server(body) {
  const { data } = await sb.auth.getSession(); const r = await fetch(`${SUPABASE_URL}/functions/v1/push`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: `Bearer ${data.session?.access_token}` }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error); return j;
}
async function pushStart() {
  try {
    if (await Notification.requestPermission() !== 'granted') { render(); return toast('Je hebt geen toestemming gegeven voor meldingen.'); }
    const reg = await navigator.serviceWorker.ready, { publicKey } = await server({ action: 'key' }), key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    await (await reg.pushManager.getSubscription())?.unsubscribe(); const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    pushOn = true; store.set('endpoint', sub.endpoint); push(deviceOp(sub)); toast('Meldingen staan aan. Probeer nu de knop Testmelding.');
  } catch (e) { console.error(e); toast(`Meldingen aanzetten is niet gelukt (${e.message}). Mogelijk blokkeert je netwerk of je werkgever dit.`); }
}

// ---------- bestanden ----------
async function saveFile(name, type, text) {
  const file = new File([text], name, { type });
  if (iOS && navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function backup(prefix = 'werkplanner-backup') {
  if (unsent().length) await sync(); if (unsent().length || !online) throw new Error('Er is geen verbinding. Probeer opnieuw als alles opgeslagen is.');
  const s = await rpc('get_state', { p_from: '1900-01-01' }); await saveFile(`${prefix}-${L.today(now())}.json`, 'application/json', JSON.stringify({ app: 'werkplanner', versie: 1, gemaakt: new Date().toISOString(), tasks: s.tasks, completions: s.completions, subticks: s.subticks, days_off: s.days_off, settings: s.settings }, null, 1));
}
async function restore(file) {
  let d; try { d = JSON.parse(await file.text()); } catch { /* geen json */ } if (d?.app !== 'werkplanner' || !Array.isArray(d.tasks)) return toast('Dit bestand is geen back-up van de werkplanner.');
  if (!await ask('Back-up terugzetten?', `Deze back-up van ${L.longDate(L.local(Date.parse(d.gemaakt)).date)} bevat ${plural(d.tasks.length, 'taak', 'taken')} en ${plural(d.completions.length, 'vinkje', 'vinkjes')}. Alles wat nu in de tool staat, wordt vervangen. Er wordt eerst een kopie van je huidige gegevens gedownload.`, 'Terugzetten', 'Annuleren', true)) return;
  try { await backup('werkplanner-voor-terugzetten'); const r = await rpc('restore_backup', { data: d }); await sync(true); toast(`Teruggezet: ${plural(r.tasks, 'taak', 'taken')} en ${plural(r.completions, 'vinkje', 'vinkjes')}.`); } catch (e) { toast(`Terugzetten is niet gelukt, er is niets gewijzigd. ${e.message || 'Geen verbinding.'}`); }
}
function newPassword(first) {
  dialog(html`<form id="pf"><h2>${first ? 'Kies een nieuw wachtwoord' : 'Wachtwoord wijzigen'}</h2><div class="field"><label for="p1">Nieuw wachtwoord (minstens 12 tekens)</label><input type="password" id="p1" minlength="12" autocomplete="new-password" required></div><div class="field"><label for="p2">Nog een keer</label><input type="password" id="p2" autocomplete="new-password" required></div><p class="warn" id="p-err" role="alert"></p><div class="acts"><button class="pri">Opslaan</button><button type="button" id="p-no">Annuleren</button></div></form>`, { small: true });
  $('#p-no').onclick = () => dlg.close(); dlg.addEventListener('close', () => { recovering = false; render(); }, { once: true }); $('#pf').onsubmit = async (e) => { e.preventDefault(); if ($('#p1').value !== $('#p2').value) { $('#p-err').textContent = 'De twee wachtwoorden zijn niet gelijk.'; return; } const { error } = await sb.auth.updateUser({ password: $('#p1').value }); if (error) $('#p-err').textContent = `Niet gelukt: ${error.message}`; else { recovering = false; dlg.close(); toast('Je wachtwoord is gewijzigd.'); render(); sync(true); } };
}

// ---------- klikken ----------
const actions = {
  sub: (b) => tickSub(b.id, b.due, b.sub), subs: (b) => { ui.subs.set(L.occKey(b.id, b.due), !!b.on); render(); },
  done: (b) => complete(b.id, b.due), skip: (b) => complete(b.id, b.due, 'skipped'), undo: (b) => push({ type: 'uncomplete', task_id: b.id, due: b.due }), snooze: (b) => snooze(b.id, b.due), seen: (b) => { push(...seenOps(b.id, b.due)); clearPush(b.id, b.due); }, 'seen-all': () => push({ type: 'seen', keys: alarms().flatMap((e) => e.keys) }),
  async 'skip-old'() { const os = L.lateBefore(view(), L.today(now()), now()); if (await ask('Alles overslaan?', `${plural(os.length, 'taak', 'taken')} van vorige dagen komen als "overgeslagen" in de geschiedenis.`, 'Overslaan')) push(...os.map((o) => ({ type: 'complete', task_id: o.task.id, due: o.due, status: 'skipped', task_name: o.task.name, deadline: o.task.deadline }))); },
  async off(b) {
    const m = b.on ? L.occurrences(view(), b.day, b.day, now()).filter((o) => o.task.kind === 'monthly' && ['open', 'late'].includes(o.status)) : [];
    if (m.length && !await ask('Maanddeadline op deze dag', `Op ${L.longDate(b.day)} valt de deadline van "${m[0].task.name}". Als vrije dag telt die niet als te laat. Doe ze dus vooraf.`, 'Toch vrije dag')) return; push({ type: 'day_off', day: b.day, on: !!b.on }); toast(`${L.longDate(b.day)} is ${b.on ? 'nu' : 'geen'} ${b.on ? 'een vrije dag' : 'vrije dag meer'}.`);
  },
  'off-add'() { const d = L.today(now()); dialog(html`<form id="of"><h2>Vrije dagen toevoegen</h2><div class="field"><label for="o1">Eerste dag</label><input type="date" id="o1" required value="${d}"></div><div class="field"><label for="o2">Laatste dag</label><input type="date" id="o2" required value="${d}"></div><p class="warn" id="o-err" role="alert"></p><div class="acts"><button class="pri">Toevoegen</button><button type="button" id="o-no">Annuleren</button></div></form>`, { small: true });
    $('#o-no').onclick = () => dlg.close(); $('#o1').onchange = () => { if ($('#o2').value < $('#o1').value) $('#o2').value = $('#o1').value; }; $('#of').onsubmit = (e) => { e.preventDefault(); const a = $('#o1').value, n = L.diffDays(a, $('#o2').value); if (n < 0 || n > 60) { $('#o-err').textContent = 'Kies een periode van 1 tot 61 dagen.'; return; } dlg.close(); push(...Array.from({ length: n + 1 }, (_, i) => ({ type: 'day_off', day: L.addDays(a, i), on: true }))); }; },
  week: (b) => { ui.week = +b.n ? L.addDays(ui.week || L.monday(L.today(now())), +b.n) : null; older(ui.week); }, sel: (b) => { ui.sel = ui.sel === b.day ? null : b.day; render(); },
  month: (b) => { if (+b.n) { let [y, m] = (ui.month || L.today(now()).slice(0, 7)).split('-').map(Number); m += +b.n; if (m < 1) { y--; m = 12; } if (m > 12) { y++; m = 1; } ui.month = `${y}-${String(m).padStart(2, '0')}`; } else ui.month = null; ui.sel = null; older(ui.month && `${ui.month}-01`); },
  hist() { ui.hist = (ui.hist || 40) + 60; if (view().completions.length <= ui.hist) older(L.addDays(base.from, -180)); else render(); },
  new: () => taskForm(), edit: (b) => taskForm(taskById(b.id)), pause: (b) => { const t = taskById(b.id), p = { paused: !t.paused }, o = { paused: t.paused }, d = L.today(now()); if (t.paused && t.kind !== 'once' && t.active_from < d) { p.active_from = d; o.active_from = t.active_from; } push({ type: 'update_task', task_id: t.id, patch: p, base: o }); toast(`${t.paused ? 'Hervat' : 'Gepauzeerd'}: ${t.name}`); },
  async del(b) { const t = taskById(b.id); if (await ask('Taak verwijderen?', `"${t.name}" verdwijnt op al je toestellen. Wat je al hebt afgevinkt, blijft in de geschiedenis.`, 'Verwijderen', 'Annuleren', true)) push({ type: 'delete_task', task_id: t.id }); },
  'push-on': pushStart, async 'push-off'() { await (await subscription())?.unsubscribe(); pushOn = false; store.set('endpoint', null); push(deviceOp(null)); },
  async test() { try { await sync(); const r = await server({ action: 'test', device: deviceId }); toast(r.ok ? 'Testmelding verstuurd. Ze verschijnt binnen enkele seconden.' : `Niet gelukt: ${r.error}`); sync(true); } catch (e) { toast(`Niet gelukt: ${e.message}`); } },
  async 'dev-name'() { const me = view().devices.find((x) => x.id === deviceId); dialog(html`<form id="df"><h2>Naam van dit toestel</h2><div class="field"><label for="dn">Naam</label><input id="dn" maxlength="60" required value="${me?.name || guess()}"></div><div class="acts"><button class="pri">Opslaan</button></div></form>`, { small: true }); $('#df').onsubmit = async (e) => { e.preventDefault(); const n = $('#dn').value.trim(); dlg.close(); if (n) push(deviceOp(await subscription(), n)); }; },
  async 'dev-del'(b) { if (await ask('Toestel verwijderen?', 'Dit toestel krijgt geen meldingen meer tot je de tool er opnieuw op opent.', 'Verwijderen', 'Annuleren', true)) push({ type: 'device_remove', id: b.id }); },
  ics() { const { text, count } = makeIcs(view(), now()); saveFile('werkplanner.ics', 'text/calendar', text); toast(`Agendabestand gemaakt met ${plural(count, 'terugkerende taak', 'terugkerende taken')}.`); },
  backup: () => backup().catch((e) => toast(`Back-up niet gelukt. ${e.message || 'Geen verbinding.'}`)), restore: () => $('#file').click(), pw: () => newPassword(false),
  async logout() { const n = unsent().length; if (!await ask('Uitloggen?', n ? `Let op: ${plural(n, 'wijziging is', 'wijzigingen zijn')} NIET OPGESLAGEN en gaan verloren.` : 'Je krijgt op dit toestel geen meldingen meer tot je opnieuw inlogt.', 'Uitloggen', 'Annuleren', n > 0)) return; try { await (await subscription())?.unsubscribe(); await rpc('apply_op', { op: deviceOp(null) }); } catch { /* offline */ } loggedIn = false; await sb.auth.signOut({ scope: 'local' }).catch(() => {}); store.del('queue'); pushOn = false; signedOut(); },
  async forgot() { const email = $('#em').value.trim(); if (!email) { $('#err').textContent = 'Vul eerst je e-mailadres in.'; return; } const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname }); $('#err').textContent = error ? `Niet gelukt: ${error.message}` : 'Als dit adres klopt, krijg je een e-mail met een link om een nieuw wachtwoord te kiezen.'; },
};
function older(from) { if (from && from < fromDate()) ui.from = L.addDays(from, -7); render(); if (base && base.from > fromDate()) sync(true); }
document.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b && actions[b.dataset.a]) actions[b.dataset.a](b.dataset); });
document.addEventListener('change', (e) => {
  const k = e.target.dataset?.c, el = e.target; if (el.id === 'file') { if (el.files[0]) restore(el.files[0]); el.value = ''; return; } if (!k) return; if (k === 'sound') { store.set('sound', el.checked); return render(); }
  const val = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Math.round(+el.value) : el.value; if (val === '' || (k === 'repeat_minutes' && !(val >= 5 && val <= 240))) { toast('Vul een geldige waarde in. Minuten: 5 tot 240.'); return; }
  const cur = view().settings[k]; if (val !== cur) push({ type: 'update_settings', patch: { [k]: val }, base: { [k]: cur } });
});
document.addEventListener('focusout', () => setTimeout(render, 0));
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'login') return; e.preventDefault(); const b = $('#login .pri'); b.disabled = true; $('#err').textContent = '';
  const { data, error } = await sb.auth.signInWithPassword({ email: $('#em').value.trim(), password: $('#pw').value }); b.disabled = false;
  if (error) { $('#err').textContent = error.status === 400 ? 'E-mailadres of wachtwoord is niet juist.' : error.status === 429 ? 'Te veel pogingen. Wacht even en probeer opnieuw.' : 'Geen verbinding met de server. Probeer opnieuw.'; return; }
  if (store.get('uid') !== data.user.id) { base = null; store.del('base'); store.del('queue'); store.set('uid', data.user.id); } loggedIn = true; $('#app').innerHTML = ''; render(); await sync(true); startRealtime(); checkDevice();
});

// ---------- start ----------
function route(h = location.hash.slice(1)) {
  h = decodeURIComponent(h); if (h.startsWith('doe=')) { const [a, id, due] = h.slice(4).split('|'); history.replaceState(null, '', '#vandaag'); ui.view = 'vandaag'; const go = () => { if (a === 'done') complete(id, due); if (a === 'snooze') snooze(id, due); }; if (view()) go(); else sync(true).then(() => view() && go()); return render(); }
  if (views[h]) { if (ui.view !== h) { ui.view = h; scrollTo(0, 0); } } render();
}
addEventListener('hashchange', () => route());
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.hash) route(e.data.hash); });
sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT') signedOut(); if (ev === 'PASSWORD_RECOVERY') { recovering = true; loggedIn = true; setTimeout(() => newPassword(true)); } });
const wake = () => { if (document.visibilityState === 'visible') { sync(true); checkDevice(); } };
document.addEventListener('visibilitychange', wake); addEventListener('focus', () => sync()); addEventListener('pageshow', (e) => e.persisted && wake()); addEventListener('online', () => sync(true)); addEventListener('offline', () => { online = false; render(); });
let ticks = 0; setInterval(() => { ticks++; if (!loggedIn) return; checkAlarms(); if (unsent().length || !online) sync(); else if (now() - lastSync > (document.hidden ? 28000 : 4000)) sync(); if (ticks % 3 === 0 || alarms().length) render(); }, 5000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
route(); if (loggedIn) sync(true).then(() => { startRealtime(); checkDevice(); checkAlarms(); });
