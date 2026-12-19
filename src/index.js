// Worker + GameRoom Durable Object. The room is a generic, authoritative relay: it holds
// seats (public keys), the signed step log and retention, and replays every step through
// the GameDefinition. One WebSocket per client carries signalling and presence, plus
// moves and chat while no WebRTC link is active (the fallback path).
import { chess as def } from '../public/core/chess.js';
import { issue, verifyToken, verifyStep, allow } from './auth.js';
export { Lobby } from './lobby.js';

const MAX_LOG = 1000, MAX_MSG = 8192, MAX_CHAT = 200, MAX_BATCH = 25, RETENTION_MS = 24 * 3600 * 1000, ID = /^[a-z0-9]{8,24}$/;
async function sha256Hex(s) { const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join(''); }
const sameOrigin = req => {
  try { return new URL(req.headers.get('Origin')).origin === new URL(req.url).origin; }
  catch { return false; }
};
async function iceServers(env) {
  if (env.ICE_SERVERS) {
    try { const v = JSON.parse(env.ICE_SERVERS); if (Array.isArray(v) && v.length) return v; } catch {}
  }
  if (env.ICE_PROVIDER === 'metered' && env.METERED_API_KEY && env.METERED_DOMAIN) {
    try {
      const r = await fetch(`https://${env.METERED_DOMAIN}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(env.METERED_API_KEY)}`);
      if (r.ok) { const v = await r.json(); if (Array.isArray(v) && v.length) return v; }
    } catch {}
  }
  return [{ urls: 'stun:stun.l.google.com:19302' }];
}
async function validTurnstile(req, env, token) {
  const { TURNSTILE_SITE_KEY: sitekey, TURNSTILE_SECRET_KEY: secret } = env;
  if (!sitekey && !secret) return true;
  if (!sitekey || !secret || typeof token !== 'string' || token.length > 2048) return false;
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token, remoteip: req.headers.get('CF-Connecting-IP') || undefined }),
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.success === true && result.action === 'session' && result.hostname === new URL(req.url).hostname;
  } catch { return false; }
}

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (req.headers.get('Upgrade')?.toLowerCase() === 'websocket' &&
        (path === '/api/lobby/ws' || /^\/api\/room\/[a-z0-9]+\/ws$/.test(path)) && !sameOrigin(req)) {
      return new Response('Forbidden origin', { status: 403 });
    }
    if (path === '/api/config' && req.method === 'GET') {
      return Response.json({ turnstileSiteKey: env.TURNSTILE_SITE_KEY || null }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (path === '/api/ice' && req.method === 'GET') {
      return Response.json({ iceServers: await iceServers(env) }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (path === '/api/session' && req.method === 'POST') {
      const { success } = await env.SESSION_LIMITER.limit({ key: req.headers.get('CF-Connecting-IP') || '?' });
      if (!success) return new Response('Too many requests', { status: 429 });
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      if (!(await validTurnstile(req, env, body?.turnstile))) return new Response('Challenge failed', { status: 403 });
      const s = await issue(env, body?.pub);
      return s ? Response.json(s) : new Response('Bad key', { status: 400 });
    }
    if (path === '/api/rooms' && req.method === 'POST') {
      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const p = token ? await verifyToken(env, token) : null;
      if (!p) return new Response('Unauthorized', { status: 401 });
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      // Remove this player's previous listing before opening another room.
      const lobby = env.LOBBY.get(env.LOBBY.idFromName('main'));
      await lobby.fetch(new Request('https://lobby.internal/internal/listing/withdraw', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner: token }),
      }));
      const rid = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => (b % 36).toString(36)).join('');
      const id = env.GAME_ROOM.idFromName(rid);
      const init = await env.GAME_ROOM.get(id).fetch(new Request('https://do/internal/init', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pid: p.pid, pub: p.pub, name: body?.name, offer: body?.offer }),
      }));
      if (!init.ok) return new Response('Init failed', { status: 500 });
      await env.PLAYER.get(env.PLAYER.idFromName(p.pid)).fetch(new Request('https://do/upsert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: p.pid, rid, status: 'open' }) }));
      return Response.json({ rid });
    }
    const rm = path.match(/^\/api\/rooms\/([a-z0-9]+)\/restore$/);
    if (rm && req.method === 'POST') {
      if (!ID.test(rm[1])) return new Response('Not found', { status: 404 });
      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const p = await verifyToken(env, token);
      if (!p) return new Response('Unauthorized', { status: 401 });
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      const res = await env.GAME_ROOM.get(env.GAME_ROOM.idFromName(rm[1])).fetch(new Request('https://do/internal/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, pid: p.pid, pub: p.pub }),
      }));
      return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }
    const rrm = path.match(/^\/api\/rooms\/([a-z0-9]+)\/remove$/);
    if (rrm && req.method === 'POST') {
      if (!ID.test(rrm[1])) return new Response('Not found', { status: 404 });
      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const p = await verifyToken(env, token);
      if (!p) return new Response('Unauthorized', { status: 401 });
      const res = await env.GAME_ROOM.get(env.GAME_ROOM.idFromName(rrm[1])).fetch(new Request('https://do/internal/remove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pid: p.pid, rid: rrm[1] }),
      }));
      await env.PLAYER.get(env.PLAYER.idFromName(p.pid)).fetch(new Request('https://do/self-remove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rid: rrm[1] }),
      }));
      const text = res.status === 204 ? '' : await res.text();
      return new Response(text, { status: res.status, headers: res.status === 204 ? {} : { 'Content-Type': 'application/json' } });
    }
    if (path === '/api/me/games' && req.method === 'GET') {
      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const p = await verifyToken(env, token);
      if (!p) return new Response('Unauthorized', { status: 401 });
      const res = await env.PLAYER.get(env.PLAYER.idFromName(p.pid)).fetch(new Request('https://do/games'));
      return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }
    if (path === '/api/push/subscribe' && req.method === 'POST') {
      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const p = await verifyToken(env, token);
      if (!p) return new Response('Unauthorized', { status: 401 });
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      const res = await env.PLAYER.get(env.PLAYER.idFromName(p.pid)).fetch(new Request('https://do/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
      return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }
    if (path === '/api/lobby/ws') return env.LOBBY.get(env.LOBBY.idFromName('main')).fetch(req);
    const m = path.match(/^\/api\/room\/([a-z0-9]+)\/ws$/);
    if (!m || !ID.test(m[1])) return new Response('Not found', { status: 404 });
    return env.GAME_ROOM.get(env.GAME_ROOM.idFromName(m[1])).fetch(req);
  },
};

export class GameRoom {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.mx = Promise.resolve(); }
  async load() { return (await this.ctx.storage.get('room')) ?? { seats: {}, log: [], sigs: [] }; }
  ensureMeta(room) {
    if (room.meta) return room.meta;
    const seats = Object.keys(room.seats || {}).length;
    const status = seats >= 2 ? 'active' : 'open';
    const now = Date.now();
    const expireAt = now + (status === 'open' ? 24 * 3600 * 1000 : 30 * 24 * 3600 * 1000);
    room.meta = { v: 2, status, cfg: { mode: 'live' }, genesis: null, created: now, updated: now, expireAt,
      acks: { w: { len: 0, head: null }, b: { len: 0, head: null } },
      lastSeen: { w: null, b: null }, deadline: null, names: {}, removed: { w: false, b: false } };
    return room.meta;
  }
  locked(fn) { const run = this.mx.then(fn); this.mx = run.catch(() => {}); return run; }   // storage + crypto awaits interleave otherwise
  pubs(room) { return { w: room.seats.w?.pub ?? null, b: room.seats.b?.pub ?? null }; }
  hello(room, seat, extra = {}) {
    this.ensureMeta(room);
    return { t: 'hello', seat, log: room.log, sigs: room.sigs, pubs: this.pubs(room), peers: this.peerCount(), transport: this.transportMode(), meta: room.meta, ...extra };
  }
  // 'rtc' only when both seats have a socket reporting an open, confirmed data channel.
  transportMode(exclude = null) {
    const on = { w: false, b: false };
    for (const w of this.ctx.getWebSockets()) {
      if (w === exclude) continue;
      const a = w.deserializeAttachment();
      if (a?.seat && a.rtc) on[a.seat] = true;
    }
    return on.w && on.b ? 'rtc' : 'ws';
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (req.headers.get('Upgrade') !== 'websocket') {
      if (url.pathname === '/internal/init' && req.method === 'POST') {
        let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
        const room = await this.load();
        this.ensureMeta(room);
        if (body?.name) room.meta.names = room.meta.names || {};
        await this.ctx.storage.put('room', room);
        await this.ctx.storage.setAlarm(Math.min(room.meta.expireAt, room.meta.deadline ?? Infinity));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.pathname === '/internal/remove' && req.method === 'POST') {
        let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
        const { pid, rid } = body || {};
        if (!pid) return new Response('Bad request', { status: 400 });
        return this.locked(async () => {
          const room = await this.load(); this.ensureMeta(room);
          room.meta.removed = room.meta.removed || { w: false, b: false };
          const seat = ['w','b'].find(s => room.seats[s]?.pid === pid);
          if (!seat) return new Response('Not found', { status: 404 });
          room.meta.removed[seat] = true;
          room.meta.updated = Date.now();
          const occupied = Object.keys(room.seats);
          const allRemoved = occupied.length > 0 && occupied.every(s => room.meta.removed[s]);
          if (allRemoved) {
            for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'Game removed'); } catch {}
            const r = room.meta.rid || rid;
            await Promise.all(Object.values(room.seats).map(({ pid }) => pid &&
              this.env.PLAYER.get(this.env.PLAYER.idFromName(pid)).fetch(new Request('https://do/remove', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rid: r }),
              }))));
            await this.ctx.storage.deleteAll();
            return new Response(null, { status: 204 });
          }
          await this.ctx.storage.put('room', room);
          this.broadcast({ t: 'meta', meta: room.meta });
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
      }
      if (url.pathname === '/internal/restore' && req.method === 'POST') {
        let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
        const existing = await this.ctx.storage.get('room');
        if (existing && existing.meta) return new Response(JSON.stringify({ error: 'exists' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        const room = { seats: {}, log: Array.isArray(body?.log) ? body.log : [], sigs: Array.isArray(body?.sigs) ? body.sigs : [], meta: null };
        this.ensureMeta(room);
        room.meta.status = Object.keys(room.seats).length >= 2 ? 'active' : (room.log.length ? 'active' : 'open');
        await this.ctx.storage.put('room', room);
        await this.ctx.storage.setAlarm(Math.min(room.meta.expireAt, room.meta.deadline ?? Infinity));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('Expected WebSocket', { status: 426 });
    }
    const p = await verifyToken(this.env, url.searchParams.get('token'));
    if (!p) return new Response('Unauthorized', { status: 401 });
    const spectator = url.searchParams.get('watch') === '1';
    const admission = spectator ? { room: await this.load(), seat: null, claimed: false } : await this.ctx.storage.transaction(async tx => {
      const room = (await tx.get('room')) ?? { seats: {}, log: [], sigs: [] };
      this.ensureMeta(room);
      let seat = ['w', 'b'].find(s => room.seats[s]?.pid === p.pid) ?? null, claimed = false;
      if (!seat) {
        seat = ['w', 'b'].find(s => !room.seats[s]) ?? null;
        if (seat) { room.seats[seat] = { pid: p.pid, pub: p.pub }; claimed = true; }
      }
      await tx.put('room', room);
      return { room, seat, claimed };
    });
    this.ensureMeta(admission.room);
    const { room, seat } = admission;
    const unclaim = async () => {
      if (!admission.claimed) return;
      await this.ctx.storage.transaction(async tx => {
        const current = (await tx.get('room')) ?? { seats: {}, log: [], sigs: [] };
        for (const s of ['w', 'b']) if (current.seats[s]?.pid === p.pid) delete current.seats[s];
        await tx.put('room', current);
      });
    };
    const rid = url.pathname.split('/')[3];
    let roomLimit = false;
    if (seat) {
      const res = await this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch(new Request('https://lobby.internal/internal/room/attach', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: p.pid, rid }),
      }));
      if (res.status === 409) { roomLimit = true; await unclaim(); }
      else if (!res.ok) { await unclaim(); return new Response('Room admission unavailable', { status: 503 }); }
    }
    if (!roomLimit && admission.claimed && admission.seat) {
      const st = Object.keys(admission.room.seats).length >= 2 ? 'active' : 'open';
      await this.env.PLAYER.get(this.env.PLAYER.idFromName(p.pid)).fetch(new Request('https://do/upsert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: p.pid, rid, status: st }) }));
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    if (roomLimit) {
      server.serializeAttachment({ seat: null, rid, pid: p.pid, rtc: false });
      server.send(JSON.stringify(this.hello(room, null, { error: 'room_limit' })));
      server.close(1008, 'One online room per player');
      return new Response(null, { status: 101, webSocket: client });
    }
    admission.room.meta.rid = rid;
    await this.ctx.storage.put('room', admission.room);
    server.serializeAttachment({ seat, rid, pid: p.pid, spectator, rtc: false });
    server.send(JSON.stringify(this.hello(room, seat)));
    this.broadcast({ t: 'peers', n: this.peerCount() });
    if (seat) this.broadcast({ t: 'peer', seat, pub: p.pub });
    const _m = admission.room.meta; await this.ctx.storage.setAlarm(Math.min(_m.expireAt, _m.deadline ?? Infinity));
    return new Response(null, { status: 101, webSocket: client });
  }
  peerCount(exclude = null) {
    const pids = new Set();
    for (const w of this.ctx.getWebSockets()) {
      if (w === exclude) continue;
      const a = w.deserializeAttachment();
      if (a?.seat && a?.pid) pids.add(a.pid);
    }
    return pids.size;
  }
  broadcast(m) { const s = JSON.stringify(m); for (const w of this.ctx.getWebSockets()) try { w.send(s); } catch {} }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MSG) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    const signal = m.t === 'signal';
    if (!allow(ws, signal ? 120 : 30, 10000, signal ? 'signal' : '')) return;   // ICE bursts must not eat the move budget
    const a = ws.deserializeAttachment(), { seat, spectator, pid } = a;
    const send = o => { try { ws.send(JSON.stringify(o)); } catch {} };

    if (signal) {                                   // WebRTC offer/answer/ICE relay, forwarded fields only
      const pl = m.payload;
      if ((!seat && !spectator) || typeof m.to !== 'string' || !pl || typeof pl !== 'object') return;
      const { sdp, candidate, gen, want } = pl;
      if (typeof gen !== 'string' || gen.length > 32) return;
      const out = JSON.stringify({ t: 'signal', from: seat || pid, payload: { sdp, candidate, gen, want } });
      const bySeat = m.to === 'w' || m.to === 'b';
      for (const w of this.ctx.getWebSockets()) {
        if (w === ws) continue;
        const x = w.deserializeAttachment();
        if (bySeat ? x.seat !== m.to : x.pid !== m.to) continue;
        try { w.send(out); } catch {}
      }
      return;
    }
    if (m.t === 'transport') {                      // players report whether moves currently flow over WebRTC
      if (!seat) return;
      const before = this.transportMode();
      ws.serializeAttachment({ ...a, rtc: m.mode === 'rtc' });
      const after = this.transportMode();
      if (before !== after) this.broadcast({ t: 'transport', mode: after });
      return;
    }
    if (m.t === 'chat') {
      if (!allow(ws, 5, 10000, 'chat')) return send({ t: 'chatErr', error: 'Slow down: 5 messages per 10 seconds.' });
      const text = typeof m.text === 'string' ? m.text.trim().replace(/\s+/g, ' ') : '';
      if (!text || text.length > MAX_CHAT) return send({ t: 'chatErr', error: `Messages must be 1-${MAX_CHAT} characters.` });
      return this.broadcast({ t: 'chat', by: seat || (spectator ? 'spectator' : null), text, at: Date.now() });
    }
    if (m.t === 'sync') return this.locked(async () => send(this.hello(await this.load(), seat)));
    if (m.t === 'ack') return this.locked(async () => {
      if (!seat) return;
      const room = await this.load(); this.ensureMeta(room);
      if (Number.isInteger(m.len) && m.len >= 0) room.meta.acks[seat] = { len: m.len, head: typeof m.head === 'string' ? m.head : null };
      await this.ctx.storage.put('room', room);
      this.broadcast({ t: 'meta', meta: room.meta });
      return;
    });
    if (m.t === 'steps') return this.locked(() => this.onSteps(a, m, send));
  }

  async onSteps({ seat, rid }, m, send) {
    if (!seat) return send({ t: 'err', error: 'spectators are read-only' });
    if (!Number.isInteger(m.from) || !Array.isArray(m.steps) || !Array.isArray(m.sigs) || !m.steps.length ||
        m.steps.length > MAX_BATCH || m.sigs.length !== m.steps.length) return send({ t: 'err', error: 'bad steps' });
    const room = await this.load(), cur = { state: def.initial(), actors: [] };
    for (const st of room.log) { cur.actors.push(st.resign || cur.state.turn); cur.state = def.apply(cur.state, st); }
    const fresh = []; let error = null;
    for (let i = 0; i < m.steps.length; i++) {
      const r = await this.accept(room, cur, m.from + i, m.steps[i], m.sigs[i], rid);
      if (r.error) { error = r.error; break; }
      if (r.fresh) fresh.push(r);
    }
    if (fresh.length) {
      this.ensureMeta(room);
      room.meta.updated = Date.now();
      room.meta.expireAt = Date.now() + 30 * 24 * 3600 * 1000;
      const outcome = def.outcome(cur.state);
      if (outcome) {
        room.meta.status = 'finished'; room.meta.outcome = outcome; room.meta.deadline = null;
      } else if (Object.keys(room.seats).length >= 2) {
        room.meta.status = 'active'; room.meta.deadline = Date.now() + 3 * 24 * 3600 * 1000;
      }
      await this.ctx.storage.put('room', room);
      await this.ctx.storage.setAlarm(Math.min(room.meta.expireAt, room.meta.deadline ?? Infinity));
      if (outcome) await this.indexFinished(room);
      for (const r of fresh) this.broadcast({ t: 'step', rev: r.rev, step: r.step, by: r.by, sig: r.sig });
      this.broadcast({ t: 'meta', meta: room.meta });
    }
    send(error ? { t: 'err', error } : { t: 'stored', len: room.log.length });
  }
  // A step is valid if it is legal for the side to move AND signed by that seat's key.
  // Any seated player may submit it, so either player can push the other's signed steps after a fallback.
  async accept(room, cur, rev, raw, sig, rid) {
    if (rev < room.log.length) {                    // idempotent resend
      return def.serialize(raw || {}) === def.serialize(room.log[rev]) ? { fresh: false } : { error: 'conflict' };
    }
    if (rev > room.log.length) return { error: 'ahead' };
    if (room.log.length >= MAX_LOG) return { error: 'log full' };
    const by = raw?.resign ?? cur.state.turn;
    if ((by !== 'w' && by !== 'b') || !room.seats[by]) return { error: 'bad step' };
    const v = def.validate(cur.state, raw, by);
    if (!v.ok) return { error: v.error };
    const step = raw.resign ? { resign: by } : raw.acceptDraw ? { acceptDraw: true } : {
      from: raw.from, to: raw.to, ...(raw.promo && { promo: raw.promo }), ...(raw.offer === true && { offer: true }),
    };
    // Hash-chained signature: commits to the whole prefix including this step.
    const headSteps = [...room.log.slice(0, rev), step];
    let h = await sha256Hex('chess:' + rid);
    for (const st of headSteps) h = await sha256Hex(h + ':' + def.serialize(st));
    const valid = typeof sig === 'string' && (
      await verifyStep(room.seats[by].pub, sig, `${rid}:${rev}:${h}`) ||
      await verifyStep(room.seats[by].pub, sig, `${rid}:${rev}:${def.serialize(step)}`)
    );
    if (!valid) return { error: 'bad signature' };
    room.log.push(step); room.sigs.push(sig); cur.actors.push(by); cur.state = def.apply(cur.state, step);
    return { fresh: true, rev, by, step, sig };
  }
  async indexFinished(room) {
    const rid = room.meta?.rid;
    if (!rid) return;
    await Promise.all(Object.values(room.seats || {}).map(({ pid }) => pid &&
      this.env.PLAYER.get(this.env.PLAYER.idFromName(pid)).fetch(new Request('https://do/upsert', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pid, rid, status: 'finished', finished: true }),
      }))));
  }

  async webSocketClose(ws) {
    const { rid, pid, seat } = ws.deserializeAttachment();
    const before = this.transportMode(), after = this.transportMode(ws);
    this.broadcast({ t: 'peers', n: this.peerCount(ws) });
    if (before !== after) this.broadcast({ t: 'transport', mode: after });
    if (pid && !this.ctx.getWebSockets().some(w => w !== ws && w.deserializeAttachment().pid === pid)) {
      await this.ctx.storage.transaction(async tx => {
        const room = (await tx.get('room')) ?? { seats: {}, log: [], sigs: [] };
        this.ensureMeta(room);
        if (seat) room.meta.lastSeen[seat] = Date.now();
        await tx.put('room', room);
      });
      await this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch(new Request('https://lobby.internal/internal/room/detach', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, rid }),
      }));
    }
  }
  async alarm() {
    const room = await this.load(); this.ensureMeta(room);
    const meta = room.meta, now = Date.now();
    if (meta.deadline && now >= meta.deadline && meta.status === 'active') {
      meta.status = 'finished'; meta.outcome = { type: 'forfeit' };
      meta.deadline = null;
      await this.ctx.storage.put('room', room);
      await this.indexFinished(room);
      this.broadcast({ t: 'meta', meta: room.meta });
      return;
    }
    if (now < meta.expireAt) { await this.ctx.storage.setAlarm(Math.min(meta.expireAt, meta.deadline ?? Infinity)); return; }
    const sockets = this.ctx.getWebSockets(), players = new Map();
    for (const ws of sockets) {
      const { pid, rid } = ws.deserializeAttachment();
      if (pid) players.set(pid, rid);
      ws.close(1001, 'Room expired');
    }
    await Promise.all([...players].map(([pid, rid]) => this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch(new Request('https://lobby.internal/internal/room/detach', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, rid }),
    }))));
    if (meta.rid) await Promise.all(Object.values(room.seats || {}).map(({ pid }) => pid &&
      this.env.PLAYER.get(this.env.PLAYER.idFromName(pid)).fetch(new Request('https://do/remove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rid: meta.rid }),
      }))));
    await this.ctx.storage.deleteAll();
  }
}


export class Player {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/upsert' && req.method === 'POST') {
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      const { pid, rid, status, finished } = body || {};
      if (!pid || !rid) return new Response('Bad request', { status: 400 });
      const games = (await this.ctx.storage.get('games')) || {};
      const unfinished = Object.values(games).filter(g => !g.finished).length;
      if (!(rid in games) && unfinished >= 10) return new Response(JSON.stringify({ error: 'cap' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
      const prev = games[rid] || {};
      games[rid] = { ...prev, rid, status: status || prev.status || 'active', finished: finished === true || status === 'finished' || prev.finished === true, updated: Date.now() };
      await this.ctx.storage.put('games', games);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/subscribe' && req.method === 'POST') {
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      await this.ctx.storage.put('push', body || null);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/self-remove' && req.method === 'POST') {
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      const games = (await this.ctx.storage.get('games')) || {};
      if (body?.rid && games[body.rid]) { games[body.rid].removedSelf = true; games[body.rid].updated = Date.now(); }
      await this.ctx.storage.put('games', games);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/games') {
      const games = (await this.ctx.storage.get('games')) || {};
      return new Response(JSON.stringify({ games: Object.values(games) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/remove' && req.method === 'POST') {
      let body; try { body = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
      const games = (await this.ctx.storage.get('games')) || {};
      if (body?.rid) delete games[body.rid];
      await this.ctx.storage.put('games', games);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('Not found', { status: 404 });
  }
}
