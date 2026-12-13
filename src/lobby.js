// Lobby Durable Object: public listings (soft state, TTL 150 s) and atomic matchmaking.
// A listing only names a room id; the seat is always claimed in the room itself.
import { verifyToken, allow } from './auth.js';
const TTL = 150000, MAX_MSG = 512, ID = /^[a-z0-9]{8,24}$/;

export class Lobby {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async get() {
    const L = (await this.ctx.storage.get('l')) ?? {}, now = Date.now(), gone = [];
    for (const id in L) if (L[id].exp < now) { gone.push(id); delete L[id]; }
    return { L, gone };
  }
  async save(L) {
    await this.ctx.storage.put('l', L);
    if (Object.keys(L).length) await this.ctx.storage.setAlarm(Date.now() + 30000);
  }
  view(L) { return Object.values(L).map(({ id, name, created }) => ({ id, name, created })); }
  broadcast(m) { const s = JSON.stringify(m); for (const w of this.ctx.getWebSockets()) try { w.send(s); } catch {} }

  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const p = await verifyToken(this.env, new URL(req.url).searchParams.get('token'));
    if (!p) return new Response('Unauthorized', { status: 401 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token: p.pid });
    const { L } = await this.get();
    server.send(JSON.stringify({ t: 'list', listings: this.view(L) }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MSG || !allow(ws)) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    const { token } = ws.deserializeAttachment(), now = Date.now();
    const { L, gone } = await this.get();
    gone.forEach(id => this.broadcast({ t: 'del', id }));
    const take = l => { delete L[l.id]; this.broadcast({ t: 'del', id: l.id }); };

    if (m.t === 'publish' && ID.test(m.id)) {
      for (const l of Object.values(L)) if (l.owner === token && l.id !== m.id) take(l);   // one listing per player
      if (L[m.id] && L[m.id].owner !== token) return;
      const name = String(m.name || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 20) || 'Guest';
      const isNew = !L[m.id];
      L[m.id] = { id: m.id, name, owner: token, created: L[m.id]?.created ?? now, exp: now + TTL };
      if (isNew) this.broadcast({ t: 'add', l: this.view({ x: L[m.id] })[0] });
    } else if (m.t === 'withdraw') {
      if (L[m.id]?.owner === token) take(L[m.id]);
    } else if (m.t === 'claim' || m.t === 'quick') {
      // Quick match: oldest listing from someone else. Single-threaded DO makes the claim atomic.
      const l = m.t === 'claim' ? L[m.id] : Object.values(L).filter(x => x.owner !== token).sort((a, b) => a.created - b.created)[0];
      if (!l || l.owner === token) ws.send(JSON.stringify({ t: m.t === 'claim' ? 'gone' : 'none', id: m.id }));
      else {
        take(l);
        const mine = Object.values(L).find(x => x.owner === token);   // a waiting quick-host leaves its own room
        if (mine) take(mine);
        ws.send(JSON.stringify({ t: 'match', id: l.id }));
      }
    }
    await this.save(L);
  }

  async webSocketClose(ws) {
    const { token } = ws.deserializeAttachment();
    if (this.ctx.getWebSockets().some(w => w !== ws && w.deserializeAttachment().token === token)) return;
    const { L } = await this.get();
    for (const l of Object.values(L)) if (l.owner === token) { delete L[l.id]; this.broadcast({ t: 'del', id: l.id }); }
    await this.save(L);
  }
  async alarm() {
    const { L, gone } = await this.get();
    gone.forEach(id => this.broadcast({ t: 'del', id }));
    await this.save(L);
  }
}
