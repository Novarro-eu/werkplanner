import test from 'node:test'; import assert from 'node:assert/strict'; import * as L from '../site/logic.js'; import { makeIcs, trigger } from '../site/ics.js'; import { state, make } from './seed.mjs';
test('agenda: alle terugkerende taken met juiste alarmen', () => {
  const s = state({ days_off: [{ day: '2027-01-05' }] }); const { text, count } = makeIcs(s, L.instant('2027-01-04', '08:00')); const flat = text.replace(/\r\n /g, '');
  assert.equal(count, 7); assert.ok(text.split('\r\n').every((l) => new TextEncoder().encode(l).length <= 75));
  assert.match(flat, /DTSTART;TZID=Europe\/Brussels:20270105T120000/); assert.match(flat, /RRULE:FREQ=WEEKLY;BYDAY=TU,WE,TH,FR/); assert.match(flat, /EXDATE;TZID=Europe\/Brussels:20270105T120000/); assert.match(flat, /TRIGGER:-PT30M/);
  const m = flat.split('BEGIN:VEVENT').filter((e) => e.includes('SUMMARY:Maandcontrole')); assert.equal(m.length, 24); assert.ok(m[0].includes('20270129T150000')); assert.deepEqual(m[0].match(/TRIGGER:.*/g).map((x) => x.trim()), ['TRIGGER:-P7DT6H', 'TRIGGER:-P2DT6H', 'TRIGGER:-PT6H']);
});
test('agenda: vaste dag 31 en alarmen na het uur', () => {
  const t = make({ name: 'x;y,z', kind: 'monthly', month_day: 31 }); assert.match(makeIcs(state({ tasks: [t] }), Date.UTC(2027, 0, 1)).text, /BYMONTHDAY=28,29,30,31;BYSETPOS=-1/);
  assert.equal(trigger({ deadline: '08:00' }, { n: 0, unit: 'day', at: '09:00' }), 'PT1H'); assert.equal(trigger({ deadline: '09:00' }, { n: 1, unit: 'day', at: '09:00' }), '-P1D'); assert.equal(trigger({ deadline: '09:00' }, { n: 0, unit: 'min' }), 'PT0M');
});
