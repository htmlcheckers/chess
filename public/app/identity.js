// Browser identity: one ECDSA key pair per browser, exchanged for a 1 h session token.
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
let pair, tok;
async function keys() {
  if (pair) return pair;
  let jwk; try { jwk = JSON.parse(localStorage.getItem('chess:key')); } catch {}
  if (!jwk) {
    const kp = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
    jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    localStorage.setItem('chess:key', JSON.stringify(jwk));
  }
  const priv = await crypto.subtle.importKey('jwk', jwk, ECDSA, false, ['sign']);
  return (pair = { priv, pub: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } });
}
export const identity = {
  async token() {
    if (tok && tok.exp > Date.now() + 300000) return tok.token;
    const { pub } = await keys();
    const r = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pub }) });
    if (!r.ok) throw new Error('session ' + r.status);
    const { token } = await r.json();
    const exp = JSON.parse(atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))).exp;
    tok = { token, exp }; return token;
  },
  async sign(msg) {
    const { priv } = await keys();
    return b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, new TextEncoder().encode(msg)));
  },
  async verify(pub, sig, msg) {
    try {
      const key = await crypto.subtle.importKey('jwk', pub, ECDSA, false, ['verify']);
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(sig), new TextEncoder().encode(msg));
    } catch { return false; }
  },
};
