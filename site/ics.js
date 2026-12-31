// Maakt een agendabestand (.ics) met alle terugkerende taken en alarmen.
import { dueDates, addDays, today, describe, weekday, index } from './logic.js';
const BYDAY = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const esc = (s) => String(s).replace(/[\\;,]/g, '\\$&').replace(/\r?\n/g, '\\n');
const mins = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
const stamp = (d, t) => `${d.replace(/-/g, '')}T${t.replace(':', '')}00`;
const VTZ = ['BEGIN:VTIMEZONE', 'TZID:Europe/Brussels', 'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'TZNAME:CEST', 'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'TZNAME:CET', 'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE'];

function fold(line) { // regels van hooguit 75 bytes, zoals de agendastandaard vraagt
  const enc = new TextEncoder(); let out = '', cur = '', size = 0;
  for (const ch of line) { const n = enc.encode(ch).length; if (size + n > 74) { out += `${cur}\r\n `; cur = ''; size = 1; } cur += ch; size += n; }
  return out + cur;
}
export function trigger(task, r) {
  const before = r.unit === 'day' ? r.n * 1440 + mins(task.deadline) - mins(r.at || '09:00') : r.n * (r.unit === 'hour' ? 60 : 1);
  const m = Math.abs(before), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), i = m % 60;
  const time = h || i || !d ? `T${h ? `${h}H` : ''}${i || (!h && !d) ? `${i}M` : ''}` : '';
  return `${before > 0 ? '-' : ''}P${d ? `${d}D` : ''}${time}`;
}
function rrule(t) {
  if (t.kind !== 'monthly') return `FREQ=WEEKLY;BYDAY=${[...t.weekdays].sort((a, b) => a - b).map((w) => BYDAY[w - 1]).join(',')}`;
  if (!t.month_day) return 'FREQ=MONTHLY;BYMONTHDAY=-1';
  if (t.month_day <= 28) return `FREQ=MONTHLY;BYMONTHDAY=${t.month_day}`;
  return `FREQ=MONTHLY;BYMONTHDAY=${Array.from({ length: t.month_day - 27 }, (_, i) => 28 + i).join(',')};BYSETPOS=-1`;
}
export function makeIcs(state, now) {
  const day = today(now), ix = index(state);
  const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Werkplanner//NL', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Werkplanner', ...VTZ];
  const event = (t, uid, due, extra) => {
    const end = Math.min(mins(t.deadline) + 15, 1439), e = `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
    out.push('BEGIN:VEVENT', `UID:${uid}@werkplanner`, `DTSTAMP:${new Date(now).toISOString().replace(/[-:]|\.\d+/g, '')}`,
      `DTSTART;TZID=Europe/Brussels:${stamp(due, t.deadline)}`, `DTEND;TZID=Europe/Brussels:${stamp(due, e)}`, ...extra,
      `SUMMARY:${esc(`${t.name} (voor ${t.deadline})`)}`, `DESCRIPTION:${esc([t.note, describe(t)].filter(Boolean).join('\n'))}`, 'TRANSP:TRANSPARENT');
    for (const r of t.reminders) out.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(t.name)}`, `TRIGGER:${trigger(t, r)}`, 'END:VALARM');
    out.push('END:VEVENT');
  };
  let n = 0;
  for (const t of state.tasks) {
    if (t.kind === 'once' || t.paused || t.deleted_at) continue;
    const next = dueDates(t, day, addDays(day, 730)); if (!next.length) continue; n++;
    if (t.kind === 'monthly' && t.shift_friday) { // "vrijdag ervoor" kan een agenda niet zelf uitrekenen: aparte afspraken voor 2 jaar
      for (const d of next) if (!ix.off.has(d)) event(t, `${t.id}-${d}`, d, []);
    } else {
      const skip = next.filter((d) => ix.off.has(d));
      event(t, t.id, next[0], [`RRULE:${rrule(t)}`, ...skip.map((d) => `EXDATE;TZID=Europe/Brussels:${stamp(d, t.deadline)}`)]);
    }
  }
  out.push('END:VCALENDAR');
  return { text: `${out.map(fold).join('\r\n')}\r\n`, count: n };
}
