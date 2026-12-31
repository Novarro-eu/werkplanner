import test from 'node:test'; import assert from 'node:assert/strict';
import * as L from '../site/logic.js'; import { state, make } from './seed.mjs';
const eq = assert.deepEqual, B = (d, t) => L.instant(d, t);
const maand = (s) => s.tasks.find((t) => t.name === 'Maandcontrole');
const names = (o) => o.map((x) => x.task.name);

test('maanddeadline: alle 12 maanden van 2027 (met de hand opgezochte kalender)', () => {
  const t = maand(state());
  eq(L.dueDates(t, '2027-01-01', '2027-12-31'), ['2027-01-29', '2027-02-26', '2027-03-31', '2027-04-30', '2027-05-28', '2027-06-30',
    '2027-07-30', '2027-08-31', '2027-09-30', '2027-10-29', '2027-11-30', '2027-12-31']);
});
test('maanddeadline 2020-2040: nooit za/zo/ma, altijd de juiste vrijdag, 12 per jaar', () => {
  const t = { ...maand(state()), active_from: null };
  for (let y = 2020; y <= 2040; y++) {
    const ds = L.dueDates(t, `${y}-01-01`, `${y}-12-31`); assert.equal(ds.length, 12);
    ds.forEach((d, i) => {
      const last = new Date(Date.UTC(y, i + 1, 0)), wd = last.getUTCDay(), back = { 6: 1, 0: 2, 1: 3 }[wd] || 0;
      last.setUTCDate(last.getUTCDate() - back); assert.equal(d, last.toISOString().slice(0, 10));
    });
  }
});
test('per dag opvragen geeft hetzelfde als per jaar', () => {
  for (const t of [...state().tasks, make({ kind: 'monthly', month_day: 1, shift_friday: true }), make({ kind: 'monthly', month_day: 31 })]) {
    const all = L.dueDates(t, '2027-01-01', '2028-12-31'), one = [];
    for (let d = '2027-01-01'; d <= '2028-12-31'; d = L.addDays(d, 1)) one.push(...L.dueDates(t, d, d));
    eq(all, one);
  }
});
test('vaste dag 31 en 29 in februari, ook in schrikkeljaar', () => {
  eq(L.dueDates(make({ kind: 'monthly', month_day: 31 }), '2027-02-01', '2027-02-28'), ['2027-02-28']);
  eq(L.dueDates(make({ kind: 'monthly', month_day: 31 }), '2028-02-01', '2028-02-29'), ['2028-02-29']);
  eq(L.dueDates(make({ kind: 'monthly', month_day: 29 }), '2027-02-01', '2027-03-31'), ['2027-02-28', '2027-03-29']);
});
test('februari 2027 en de jaarwisseling: juiste taken op de juiste dag', () => {
  const s = state(), now = B('2026-12-28', '08:00');
  const wk = {}; for (const o of L.occurrences(s, '2026-12-28', '2027-01-03', now)) (wk[o.due] ||= []).push(o.task.name);
  eq(Object.keys(wk).sort(), ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01']);
  eq(wk['2026-12-31'].sort(), ['Checklist', 'Donderdagtaak', 'Formulier', 'Maandcontrole', 'Middagtaak']);
  eq(wk['2027-01-01'].sort(), ['Checklist', 'Formulier', 'Middagtaak', 'Vrijdagtaak']);
  const feb = L.occurrences(s, '2027-02-01', '2027-02-28', now);
  assert.equal(feb.length, 16 * 3 + 4 + 4 + 4 + 1);
  assert.ok(feb.every((o) => [2, 3, 4, 5].includes(L.weekday(o.due))));
});
test('zomer- en winteruur', () => {
  assert.equal(new Date(B('2027-01-29', '15:00')).toISOString(), '2027-01-29T14:00:00.000Z');
  assert.equal(new Date(B('2027-07-30', '15:00')).toISOString(), '2027-07-30T13:00:00.000Z');
  assert.equal(new Date(B('2027-03-28', '12:00')).toISOString(), '2027-03-28T10:00:00.000Z');
  assert.equal(new Date(B('2027-10-31', '12:00')).toISOString(), '2027-10-31T11:00:00.000Z');
  for (let d = '2027-01-01'; d < '2028-01-01'; d = L.addDays(d, 1)) for (const t of ['00:00', '07:00', '11:30', '23:59'])
    eq({ ...L.local(B(d, t)), sec: 0 }, { date: d, time: t, sec: 0 });
});
test('meldingen op het gevraagde uur', () => {
  const s = state(), at = (d) => L.reminders(s, B(d, '00:00') - 1, B(d, '23:59')).map((e) => `${L.local(e.at).time} ${e.task.name}`).sort();
  eq(at('2027-01-05'), ['11:30 Middagtaak', '14:45 Dinsdagtaak', '14:45 Formulier', '15:45 Checklist']);
  eq(at('2027-01-22').filter((x) => /Maand/.test(x)), ['09:00 Maandcontrole']);
  eq(at('2027-01-27').filter((x) => /Maand/.test(x)), ['09:00 Maandcontrole']);
  eq(at('2027-01-29').filter((x) => /Maand/.test(x)), ['09:00 Maandcontrole']);
  eq(at('2027-01-09'), []); eq(at('2027-01-11'), []);
  const jaar = L.reminders(s, B('2027-01-01', '00:00'), B('2027-12-31', '23:59')).filter((e) => e.task.name === 'Maandcontrole');
  assert.equal(jaar.length, 36); assert.ok(jaar.every((e) => L.local(e.at).time === '09:00'));
});
test('per minuut kijken geeft elke melding precies één keer', () => {
  const s = state(); s.tasks[1].repeat = true; const a = B('2027-01-29', '00:00'), b = B('2027-01-30', '00:00'), got = [];
  for (let t = a; t < b; t += 60000) got.push(...L.reminders(s, t, t + 60000).map((e) => e.key));
  eq(got.sort(), L.reminders(s, a, b).map((e) => e.key).sort()); assert.equal(new Set(got).size, got.length);
});
test('afgevinkt, gepauzeerd, verwijderd of vrije dag: geen melding', () => {
  const d = '2027-01-06', q = (s) => L.reminders(s, B(d, '00:00'), B(d, '23:59')).map((e) => e.task.name);
  const s = state(), t = s.tasks[0]; assert.ok(q(s).includes('Middagtaak'));
  assert.ok(!q({ ...s, completions: [{ task_id: t.id, due: d, status: 'done', task_name: t.name }] }).includes('Middagtaak'));
  assert.ok(!q({ ...s, tasks: s.tasks.map((x) => ({ ...x, paused: x.id === t.id })) }).includes('Middagtaak'));
  assert.ok(!q({ ...s, tasks: s.tasks.map((x) => ({ ...x, deleted_at: x.id === t.id ? 'x' : null })) }).includes('Middagtaak'));
  eq(q({ ...s, days_off: [{ day: d }] }), []); assert.equal(L.morning({ ...s, days_off: [{ day: d }] }, B(d, '07:00')), null);
});
test('vrije dag telt niet als te laat, gemiste dag wel, en komt terug', () => {
  const s = state({ tasks: [make({ name: 'X', kind: 'daily', weekdays: [2, 3, 4, 5], active_from: '2027-01-05' })] }), id = s.tasks[0].id;
  const now = B('2027-01-07', '10:00');
  eq(L.lateBefore(s, '2027-01-07', now).map((o) => o.due), ['2027-01-05', '2027-01-06']);
  eq(L.lateBefore({ ...s, days_off: [{ day: '2027-01-05' }] }, '2027-01-07', now).map((o) => o.due), ['2027-01-06']);
  const done = { ...s, completions: [{ task_id: id, due: '2027-01-07', status: 'done', task_name: 'X' }] };
  assert.equal(L.occurrences(done, '2027-01-07', '2027-01-07', now)[0].status, 'done');
  assert.equal(L.occurrences(done, '2027-01-08', '2027-01-08', now)[0].status, 'open');
});
test('deadline op vrije dag: voorafmeldingen blijven, die van de dag zelf niet', () => {
  const s = state({ days_off: [{ day: '2027-01-29' }] });
  const r = L.reminders(s, B('2027-01-20', '00:00'), B('2027-01-30', '00:00')).filter((e) => e.task.name === 'Maandcontrole');
  eq(r.map((e) => L.local(e.at).date), ['2027-01-22', '2027-01-27']);
});
test('blijven herhalen tot afvinken, en stoppen erna', () => {
  const s = state({ tasks: [make({ name: 'R', kind: 'daily', weekdays: [3], repeat: true })] }), d = '2027-01-06';
  const q = (x, a = '00:00', b = '23:59') => L.reminders(x, B(d, a), B(d, b)).map((e) => L.local(e.at).time);
  eq(q(s).slice(0, 4), ['14:45', '14:55', '15:05', '15:15']); assert.equal(q(s).at(-1), '17:55');
  eq(q({ ...s, completions: [{ task_id: s.tasks[0].id, due: d, status: 'done' }] }), []);
  const sn = { ...s, snoozes: [{ task_id: s.tasks[0].id, due: d, until: new Date(B(d, '14:58')).toISOString() }] };
  eq(q(sn, '14:50', '15:20'), ['14:58', '15:15']);
});
test('ochtendoverzicht', () => {
  const s = state({ tasks: state().tasks.map((t) => ({ ...t, active_from: '2027-01-05' })) });
  const m = L.morning(s, B('2027-01-06', '07:00'));
  assert.equal(m.title, 'Vandaag 3 taken, 4 te laat'); assert.match(m.body, /^12:00 Middagtaak\n15:00 Formulier\n16:00 Checklist\nTE LAAT: .*\nMaanddeadline: Maandcontrole, vr 29 jan 15:00$/);
  for (const d of ['2027-01-09', '2027-01-10', '2027-01-11']) assert.equal(L.morning(s, B(d, '07:00')), null);
});
test('resterende tijd', () => {
  const r = (a, b) => L.remaining(B(...a), B(...b));
  assert.equal(r(['2027-01-06', '12:00'], ['2027-01-06', '09:50']), 'nog 2 u 10 min'); assert.equal(r(['2027-01-06', '12:00'], ['2027-01-06', '12:05']), '5 min te laat');
  assert.equal(r(['2027-01-29', '15:00'], ['2027-01-06', '09:00']), 'nog 23 dagen'); assert.equal(r(['2027-01-05', '15:00'], ['2027-01-06', '09:00']), '1 dag te laat');
});

test('deeltaken: per keer apart, en bij een eenmalige taak onafhankelijk van de datum', () => {
  const subtasks = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], now = L.instant('2027-01-05', '10:00');
  const w = make({ name: 'W', kind: 'weekly', weekdays: [2], subtasks }), o = make({ name: 'O', kind: 'once', once_date: '2027-01-31', subtasks });
  let s = state({ tasks: [w, o] }); const n = (t, due) => L.subsOf(t, due, L.index(s)).filter((x) => x.at).length;
  for (const [t, due] of [[w, '2027-01-05'], [o, '2027-01-31']]) s = L.applyOp(s, { type: 'subtick', task_id: t.id, due: L.subDue(t, due), sub_id: 'a', at: now });
  assert.deepEqual([n(w, '2027-01-05'), n(w, '2027-01-12'), n(o, '2027-01-31'), n({ ...o, once_date: '2027-01-29' }, '2027-01-29')], [1, 0, 1, 1]);
  assert.deepEqual(L.ongoing(s, '2027-01-05', now).map((x) => x.task.name), ['O']); assert.equal(L.ongoing(s, '2027-01-31', now).length, 0);
  s = L.applyOp(s, { type: 'subuntick', task_id: w.id, due: '2027-01-05', sub_id: 'a' }); assert.equal(n(w, '2027-01-05'), 0);
  assert.equal(L.ongoing({ ...s, subticks: undefined }, '2027-01-05', now)[0].subs.length, 2, 'oude bewaarde gegevens zonder deelvinkjes');
});
test('melding noemt hoeveel deeltaken nog open zijn, zonder namen', () => {
  const o = make({ name: 'O', kind: 'once', once_date: '2027-01-29', reminders: [{ n: 3, unit: 'day', at: '09:00' }], subtasks: [{ id: 'a', name: 'Geheim1' }, { id: 'b', name: 'Geheim2' }] });
  const at = L.instant('2027-01-26', '09:00'), s = L.applyOp(state({ tasks: [o] }), { type: 'subtick', task_id: o.id, due: L.subDue(o), sub_id: 'a', at });
  const e = L.reminders(s, at - 60000, at); assert.equal(e.length, 1); const t = L.eventText(e[0], at); assert.match(t.body, /nog 1 van 2 deeltaken te doen/); assert.ok(!JSON.stringify(t).includes('Geheim'));
});
test('uitleg over het aantal meldingen klopt met wat er echt verstuurd wordt', () => {
  const st = state().settings;
  assert.equal(L.describeReminders({ reminders: [{ n: 15, unit: 'min' }] }, st), '1 melding: 15 minuten vooraf.');
  for (const reminders of [[{ n: 15, unit: 'min' }], [{ n: 3, unit: 'day', at: '09:00' }], []]) for (const deadline of ['15:00', '17:30']) {
    const t = make({ name: 'O', kind: 'once', once_date: '2027-01-29', reminders, deadline, repeat: true });
    const real = L.reminders(state({ tasks: [t] }), L.instant('2027-01-20', '00:00'), L.instant('2027-01-31', '00:00')).filter((e) => e.kind === 'repeat').length;
    assert.equal(+L.describeReminders(t, st).match(/hoogstens (\d+) keer/)[1], real);
  }
});
