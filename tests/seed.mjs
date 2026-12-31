// Voorbeeldtaken voor de tests (zelfde vorm als de echte starttaken).
let n = 0;
const T = (o) => ({ id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, note: '', weekdays: [], month_day: null,
  shift_friday: false, once_date: null, reminders: [{ n: 15, unit: 'min' }], repeat: false, paused: false,
  active_from: '2026-01-01', created_at: '2026-01-01T00:00:00Z', deleted_at: null, version: 1, deadline: '15:00', ...o });
export const make = T;
export const tasks = () => [
  T({ name: 'Middagtaak', kind: 'daily', weekdays: [2, 3, 4, 5], deadline: '12:00', reminders: [{ n: 30, unit: 'min' }] }),
  T({ name: 'Formulier', kind: 'daily', weekdays: [2, 3, 4, 5] }),
  T({ name: 'Checklist', kind: 'daily', weekdays: [2, 3, 4, 5], deadline: '16:00' }),
  T({ name: 'Dinsdagtaak', kind: 'weekly', weekdays: [2] }),
  T({ name: 'Donderdagtaak', kind: 'weekly', weekdays: [4] }),
  T({ name: 'Vrijdagtaak', kind: 'weekly', weekdays: [5] }),
  T({ name: 'Maandcontrole', kind: 'monthly', shift_friday: true,
    reminders: [{ n: 7, unit: 'day', at: '09:00' }, { n: 2, unit: 'day', at: '09:00' }, { n: 0, unit: 'day', at: '09:00' }] }),
];
export const state = (over = {}) => ({ rev: 1, tasks: tasks(), completions: [], days_off: [], snoozes: [], notices: [], devices: [],
  settings: { morning_on: true, morning_at: '07:00', repeat_minutes: 10, repeat_until: '18:00', version: 1 }, ...over });
