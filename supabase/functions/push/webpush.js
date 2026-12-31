// Versleutelde webpush (RFC 8291 / 8188 / 8292), alleen met ingebouwde browser-crypto.
const enc = new TextEncoder();
export const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };

export async function newVapid() {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { publicKey: b64(await crypto.subtle.exportKey('raw', k.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', k.privateKey) };
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function encrypt(text, p256dh, authSecret) {
  const ua = unb64(p256dh), salt = crypto.getRandomValues(new Uint8Array(16));
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const mine = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const peer = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, pair.privateKey, 256));
  const ikm = await hkdf(unb64(authSecret), shared, cat(enc.encode('WebPush: info\0'), ua, mine), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, mine.length]), mine, body);
}
export async function vapidHeader(endpoint, vapid, subject) {
  const head = b64(enc.encode('{"typ":"JWT","alg":"ES256"}'));
  const claims = b64(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${b64(sig)}, k=${vapid.publicKey}`;
}
/** Verstuurt één melding. gone = toestel is afgemeld. */
export async function send(dev, payload, vapid, subject, ttl = 3600) {
  let error = '';
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(dev.endpoint, {
        method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { Authorization: await vapidHeader(dev.endpoint, vapid, subject), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: 'high' },
        body: await encrypt(JSON.stringify(payload), dev.p256dh, dev.auth),
      });
      if (r.ok) return { ok: true, gone: false, error: '' };
      error = `Pushdienst antwoordde ${r.status} ${(await r.text()).slice(0, 120)}`;
      if (r.status === 404 || r.status === 410) return { ok: false, gone: true, error: 'Toestel is afgemeld voor meldingen' };
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { error = `Pushdienst niet bereikbaar: ${e.message}`; }
    await new Promise((s) => setTimeout(s, 700 * (i + 1)));
  }
  return { ok: false, gone: false, error };
}
