// Browser identity: one ECDSA key pair per browser, exchanged for a 15 min session token.
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
let pair, tok;
let configPromise, scriptPromise;
async function turnstileToken() {
  configPromise ||= fetch('/api/config').then(r => r.ok ? r.json() : Promise.reject(new Error('config unavailable')));
  const { turnstileSiteKey } = await configPromise;
  if (!turnstileSiteKey) return null;
  if (!window.turnstile) {
    scriptPromise ||= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true; script.defer = true;
      script.onload = resolve;
      script.onerror = () => { scriptPromise = null; reject(new Error('Turnstile unavailable')); };
      document.head.append(script);
    });
    await scriptPromise;
  }
  return new Promise((resolve, reject) => {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:10000';
    document.body.append(box);
    let widget, timer;
    const finish = (fn, value) => {
      clearTimeout(timer);
      if (widget) try { window.turnstile.remove(widget); } catch {}
      box.remove(); fn(value);
    };
    timer = setTimeout(() => finish(reject, new Error('Turnstile timed out')), 120000);
    try {
      widget = window.turnstile.render(box, {
        sitekey: turnstileSiteKey, action: 'session', execution: 'execute', appearance: 'interaction-only',
        callback: token => finish(resolve, token),
        'error-callback': () => finish(reject, new Error('Turnstile failed')),
        'expired-callback': () => finish(reject, new Error('Turnstile expired')),
      });
      window.turnstile.execute(widget);
    } catch (e) { finish(reject, e); }
  });
}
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
export async function exportKey(passphrase) {
  const { priv } = await keys();
  const jwk = await crypto.subtle.exportKey('jwk', priv);
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(jwk)));
  const out = { salt: b64(salt.buffer), iv: b64(iv.buffer), ct: b64(ct) };
  return JSON.stringify(out);
}
export async function importKey(blob, passphrase) {
  const { salt, iv, ct } = JSON.parse(blob);
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unb64(salt), iterations: 100000, hash: 'SHA-256' }, baseKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const jwk = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct))));
  localStorage.setItem('chess:key', JSON.stringify(jwk));
  pair = null;
  return true;
}
export const identity = {
  async token() {
    if (tok && tok.exp > Date.now() + 300000) return tok.token;
    const { pub } = await keys();
    const turnstile = await turnstileToken();
    const r = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pub, ...(turnstile && { turnstile }) }) });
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
