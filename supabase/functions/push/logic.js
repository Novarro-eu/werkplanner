// Rekenregels van de werkplanner. Dit bestand wordt door de webpagina EN door de
// meldingenserver gebruikt, zodat beide altijd hetzelfde uitrekenen.
// Datums zijn teksten 'JJJJ-MM-DD', uren zijn 'UU:MM', alles in Europe/Brussels.

export const TZ = 'Europe/Brussels';
export const DAGEN = ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag', 'zondag'];
export const DAGEN_KORT = ['ma', 'di', 'wo', 'do', 'vr', 'za', 'zo'];
export const MAANDEN = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus',
  'september', 'oktober', 'november', 'december'];
export const MAANDEN_KORT = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
export const TERUGKIJKEN = 60; // zoveel dagen blijft een gemiste taak als "te laat" staan
const MIN = 60000;

// ---------- datums ----------
const pad = (n) => String(n).padStart(2, '0');
const utc = (d) => { const [y, m, x] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, x)); };
const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const addDays = (d, n) => { const x = utc(d); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
export const diffDays = (a, b) => Math.round((utc(b) - utc(a)) / 86400000);
export const weekday = (d) => utc(d).getUTCDay() || 7; // 1 = maandag ... 7 = zondag
export const lastOfMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const monday = (d) => addDays(d, 1 - weekday(d));

const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
/** Tijdstip (ms) -> datum en uur in Brussel. */
export function local(ms) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) p[type] = value;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, sec: +p.second };
}
/** Datum en uur in Brussel -> tijdstip (ms). Houdt rekening met zomer- en winteruur. */
export function instant(date, time) {
  const [h, m] = time.split(':').map(Number);
  const wall = utc(date).getTime() + (h * 60 + m) * MIN;
  const offset = (t) => {
    const l = local(t); const [lh, lm] = l.time.split(':').map(Number);
    return utc(l.date).getTime() + (lh * 60 + lm) * MIN + l.sec * 1000 - Math.floor(t / 1000) * 1000;
  };
  let t = wall - offset(wall);
  t = wall - offset(t);
  return t;
}
export const today = (now) => local(now).date;

export const longDate = (d) => `${DAGEN[weekday(d) - 1]} ${+d.slice(8)} ${MAANDEN[+d.slice(5, 7) - 1]}`;
export const shortDate = (d) => `${DAGEN_KORT[weekday(d) - 1]} ${+d.slice(8)} ${MAANDEN_KORT[+d.slice(5, 7) - 1]}`;

// ---------- op welke dagen valt een taak? ----------
/** Zaterdag, zondag en maandag worden de vrijdag ervoor. */
export function toFriday(d) {
  const back = { 6: 1, 7: 2, 1: 3 }[weekday(d)];
  return back ? addDays(d, -back) : d;
}
export function monthlyDue(task, y, m) {
  const last = lastOfMonth(y, m);
  const day = task.month_day ? Math.min(task.month_day, last) : last;
  const d = `${y}-${pad(m)}-${pad(day)}`;
  return task.shift_friday ? toFriday(d) : d;
}
/** Alle deadlinedatums van een taak tussen a en b (beide inbegrepen). */
export function dueDates(task, a, b) {
  if (task.kind === 'once') {
    return task.once_date && task.once_date >= a && task.once_date <= b ? [task.once_date] : [];
  }
  const from = task.active_from && task.active_from > a ? task.active_from : a;
  const out = [];
  if (from > b) return out;
  if (task.kind === 'monthly') {
    let y = +from.slice(0, 4), m = +from.slice(5, 7);
    // één maand verder kijken: een verschoven deadline kan in de vorige maand vallen
    const end = addDays(b, 31).slice(0, 7);
    for (; `${y}-${pad(m)}` <= end; m === 12 ? (y++, m = 1) : m++) {
      const d = monthlyDue(task, y, m);
      if (d >= from && d <= b && !out.includes(d)) out.push(d);
    }
    return out;
  }
  for (let d = from; d <= b; d = addDays(d, 1)) if ((task.weekdays || []).includes(weekday(d))) out.push(d);
  return out;
}

export const occKey = (taskId, due) => `${taskId}|${due}`;

export function index(state) {
  return {
    done: new Map(state.completions.map((c) => [occKey(c.task_id, c.due), c])),
    sub: new Map((state.subticks || []).map((x) => [`${occKey(x.task_id, x.due)}|${x.sub_id}`, x])),
    off: new Set(state.days_off.map((d) => d.day)),
    snooze: new Map(state.snoozes.map((s) => [occKey(s.task_id, s.due), Date.parse(s.until)])),
    seen: new Set(state.notices.filter((n) => n.seen_at).map((n) => n.key)),
    sent: new Set(state.notices.filter((n) => n.sent_at).map((n) => n.key)),
  };
}
// ---------- deeltaken ----------
/** Bij een eenmalige taak hangen de deelvinkjes niet aan de datum: ze blijven staan als je de deadline verschuift. */
export const subDue = (task, due) => (task.kind === 'once' ? '2000-01-01' : due);
/** De deeltaken van een taak op een bepaalde dag, met het tijdstip waarop ze zijn afgevinkt. */
export const subsOf = (task, due, ix) => (task.subtasks || []).map((s) => ({ ...s, at: ix.sub.get(`${occKey(task.id, subDue(task, due))}|${s.id}`)?.done_at || null }));

const live = (state) => state.tasks.filter((t) => !t.deleted_at && !t.paused);

/** Eén keer dat een taak gedaan moet worden, met haar status. */
function occ(task, due, ix, now) {
  const c = ix.done.get(occKey(task.id, due));
  const at = instant(due, task.deadline);
  const off = ix.off.has(due);
  const status = c ? c.status : off ? 'off' : at <= now ? 'late' : 'open';
  return { task, due, at, status, completion: c, key: occKey(task.id, due), subs: subsOf(task, due, ix) };
}
const byTime = (a, b) => a.at - b.at || a.task.name.localeCompare(b.task.name, 'nl');

/** Alle taken van a tot en met b, plus wat al is afgewerkt voor intussen gewijzigde taken. */
export function occurrences(state, a, b, now, ix = index(state)) {
  const out = [];
  for (const t of live(state)) for (const d of dueDates(t, a, b)) out.push(occ(t, d, ix, now));
  const have = new Set(out.map((o) => o.key));
  for (const c of state.completions) {
    if (c.due < a || c.due > b || have.has(occKey(c.task_id, c.due))) continue;
    const t = state.tasks.find((x) => x.id === c.task_id);
    const old = { id: c.task_id, name: c.task_name, note: '', kind: t?.kind || 'once', deadline: c.deadline || '23:59' };
    out.push(occ(old, c.due, ix, now));
  }
  return out.sort(byTime);
}
/** Open taken van vorige dagen (te laat). Eenmalige taken blijven staan tot ze gedaan zijn. */
export function lateBefore(state, day, now, ix = index(state)) {
  const out = [];
  for (const t of live(state)) {
    const from = t.kind === 'once' ? '2000-01-01' : addDays(day, -TERUGKIJKEN);
    for (const d of dueDates(t, from, addDays(day, -1))) {
      const o = occ(t, d, ix, now);
      if (o.status === 'late') out.push(o);
    }
  }
  return out.sort(byTime);
}
/** Eerstvolgende open keer van elke maandtaak, na vandaag. */
export function upcomingMonthly(state, day, now, ix = index(state)) {
  const out = [];
  for (const t of live(state).filter((x) => x.kind === 'monthly')) {
    if (dueDates(t, day, day).some((d) => occ(t, d, ix, now).status !== 'done' && occ(t, d, ix, now).status !== 'skipped')) continue; // staat al bij vandaag
    const o = dueDates(t, addDays(day, 1), addDays(day, 100)).map((d) => occ(t, d, ix, now))
      .find((x) => x.status === 'open' || x.status === 'off');
    if (o) out.push(o);
  }
  return out.sort(byTime);
}

/** Eenmalige taken met deeltaken waar je al aan kunt werken, ook al is de deadline pas later. */
export function ongoing(state, day, now, ix = index(state)) {
  return live(state).filter((t) => t.kind === 'once' && t.subtasks?.length && t.once_date > day)
    .map((t) => occ(t, t.once_date, ix, now)).filter((o) => o.status === 'open' || o.status === 'off').sort(byTime);
}

// ---------- meldingen ----------
/** Tijdstip van één melding vóór een deadline. */
export function reminderAt(task, due, r) {
  if (r.unit === 'day') return instant(addDays(due, -r.n), r.at || '09:00');
  return instant(due, task.deadline) - r.n * (r.unit === 'hour' ? 60 : 1) * MIN;
}
/** Wanneer "blijven herhalen" begint en stopt, en hoeveel meldingen dat hoogstens zijn. */
export function repeatWindow(task, due, settings) {
  const step = Math.max(5, settings.repeat_minutes || 10) * MIN, deadline = instant(due, task.deadline);
  const sameDay = (task.reminders || []).map((r) => reminderAt(task, due, r)).filter((at) => local(at).date === due);
  const start = sameDay.length ? Math.max(...sameDay) + step : deadline;
  const stop = Math.max(instant(due, settings.repeat_until || '18:00'), deadline + 60 * MIN);
  return { start, stop, step, max: Math.max(0, Math.floor((stop - start) / step) + 1) };
}
/**
 * Alle meldingen met een tijdstip in ]from, to]. Taken die gedaan zijn, gepauzeerde taken
 * en meldingen op een vrije dag zitten er niet in.
 */
export function reminders(state, from, to, ix = index(state)) {
  const out = [];
  const s = state.settings;
  const a = local(from).date, b = local(to).date;
  for (const t of live(state)) {
    const ahead = Math.max(0, ...(t.reminders || []).map((r) =>
      r.unit === 'day' ? r.n : Math.ceil((r.n * (r.unit === 'hour' ? 60 : 1)) / 1440)));
    const created = t.created_at ? Date.parse(t.created_at) : 0;
    const add = (kind, due, at) => {
      if (at <= from || at > to || at < created) return;
      if (kind !== 'snooze' && ix.off.has(local(at).date)) return;
      out.push({ kind, task: t, due, at, deadlineAt: instant(due, t.deadline), subs: subsOf(t, due, ix), key: `${kind}|${t.id}|${due}|${at}` });
    };
    for (const due of dueDates(t, addDays(a, -1), addDays(b, ahead + 1))) {
      if (ix.done.has(occKey(t.id, due))) continue;
      for (const r of t.reminders || []) {
        const at = reminderAt(t, due, r);
        // valt de deadline op een vrije dag, dan blijven alleen de meldingen van dagen ervoor over
        if (!(ix.off.has(due) && local(at).date === due)) add('reminder', due, at);
      }
      if (t.repeat && !ix.off.has(due)) {
        const { start, stop, step } = repeatWindow(t, due, s);
        const snoozed = ix.snooze.get(occKey(t.id, due)) || 0;
        for (let at = start; at <= stop; at += step) {
          if (at >= snoozed + step || !snoozed) add('repeat', due, at);
        }
      }
    }
  }
  for (const [k, until] of ix.snooze) {
    const [id, due] = k.split('|');
    const t = live(state).find((x) => x.id === id);
    if (!t || ix.done.has(k) || until <= from || until > to || ix.off.has(local(until).date)) continue;
    out.push({ kind: 'snooze', task: t, due, at: until, deadlineAt: instant(due, t.deadline), subs: subsOf(t, due, ix), key: `snooze|${id}|${due}|${until}` });
  }
  const uniq = new Map(); // twee meldingen voor dezelfde taak op hetzelfde moment: één volstaat
  for (const e of out.sort((x, y) => x.at - y.at)) {
    const k = `${e.task.id}|${e.due}|${e.at}`;
    if (!uniq.has(k)) uniq.set(k, e);
  }
  return [...uniq.values()];
}

/** "nog 2 u 10 min", "1 dag te laat" ... */
export function remaining(at, now) {
  const late = now >= at;
  const m = late ? Math.floor((now - at) / MIN) : Math.ceil((at - now) / MIN);
  const days = Math.abs(diffDays(local(now).date, local(at).date));
  let txt;
  if (m < 60) txt = `${m} min`;
  else if (days === 0 || m < 720) txt = `${Math.floor(m / 60)} u${m % 60 ? ` ${m % 60} min` : ''}`;
  else txt = days === 1 ? '1 dag' : `${days} dagen`;
  return late ? `${txt} te laat` : `nog ${txt}`;
}
export function eventText(e, now) {
  const d = local(now).date;
  const when = e.due === d ? 'vandaag' : e.due === addDays(d, 1) ? 'morgen' : longDate(e.due);
  const n = e.subs?.length || 0, open = n - (e.subs || []).filter((x) => x.at).length; // alleen aantallen, geen namen in de melding
  const left = !n ? '' : open ? `, nog ${open} van ${n} deeltaken te doen` : ', alle deeltaken zijn gedaan';
  return { title: e.task.name, body: `Voor ${when} ${e.task.deadline} (${remaining(e.deadlineAt, now)})${left}` };
}
/** In gewone taal hoeveel meldingen een taak geeft. */
export function describeReminders(task, settings) {
  const r = task.reminders || [], n = r.length;
  let txt = n ? `${n} ${n === 1 ? 'melding' : 'meldingen'}: ${r.map(describeReminder).join('; ')}.` : 'Geen melding vooraf.';
  if (task.repeat && task.deadline) {
    const due = task.once_date || '2027-01-05', w = repeatWindow(task, due, settings);
    if (w.max) txt += ` Daarna op de dag zelf om de ${w.step / MIN} minuten opnieuw, van ${local(w.start).time} tot ${local(w.stop).time}, tot je afvinkt (hoogstens ${w.max} keer).`;
  }
  return txt;
}
/** Ochtendoverzicht, of null op dagen zonder taken en op vrije dagen. */
export function morning(state, now) {
  const ix = index(state), day = today(now);
  if (ix.off.has(day)) return null;
  const todo = occurrences(state, day, day, now, ix).filter((o) => o.status === 'open' || o.status === 'late');
  if (!todo.length) return null;
  const late = lateBefore(state, day, now, ix);
  const soon = upcomingMonthly(state, day, now, ix)[0];
  const lines = todo.map((o) => `${o.task.deadline} ${o.task.name}`);
  if (late.length) lines.push(`TE LAAT: ${late.map((o) => `${o.task.name} (${shortDate(o.due)})`).join(', ')}`);
  if (soon) lines.push(`Maanddeadline: ${soon.task.name}, ${shortDate(soon.due)} ${soon.task.deadline}`);
  return { title: `Vandaag ${todo.length} ${todo.length === 1 ? 'taak' : 'taken'}${late.length ? `, ${late.length} te laat` : ''}`, body: lines.join('\n') };
}

// ---------- beschrijving in gewone taal ----------
export function describe(t) {
  if (t.kind === 'once') return `Eenmalig op ${longDate(t.once_date)} ${t.once_date.slice(0, 4)}`;
  if (t.kind === 'monthly') {
    const base = t.month_day ? `Maandelijks op dag ${t.month_day}` : 'Maandelijks op de laatste dag';
    return base + (t.shift_friday ? ' (za, zo of ma: vrijdag ervoor)' : '');
  }
  const w = [...(t.weekdays || [])].sort((a, b) => a - b);
  if (t.kind === 'weekly') return `Wekelijks op ${w.map((x) => DAGEN[x - 1]).join(', ')}`;
  if (w.length === 7) return 'Dagelijks, elke dag';
  const row = w.length > 2 && w[w.length - 1] - w[0] === w.length - 1;
  return `Dagelijks, ${row ? `${DAGEN[w[0] - 1]} tot en met ${DAGEN[w[w.length - 1] - 1]}` : w.map((x) => DAGEN_KORT[x - 1]).join(', ')}`;
}
export function describeReminder(r) {
  if (r.unit === 'day') return r.n === 0 ? `op de dag zelf om ${r.at}` : `${r.n} ${r.n === 1 ? 'dag' : 'dagen'} vooraf om ${r.at}`;
  return `${r.n} ${r.unit === 'hour' ? 'uur' : r.n === 1 ? 'minuut' : 'minuten'} vooraf`;
}

// ---------- wijzigingen die nog niet online staan toch al tonen ----------
export function applyOp(state, op) {
  const s = { ...state };
  const stamp = new Date(op.at || Date.now()).toISOString();
  switch (op.type) {
    case 'complete':
      if (!s.completions.some((c) => c.task_id === op.task_id && c.due === op.due)) {
        s.completions = [...s.completions, { task_id: op.task_id, due: op.due, status: op.status, done_at: stamp, task_name: op.task_name, deadline: op.deadline }];
      }
      break;
    case 'uncomplete': s.completions = s.completions.filter((c) => !(c.task_id === op.task_id && c.due === op.due)); break;
    case 'subtick':
      if (!(s.subticks || []).some((x) => x.task_id === op.task_id && x.due === op.due && x.sub_id === op.sub_id)) {
        s.subticks = [...(s.subticks || []), { task_id: op.task_id, due: op.due, sub_id: op.sub_id, done_at: stamp, task_name: op.task_name, sub_name: op.sub_name }];
      }
      break;
    case 'subuntick': s.subticks = (s.subticks || []).filter((x) => !(x.task_id === op.task_id && x.due === op.due && x.sub_id === op.sub_id)); break;
    case 'create_task':
      if (!s.tasks.some((t) => t.id === op.task.id)) s.tasks = [...s.tasks, { version: 1, created_at: stamp, ...op.task }];
      break;
    case 'update_task': s.tasks = s.tasks.map((t) => (t.id === op.task_id ? { ...t, ...op.patch } : t)); break;
    case 'delete_task': s.tasks = s.tasks.filter((t) => t.id !== op.task_id); break;
    case 'day_off':
      s.days_off = s.days_off.filter((d) => d.day !== op.day);
      if (op.on) s.days_off = [...s.days_off, { day: op.day }];
      break;
    case 'update_settings': s.settings = { ...s.settings, ...op.patch }; break;
    case 'snooze':
      s.snoozes = [...s.snoozes.filter((x) => !(x.task_id === op.task_id && x.due === op.due)), { task_id: op.task_id, due: op.due, until: op.until }];
      break;
    case 'seen': {
      const m = new Map(s.notices.map((n) => [n.key, n]));
      for (const k of op.keys) m.set(k, { ...(m.get(k) || { key: k }), seen_at: stamp });
      s.notices = [...m.values()];
      break;
    }
  }
  return s;
}
