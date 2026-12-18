// Identity: browser ECDSA P-256 key -> server-issued HMAC session token (15 min).
// The room stores only public keys and verifies a signature on every step (no seat secrets).
const enc = new TextEncoder(), B64U = /^[\w-]{43}$/, ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const SESSION_TTL_MS = 15 * 60 * 1000;
export const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const hmacKey = env => {
  if (!env.SESSION_SECRET) throw new Error('SESSION_SECRET is not set');
  return crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
};

export async function issue(env, pub) {
  if (!pub || pub.kty !== 'EC' || pub.crv !== 'P-256' || !B64U.test(pub.x) || !B64U.test(pub.y)) return null;
  const clean = { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y };
  try { await crypto.subtle.importKey('jwk', clean, ECDSA, false, ['verify']); } catch { return null; }
  const pid = b64(await crypto.subtle.digest('SHA-256', enc.encode(clean.x + '.' + clean.y))).slice(0, 22);
  const body = b64(enc.encode(JSON.stringify({ pid, pub: clean, exp: Date.now() + SESSION_TTL_MS })));
  const sig = b64(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body)));
  return { token: `${body}.${sig}`, pid };
}
export async function verifyToken(env, token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  try {
    if (!(await crypto.subtle.verify('HMAC', await hmacKey(env), unb64(sig), enc.encode(body)))) return null;
    const p = JSON.parse(new TextDecoder().decode(unb64(body)));
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}
export async function verifyStep(pub, sig, msg) {
  try {
    const k = await crypto.subtle.importKey('jwk', pub, ECDSA, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, unb64(sig), enc.encode(msg));
  } catch { return false; }
}
// Per-socket token bucket: `limit` messages per `ms`.
const buckets = new WeakMap();
// Per-socket token buckets, separated by `key` so e.g. chat and moves don't share a limit.
export function allow(ws, limit = 30, ms = 10000, key = '') {
  const now = Date.now();
  let byKey = buckets.get(ws);
  if (!byKey) { byKey = new Map(); buckets.set(ws, byKey); }
  let b = byKey.get(key);
  if (!b || now > b.r) { b = { n: 0, r: now + ms }; byKey.set(key, b); }
  return ++b.n <= limit;
}
