// Worker + GameRoom Durable Object. The room is a generic, authoritative relay: it holds
// seats (public keys), the signed step log and retention, and replays every step through
// the GameDefinition.
import { chess as def } from '../public/core/chess.js';
import { issue, verifyToken, verifyStep, allow } from './auth.js';
export { Lobby } from './lobby.js';

const MAX_LOG = 1000, MAX_MSG = 2048, MAX_CHAT = 200, RETENTION_MS = 24 * 3600 * 1000, ID = /^[a-z0-9]{8,24}$/;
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
    if (path === '/api/lobby/ws') return env.LOBBY.get(env.LOBBY.idFromName('main')).fetch(req);
    const m = path.match(/^\/api\/room\/([a-z0-9]+)\/ws$/);
    if (!m || !ID.test(m[1])) return new Response('Not found', { status: 404 });
    return env.GAME_ROOM.get(env.GAME_ROOM.idFromName(m[1])).fetch(req);
  },
};

export class GameRoom {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async load() { return (await this.ctx.storage.get('room')) ?? { seats: {}, log: [], sigs: [] }; }
  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const url = new URL(req.url), p = await verifyToken(this.env, url.searchParams.get('token'));
    if (!p) return new Response('Unauthorized', { status: 401 });
    const spectator = url.searchParams.get('watch') === '1';
    const play = url.searchParams.get('play') === '1';
    const discover = url.searchParams.get('discover') === '1' || !play;
    const admission = spectator ? { room: await this.load(), seat: null, claimed: false } : await this.ctx.storage.transaction(async tx => {
      const room = (await tx.get('room')) ?? { seats: {}, log: [], sigs: [] };
      let seat = ['w', 'b'].find(s => room.seats[s]?.pid === p.pid) ?? null, claimed = false;
      if (!seat) {
        seat = ['w', 'b'].find(s => !room.seats[s]) ?? null;
        if (seat) { room.seats[seat] = { pid: p.pid, pub: p.pub }; await tx.put('room', room); claimed = true; }
      }
      return { room, seat, claimed };
    });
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
      const admission = await this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch(new Request('https://lobby.internal/internal/room/attach', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: p.pid, rid }),
      }));
      if (admission.status === 409) {
        roomLimit = true;
        await unclaim();
      } else if (!admission.ok) {
        await unclaim();
        return new Response('Room admission unavailable', { status: 503 });
      }
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    if (roomLimit) {
      server.serializeAttachment({ seat: null, rid, pid: p.pid });
      server.send(JSON.stringify({ t: 'hello', seat: null, log: room.log, sigs: room.sigs, peers: this.peerCount(), error: 'room_limit' }));
      server.close(1008, 'One online room per player');
      return new Response(null, { status: 101, webSocket: client });
    }
    server.serializeAttachment({ seat, rid, pid: p.pid, spectator, play, discover });
    const peer = seat ? room.seats[seat === 'w' ? 'b' : 'w']?.pub ?? null : null;
    server.send(JSON.stringify(discover
      ? { t: 'hello', seat, log: room.log, sigs: room.sigs, peer, peers: this.peerCount() }
      : { t: 'hello', seat, peer, peers: this.peerCount() }));
    this.broadcast({ t: 'peers', n: this.peerCount() });
    if (seat) this.broadcast({ t: 'peer', seat, pub: p.pub });
    await this.ctx.storage.setAlarm(Date.now() + RETENTION_MS);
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
    if (typeof raw !== 'string' || raw.length > MAX_MSG || !allow(ws)) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    const { seat, rid, spectator, pid, play, discover } = ws.deserializeAttachment();
    if (m.t === 'signal') {                 // WebRTC offer/answer/ICE relay (seat or spectator pid)
      if ((!seat && !spectator) || typeof m.to !== 'string' || !m.payload || typeof m.payload !== 'object') return;
      if (!allow(ws, 30, 10000, 'signal')) return;
      const out = JSON.stringify({ t: 'signal', from: seat || pid, payload: m.payload });
      const bySeat = m.to === 'w' || m.to === 'b';
      for (const w of this.ctx.getWebSockets()) {
        if (w === ws) continue;
        const a = w.deserializeAttachment();
        if (bySeat ? a.seat !== m.to : a.pid !== m.to) continue;
        try { w.send(out); } catch {}
      }
      return;
    }
    if (m.t === 'chat') {
      if (!play) return;   // discovery sockets are signalling-only
      if (!allow(ws, 5, 10000, 'chat')) return ws.send(JSON.stringify({ t: 'chatErr', error: 'Slow down: 5 messages per 10 seconds.' }));
      const text = typeof m.text === 'string' ? m.text.trim().replace(/\s+/g, ' ') : '';
      if (!text || text.length > MAX_CHAT) return ws.send(JSON.stringify({ t: 'chatErr', error: `Messages must be 1-${MAX_CHAT} characters.` }));
      const mout = { t: 'chat', by: seat || (spectator ? 'spectator' : null), text, at: Date.now() };
      const s = JSON.stringify(mout);
      for (const w of this.ctx.getWebSockets()) if (w.deserializeAttachment().play) try { w.send(s); } catch {}
      return;
    }
    const room = await this.load();
    if (m.t === 'sync') {
      const peer = seat ? room.seats[seat === 'w' ? 'b' : 'w']?.pub ?? null : null;
      return ws.send(JSON.stringify({ t: 'hello', seat, log: room.log, sigs: room.sigs, peer, peers: this.peerCount() }));
    }
    if (m.t !== 'step' || !Number.isInteger(m.rev)) return;
    if (!play) return ws.send(JSON.stringify({ t: 'err', error: 'discovery socket is read-only' }));
    if (!seat) return ws.send(JSON.stringify({ t: 'err', error: 'spectators are read-only' }));
    const err = error => ws.send(JSON.stringify({ t: 'err', error }));
    if (m.rev < room.log.length) {            // idempotent resend: same step is just re-acked
      return def.serialize(m.step || {}) === def.serialize(room.log[m.rev])
        ? ws.send(JSON.stringify({ t: 'step', rev: m.rev, step: room.log[m.rev], by: seat, sig: room.sigs[m.rev] })) : err('conflict');
    }
    if (m.rev > room.log.length) return err('ahead');
    if (room.log.length >= MAX_LOG) return err('log full');
    let state = def.initial();
    for (const st of room.log) state = def.apply(state, st);
    const v = def.validate(state, m.step, seat);
    if (!v.ok) return err(v.error);
    const step = m.step.resign ? { resign: seat } : m.step.acceptDraw ? { acceptDraw: true } : {
      from: m.step.from, to: m.step.to, ...(m.step.promo && { promo: m.step.promo }), ...(m.step.offer === true && { offer: true }),
    };
    if (typeof m.sig !== 'string' || !(await verifyStep(room.seats[seat].pub, m.sig, `${rid}:${m.rev}:${def.serialize(step)}`))) return err('bad signature');
    room.log.push(step); room.sigs.push(m.sig);
    await this.ctx.storage.put('room', room);
    await this.ctx.storage.setAlarm(Date.now() + RETENTION_MS);
    this.broadcast({ t: 'step', rev: m.rev, step, by: seat, sig: m.sig });
  }
  async webSocketClose(ws) {
    const { rid, pid } = ws.deserializeAttachment();
    this.broadcast({ t: 'peers', n: this.peerCount(ws) });
    if (pid && !this.ctx.getWebSockets().some(w => w !== ws && w.deserializeAttachment().pid === pid)) {
      await this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch(new Request('https://lobby.internal/internal/room/detach', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, rid }),
      }));
    }
  }
  async alarm() {
    const sockets = this.ctx.getWebSockets(), players = new Map();
    for (const ws of sockets) {
      const { pid, rid } = ws.deserializeAttachment();
      if (pid) players.set(pid, rid);
      ws.close(1001, 'Room expired');
    }
    await Promise.all([...players].map(([pid, rid]) => this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch(new Request('https://lobby.internal/internal/room/detach', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, rid }),
    }))));
    await this.ctx.storage.deleteAll();
  }
}
