// Eén adres voor alle onderdelen, zoals bij het echte Supabase; plus de webpagina op poort 8080.
import http from 'node:http'; import net from 'node:net'; import fs from 'node:fs'; import path from 'node:path'; import { execSync } from 'node:child_process';
const ip = (n) => execSync(`docker inspect -f '{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${n}`).toString().trim();
const R = [['/auth/v1', ip('wp-auth'), 9999, ''], ['/rest/v1', ip('wp-rest'), 3000, ''], ['/realtime/v1', ip('wp-rt'), 4000, '/socket'], ['/functions/v1/push', ip('wp-fn'), 9000, '/push']];
const to = (u) => { const r = R.find((x) => u.startsWith(x[0])); return r && { host: r[1], port: r[2], path: r[3] + (u.slice(r[0].length) || '/') }; };
const C = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*, authorization, apikey, content-type, x-client-info, x-supabase-api-version', 'access-control-allow-methods': '*' };
const g = http.createServer((q, s) => {
  const t = to(q.url); if (!t) return s.writeHead(404).end();
  if (q.method === 'OPTIONS') return s.writeHead(204, C).end();
  if (!q.headers.apikey && !q.url.startsWith('/functions')) return s.writeHead(401, C).end('{"message":"No API key found in request"}');
  const h = { ...q.headers }; if (!h.authorization && h.apikey) h.authorization = `Bearer ${h.apikey}`;
  const p = http.request({ ...t, method: q.method, headers: h }, (r) => { s.writeHead(r.statusCode, { ...r.headers, ...C }); r.pipe(s); });
  p.on('error', () => s.headersSent || s.writeHead(502, C).end()); q.pipe(p);
});
g.on('upgrade', (q, sock) => {
  const t = to(q.url); if (!t) return sock.destroy();
  const u = net.connect(t.port, t.host, () => { u.write(`GET ${t.path.replace('/socket/websocket', '/socket/websocket')} HTTP/1.1\r\n` + Object.entries({ ...q.headers, host: 'realtime-dev.localhost' }).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n'); u.pipe(sock); sock.pipe(u); });
  u.on('error', () => sock.destroy()); sock.on('error', () => u.destroy());
});
g.listen(54321, '0.0.0.0');
const MT = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', webmanifest: 'application/manifest+json', png: 'image/png' };
const env = Object.fromEntries(fs.readFileSync(new URL('.env', import.meta.url), 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s)));
http.createServer((q, s) => {
  let f = decodeURIComponent(new URL(q.url, 'http://x').pathname); if (f === '/') f = '/index.html';
  if (f === '/config.js') return s.writeHead(200, { 'content-type': MT.js }).end(`export const SUPABASE_URL='http://localhost:54321';export const SUPABASE_KEY='${env.ANON}';`);
  const p = path.join('site', path.normalize(f)); if (!fs.existsSync(p)) return s.writeHead(404).end();
  let b = fs.readFileSync(p); if (f === '/index.html') b = String(b).replace(/https:\/\/[a-z-]+\.supabase\.co wss:\/\/[a-z-]+\.supabase\.co/, 'http://localhost:54321 ws://localhost:54321');
  s.writeHead(200, { 'content-type': MT[p.split('.').pop()] || 'text/plain', 'cache-control': 'no-cache' }).end(b);
}).listen(8080);
