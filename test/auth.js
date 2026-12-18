import { issue, verifyToken, verifyStep } from '../src/auth.js';
import { identity } from '../public/app/identity.js';
import worker from '../src/index.js';
const env = { SESSION_SECRET: 't' }, E = { name: 'ECDSA', namedCurve: 'P-256' };
const kp = await crypto.subtle.generateKey(E, true, ['sign', 'verify']);
const s = await issue(env, await crypto.subtle.exportKey('jwk', kp.publicKey));
const p = await verifyToken(env, s.token);
const sig = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode('r:0:52-36'))).toString('base64url');
let rateLimitKey;
const limited = await worker.fetch(new Request('https://chess.test/api/session', {
  method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.8' }, body: '{}',
}), { SESSION_LIMITER: { limit: async ({ key }) => { rateLimitKey = key; return { success: false }; } } });
const ok = [!!p, p?.pid === s.pid, p?.exp > Date.now() && p.exp <= Date.now() + 15 * 60 * 1000,
  await verifyStep(p.pub, sig, 'r:0:52-36'), !(await verifyStep(p.pub, sig, 'r:1:52-36')),
  await identity.verify(p.pub, sig, 'r:0:52-36'), !(await identity.verify(p.pub, sig, 'r:1:52-36')),
  !(await verifyToken(env, s.token + 'x')), !(await verifyToken({ SESSION_SECRET: 'u' }, s.token)),
  limited.status === 429, rateLimitKey === '203.0.113.8'];
console.log(ok.every(Boolean) ? 'ok   auth' : 'FAIL auth', ok); process.exit(ok.every(Boolean) ? 0 : 1);
