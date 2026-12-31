# Werkplanner

Persoonlijke takenplanner voor pc en iPhone: herhalende taken, deadlines, pushmeldingen en synchronisatie.

- `site/`: de webpagina (GitHub Pages). `config.js` bevat enkel het openbare adres en de openbare sleutel.
- `supabase/migrations/`: tabellen en toegangsregels. Alleen de eigenaar kan lezen en schrijven, en er kan maar één account bestaan.
- `supabase/migrations/`: de database, in volgorde uit te voeren (003 voegt deeltaken toe).
- `supabase/functions/push/`: de meldingenserver. `logic.js` is een kopie van `site/logic.js`.
- `tests/`: rekenregels (`npm test`), server (`tests/server.test.mjs`) en twee toestellen naast elkaar (`tests/e2e.cjs`), tegen een lokale Supabase (`tests/stack/up.sh` en `gateway.mjs`).

Zet nooit takenlijsten, back-ups of geheime sleutels in deze map: de code is openbaar.
