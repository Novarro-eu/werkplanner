// Levert een pushbericht rechtstreeks af aan het achtergrondscript, zoals de browser dat doet.
const { chromium } = require('playwright'); const assert = require('node:assert/strict');
(async () => { const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--headless=new'], ignoreDefaultArgs: ['--headless', '--headless=old'] }); const c = await b.newContext({ permissions: ['notifications'] }); const p = await c.newPage(); await p.goto('http://localhost:8080/'); await p.evaluate(() => navigator.serviceWorker.ready);
  const s = await c.newCDPSession(p); let reg; s.on('ServiceWorker.workerRegistrationUpdated', (e) => { reg = e.registrations[0] || reg; }); await s.send('ServiceWorker.enable'); await p.waitForTimeout(800);
  const send = (d) => s.send('ServiceWorker.deliverPushMessage', { origin: 'http://localhost:8080', registrationId: reg.registrationId, data: JSON.stringify(d) });
  await send({ title: 'Formulier', body: 'Voor vandaag 15:00 (nog 15 min)', tag: 'a|2027-01-05', task: 'a', due: '2027-01-05' }); await p.waitForTimeout(700);
  const n = await p.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((x) => ({ t: x.title, b: x.body, tag: x.tag, a: x.actions.map((y) => y.title) })));
  console.log(JSON.stringify(n)); assert.deepEqual(n[0].a, ['Gedaan', 'Over 10 min']); assert.equal(n[0].t, 'Formulier'); console.log('OK   pushmelding wordt getoond met knoppen');
  await p.context().setOffline(true); await p.reload(); assert.ok(await p.locator('#login').count()); console.log('OK   pagina opent ook zonder internet'); await b.close(); })().catch((e) => { console.log('FOUT', e.message); process.exit(1); });
