// Platform layer: session (state + log + events), opponent port (computer | remote),
// local-first store, and log reconcile. Depends only on the GameDefinition contract.
import { chess } from '../core/chess.js';
import { t } from './i18n.js';

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// Hash-chained head for a game log. Base binds to the room id (genesis binds later).
async function chainHead(rid, steps) {
  let h = await sha256Hex('chess:' + rid);
  for (const st of steps) h = await sha256Hex(h + ':' + chess.serialize(st));
  return h;
}

export const store = {
  load(id) { try { return JSON.parse(localStorage.getItem('chess:game:' + id)); } catch { return null; } },
  save(id, rec) {
    try { localStorage.setItem('chess:game:' + id, JSON.stringify({ ...rec, v: 2, updated: Date.now() })); return true; }
    catch { return false; }
  },
};

export class GameSession {
  constructor({ id, seat = null, mode, def = chess }) {
    Object.assign(this, { id, seat, mode, def, log: [], sigs: [], frozen: null, opp: null, ls: {}, offerNext: false, pinnedPubs: null });
    this.state = def.initial();
  }
  on(e, f) { (this.ls[e] ??= []).push(f); }
  emit(e, d) { (this.ls[e] || []).forEach(f => f(d)); }
  freeze(reason) { this.frozen = reason; this.emit('freeze', reason); }
  restore() {
    const r = store.load(this.id);
    if (r) { this.seat ??= r.seat; this.sigs = Array.isArray(r.sigs) ? r.sigs : []; this.pinnedPubs = r.pubs || null; this.replay(r.log); }
    return !!r;
  }
  replay(steps) {
    this.state = this.def.initial(); this.log = []; this.quiet = true;
    for (const st of steps) this.append(st);
    this.quiet = false; this.persist(); this.emit('change');
  }
  persist() {
    if (this.spectator) return true;  // never overwrite a player's record
    return store.save(this.id, { mode: this.mode, seat: this.seat, log: this.log, sigs: this.sigs, pubs: this.pinnedPubs });
  }
  // Validate, apply, checkpoint locally. Used for local, computer and remote steps alike.
  append(step, actor = step.resign || this.state.turn) {
    const v = this.def.validate(this.state, step, actor);
    if (!v.ok) return v;
    this.state = this.def.apply(this.state, step); this.log.push(step);
    if (!this.quiet) { this.persist(); this.emit('change', step); }
    return v;
  }
  // Local human intent: checkpoint first, then hand to the opponent port.
  play(step) {
    if (this.frozen || !this.seat) return;
    if (!step.resign && !step.acceptDraw && this.state.turn !== this.seat) return;
    if (step.acceptDraw && this.state.drawOffer !== (this.seat === 'w' ? 'b' : 'w')) return;
    const action = this.offerNext && !step.resign && !step.acceptDraw ? { ...step, offer: true } : step;
    if (!this.append(action, this.seat).ok) return;
    this.offerNext = false;
    this.opp?.onLocalMove(action);
    this.opp?.onTurnStart(this);
  }
  toggleDrawOffer() {
    if (!this.seat || this.state.turn !== this.seat || this.state.drawOffer || this.def.outcome(this.state)) return;
    this.offerNext = !this.offerNext; this.emit('change');
  }
}

const VAL = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
export class ComputerOpponent {
  kind = 'computer';
  constructor(side) { this.side = side; }
  onLocalMove() {}
  onTurnStart(s) {
    if (s.state.turn !== this.side || s.def.outcome(s.state)) return;
    this.t = setTimeout(() => {
      const gain = (st, x) => VAL[st.board[x.to]?.[1]] || 0;
      let best = null, top = -1e9;
      for (const m of s.def.legalSteps(s.state)) {
        const after = s.def.apply(s.state, m);
        const reply = Math.max(0, ...s.def.legalSteps(after).map(r => gain(after, r)));
        const mate = s.def.outcome(after)?.reason === 'checkmate' ? 100 : 0;
        const score = gain(s.state, m) + (m.promo ? 8 : 0) + mate - reply + Math.random() * 0.8;
        if (score > top) { top = score; best = m; }
      }
      if (best) s.append(best, this.side);
    }, 450);
  }
  dispose() { clearTimeout(this.t); }
}

// Compare serialized logs: continue | push local tail | take server | conflict (freeze).
export function reconcile(a, b) {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  if (k < a.length && k < b.length) return { action: 'conflict', k };
  return { action: a.length > b.length ? 'push' : a.length < b.length ? 'server' : 'continue', k };
}

class BadSig extends Error {}
const P2P = new Set(['step', 'steps', 'ready', 'ack', 'ping', 'pong', 'need', 'chat']);   // only these are accepted from a data channel
const P2P_ONLY = new Set(['steps', 'ready', 'ack', 'ping', 'pong', 'need']);               // the server never sends these
const MAX_CHAT = 200, CHAT_BURST = 5, CHAT_PEER_BURST = 15, CHAT_MS = 10000;
const RTC_OPEN_MS = 15000, ACK_MS = 4000, PING_MS = 8000, DEAD_MS = 25000, CHUNK = 25;
const backoff = n => Math.min(30000, 1000 * 2 ** n);
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
const samePublicKey = (a, b) => a === b || !!a && !!b && a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y;

// One WebSocket per client, always open: signalling and presence, plus moves and chat only while no
// active WebRTC link exists. Players: White offers to Black. Spectators: offer to a randomly chosen
// player (the relay), who forwards steps and chat both ways. Spectators only use WebRTC while the room
// reports transport 'rtc' (both players confirmed), otherwise they use the WebSocket for everything.
export class RemoteOpponent {
  kind = 'remote';
  constructor(s, room, id, spectator = false) {
    Object.assign(this, {
      s, room, id, spectator, ws: null, n: 0, dead: false, pubs: { w: null, b: null }, peers: 0, transport: 'ws',
      serverLen: 0, link: null, relays: new Map(), starting: false, rtcTries: 0, rtcRetry: null, acks: new Map(),
      inq: Promise.resolve(), outq: Promise.resolve(), lastSync: 0, lastWant: 0, iceCache: null, iceAt: 0, tick: null,
      relaySeat: Math.random() < 0.5 ? 'w' : 'b', chatTimes: [], meta: null,
    });
    s.sigs ??= [];
  }
  get rtcActive() { return !!this.link?.active; }
  async payload(rev, step) {
    const steps = this.s.log.slice(0, rev).concat([step]);
    const head = await chainHead(this.room, steps);
    return `${this.room}:${rev}:${head}`;
  }
  sigsFor(a, b) { return Array.from({ length: b - a }, (_, i) => this.s.sigs[a + i]); }

  // ---- WebSocket ----
  connect() { this.tick = setInterval(() => this.syncRtc(), 10000); return this.connectWs(); }
  async connectWs() {
    if (this.dead) return;
    let t;
    try { t = await this.id.token(); } catch { return this.reconnectLater(); }
    if (this.dead) return;
    const u = new URL(`/api/room/${this.room}/ws?token=${t}${this.spectator ? '&watch=1' : ''}`, location.href);
    u.protocol = u.protocol.replace('http', 'ws');
    const ws = (this.ws = new WebSocket(u));
    ws.onopen = () => this.updateNet();
    ws.onmessage = e => { try { this.enqueue(JSON.parse(e.data), null); } catch {} };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.ws = null; this.updateNet(); this.reconnectLater();
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null; this.updateNet(); this.reconnectLater();
    };
  }
  reconnectLater() { if (!this.dead) setTimeout(() => this.connectWs(), backoff(this.n++)); }
  sendWs(m) { if (this.ws?.readyState !== 1) return false; this.ws.send(JSON.stringify(m)); return true; }
  sendLink(link, m) {
    try { if (link.dc?.readyState === 'open') { link.dc.send(JSON.stringify(m)); return true; } } catch {}
    return false;
  }
  enqueue(m, link) { this.inq = this.inq.then(() => this.msg(m, link)).catch(e => this.fail(e)); }
  fail(e) { if (e instanceof BadSig) this.badSignature(); else console.warn('chess:', e); }   // only a bad signature is fatal
  badSignature() {
    if (this.dead) return;
    this.s.freeze(t('frozen.prefix')); this.dispose();
  }
  updateNet() { this.s.emit('net', this.rtcActive ? 'webrtc' : this.ws?.readyState === 1 ? 'online' : 'offline'); }
  reportTransport(mode) { if (!this.spectator) this.sendWs({ t: 'transport', mode }); }
  requestSync() {
    if (Date.now() - this.lastSync < 2000) return;
    this.lastSync = Date.now(); this.sendWs({ t: 'sync' });
  }

  // ---- Local moves ----
  onLocalMove(step) {
    const rev = this.s.log.length - 1;
    this.outq = this.outq.then(async () => {
      this.s.sigs[rev] = await this.id.sign(await this.payload(rev, step));
      this.s.persist(); this.afterStep(rev, true);
    }).catch(e => console.warn('chess:', e));
  }
  onTurnStart() {}
  // ---- Chat: over the active link when there is one, otherwise over the WebSocket ----
  cleanChat(text) {
    const t = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
    return t && t.length <= MAX_CHAT ? t : '';
  }
  burst(list, limit) {                                           // sliding-window limiter
    const now = Date.now();
    while (list.length && now - list[0] > CHAT_MS) list.shift();
    if (list.length >= limit) return false;
    list.push(now); return true;
  }
  sendChat(text) {
    const t = this.cleanChat(text);
    if (!t) return;
    const via = this.link?.active ? this.link : null;
    if (!via) return void this.sendWs({ t: 'chat', text: t });   // the room echoes it back to everyone, us included
    if (!this.burst(this.chatTimes, CHAT_BURST)) return this.s.emit('chat', { system: true, text: 'Slow down: 5 messages per 10 seconds.' });
    const by = this.spectator ? 'spectator' : this.s.seat;
    this.s.emit('chat', { by, text: t, at: Date.now() });        // no server echo on this path
    if (this.spectator) this.sendLink(via, { t: 'chat', text: t });
    else this.fanout({ t: 'chat', by, text: t }, null);
  }
  // Players forward chat to the other player and to their own spectators, never back to its origin.
  fanout(m, from) {
    for (const l of [this.link, ...this.relays.values()]) if (l && l !== from && l.active && !l.dead) this.sendLink(l, m);
  }
  onLinkChat(m, link) {
    const text = this.cleanChat(m.text);
    if (!text) return;
    link.chat ??= [];
    if (!this.burst(link.chat, this.spectator || link.relay ? CHAT_BURST : CHAT_PEER_BURST)) return;
    let by;                                                      // the sender is derived from the link, not trusted from the wire
    if (this.spectator) by = ['w', 'b', 'spectator'].includes(m.by) ? m.by : 'spectator';   // relayed by a player
    else if (link.relay) by = 'spectator';                                                  // typed by a spectator
    else by = m.by === 'spectator' ? 'spectator' : link.to;                                  // the other player (or its spectator)
    this.s.emit('chat', { by, text, at: Date.now() });
    if (!this.spectator) this.fanout({ t: 'chat', by, text }, link);
  }
  // Called once a signed step is in the log, whether it was local or received.
  afterStep(rev, local) {
    const s = this.s, raw = JSON.stringify({ t: 'step', rev, step: s.log[rev], sig: s.sigs[rev] });
    if (local) {
      if (this.rtcActive) {
        if (this.sendLink(this.link, JSON.parse(raw))) this.acks.set(rev, setTimeout(() => this.linkFailed(this.link), ACK_MS));
        else this.linkFailed(this.link);
      } else this.flushWs();
    }
    for (const r of this.relays.values()) if (r.active && r.dc?.readyState === 'open') try { r.dc.send(raw); } catch {}
    if (s.seat && s.def.outcome(s.state)) this.flushWs();       // persist the result in the room
  }
  // Push everything the room is missing (any signed steps, from either seat), in order, in batches.
  flushWs() {
    const s = this.s;
    if (!s.seat || this.ws?.readyState !== 1) return;
    for (let a = this.serverLen; a < s.log.length; a += CHUNK) {
      const b = Math.min(a + CHUNK, s.log.length), sigs = this.sigsFor(a, b);
      if (sigs.some(x => typeof x !== 'string')) break;          // still signing, or unsigned legacy record
      this.sendWs({ t: 'steps', from: a, steps: s.log.slice(a, b), sigs });
    }
  }
  sendSteps(link, from) {
    const s = this.s;
    for (let a = Math.max(0, from); a < s.log.length; a += CHUNK) {
      const b = Math.min(a + CHUNK, s.log.length), sigs = this.sigsFor(a, b);
      if (sigs.some(x => typeof x !== 'string')) return;
      this.sendLink(link, { t: 'steps', from: a, steps: s.log.slice(a, b), sigs });
    }
  }

  // ---- Incoming ----
  async msg(m, link) {
    if (!m || typeof m !== 'object') return;
    if (link) { if (link.dead || !P2P.has(m.t)) return; link.lastPong = Date.now(); }
    else if (P2P_ONLY.has(m.t)) return;                           // the server cannot speak P2P messages
    const s = this.s;
    switch (m.t) {
      case 'hello': return this.onHello(m);
      case 'step': return this.onStep(m, link);
      case 'steps':
        if (!Array.isArray(m.steps) || !Array.isArray(m.sigs) || !Number.isInteger(m.from) || m.steps.length > CHUNK) return;
        for (let i = 0; i < m.steps.length; i++) await this.onStep({ rev: m.from + i, step: m.steps[i], sig: m.sigs[i] }, link);
        return;
      case 'stored': if (Number.isInteger(m.len)) this.serverLen = Math.max(this.serverLen, m.len); return;
      case 'peer': if (this.pubs[m.seat] === null && m.pub) this.pubs[m.seat] = m.pub; return;
      case 'peers': this.peers = m.n || 0; s.emit('peers', this.peers); return this.syncRtc();
      case 'transport': this.transport = m.mode === 'rtc' ? 'rtc' : 'ws'; return this.syncRtc();
      case 'meta': this.meta = m.meta || this.meta; s.emit('meta', this.meta); return;
      case 'signal': return this.handleSignal(m);
      case 'chat': return link ? this.onLinkChat(m, link) : s.emit('chat', m);
      case 'chatErr': return s.emit('chat', { system: true, text: chatErrText(m.error) });
      case 'err':
        if (m.error === 'ahead') return this.requestSync();       // room lost its log: resync, then push again
        return s.freeze(t('errors.roomRejected', { error: translateError(m.error) }));
      case 'ready':
        if (!link) return;
        link.gotReady = true; link.peerLen = Number.isInteger(m.len) ? m.len : 0;
        return this.maybeActive(link);
      case 'ack': { const t = this.acks.get(m.rev); if (t) { clearTimeout(t); this.acks.delete(m.rev); } return; }
      case 'ping': return link && this.sendLink(link, { t: 'pong' });
      case 'need': return link && Number.isInteger(m.from) && this.sendSteps(link, m.from);
    }
  }
  async verifyLog(log, sigs) {
    if (!Array.isArray(log) || !Array.isArray(sigs) || sigs.length < log.length) return false;
    try {
      let st = this.s.def.initial();
      for (let rev = 0; rev < log.length; rev++) {
        const step = log[rev], pub = this.pubs[step.resign || st.turn];
        const head = await chainHead(this.room, log.slice(0, rev + 1));
        const valid = pub && typeof sigs[rev] === 'string' && (
          await this.id.verify(pub, sigs[rev], `${this.room}:${rev}:${head}`) ||
          await this.id.verify(pub, sigs[rev], `${this.room}:${rev}:${this.s.def.serialize(step)}`)
        );
        if (!valid) return false;
        st = this.s.def.apply(st, step);
      }
      return true;
    } catch { return false; }
  }
  async onHello(m) {
    const s = this.s;
    if (m.error === 'room_limit') { s.freeze(t('errors.roomLimit')); return this.dispose(); }
    this.n = 0; s.seat = m.seat; this.peers = m.peers || 0; this.transport = m.transport === 'rtc' ? 'rtc' : 'ws';
    this.meta = m.meta || this.meta;
    if (m.pubs) {
      const incoming = { w: m.pubs.w ?? null, b: m.pubs.b ?? null };
      if (s.pinnedPubs && !!s.pinnedPubs.w && !!s.pinnedPubs.b) {
        if ((s.pinnedPubs.w && incoming.w && !samePublicKey(s.pinnedPubs.w, incoming.w)) ||
            (s.pinnedPubs.b && incoming.b && !samePublicKey(s.pinnedPubs.b, incoming.b))) {
          s.freeze(t('errors.identityMismatch'));
          return;
        }
      } else {
        s.pinnedPubs = incoming; s.persist();
      }
      this.pubs = { w: s.pinnedPubs.w ?? incoming.w, b: s.pinnedPubs.b ?? incoming.b };
    }
    s.emit('peers', this.peers);
    if (Array.isArray(m.log) && Array.isArray(m.sigs)) {
      this.serverLen = m.log.length;
      if (!(await this.verifyLog(m.log, m.sigs))) throw new BadSig();
      const ser = s.def.serialize, { action } = reconcile(s.log.map(ser), m.log.map(ser));
      if (action === 'conflict') return s.freeze(t('errors.savedGameDisagree'));
      if (action === 'server') { s.sigs = m.sigs.slice(0, m.log.length); s.replay(m.log); }
      else if (action === 'push' && !this.rtcActive) this.flushWs();   // WebRTC peers sync over the channel instead
      s.persist(); s.emit('change');
    }
    if (this.rtcActive) this.reportTransport('rtc');
    this.updateNet(); this.syncRtc();
  }
  async onStep({ rev, step, sig }, link) {
    const s = this.s, ser = s.def.serialize;
    if (!Number.isInteger(rev) || rev < 0 || !step || typeof step !== 'object') return;
    if (link && link !== this.link) return;                       // relay links carry nothing inbound
    if (rev > s.log.length) return link ? this.sendLink(link, { t: 'need', from: s.log.length }) : this.requestSync();
    if (rev < s.log.length) {
      if (ser(s.log[rev]) !== ser(step)) return s.freeze(t('errors.conflictingMoves'));
      s.persist();
      const h = await chainHead(this.room, s.log);
      if (link && !this.spectator) this.sendLink(link, { t: 'ack', len: s.log.length, head: h });
      this.sendWs({ t: 'ack', len: s.log.length, head: h });
      return;
    }
    const by = step.resign || s.state.turn, pub = this.pubs[by];     // actor derived locally, never trusted from the wire
    const valid = pub && typeof sig === 'string' && (
      await this.id.verify(pub, sig, await this.payload(rev, step)) ||
      await this.id.verify(pub, sig, `${this.room}:${rev}:${this.s.def.serialize(step)}`)
    );
    if (!valid) throw new BadSig();
    if (rev !== s.log.length) return;                             // log moved while verifying
    s.sigs[rev] = sig;
    const v = s.append(step, by);
    if (!v.ok) { delete s.sigs[rev]; return s.freeze(t('errors.illegalMoveReceived', { error: translateError(v.error) })); }
    if (!link) this.serverLen = Math.max(this.serverLen, rev + 1);
    this.afterStep(rev, false);
    s.persist();
    const h2 = await chainHead(this.room, s.log);
    if (link && !this.spectator) this.sendLink(link, { t: 'ack', len: s.log.length, head: h2 });
    this.sendWs({ t: 'ack', len: s.log.length, head: h2 });
  }

  // ---- WebRTC ----
  async iceServers() {
    if (this.iceCache && Date.now() - this.iceAt < 30 * 60000) return this.iceCache;
    let list = [{ urls: 'stun:stun.l.google.com:19302' }];
    try {
      const r = await fetch('/api/ice');
      if (r.ok) { const j = await r.json(); if (Array.isArray(j.iceServers) && j.iceServers.length) { list = j.iceServers; this.iceCache = list; this.iceAt = Date.now(); } }
    } catch {}
    return list;
  }
  // Decide whether a link should exist right now. Safe to call at any time.
  syncRtc() {
    if (this.dead) return;
    const s = this.s, up = this.ws?.readyState === 1;
    if (this.spectator) {
      const want = this.transport === 'rtc' && up;                // follow the players' negotiated transport
      if (!want && this.link) this.closeLink(this.link);
      else if (want && !this.link && !this.rtcRetry) this.startLink(this.relaySeat);
      return;
    }
    if (!s.seat) return;
    if (this.peers < 2) { if (this.link) this.closeLink(this.link); return; }
    if (this.link || this.rtcRetry || !up) return;
    if (s.seat === 'w') this.startLink('b');
    else if (Date.now() - this.lastWant > 5000) {                 // Black never offers; ask White to
      this.lastWant = Date.now(); this.sendWs({ t: 'signal', to: 'w', payload: { want: true, gen: 'want' } });
    }
  }
  scheduleRtc() {
    if (this.dead || this.rtcRetry) return;
    this.rtcRetry = setTimeout(() => { this.rtcRetry = null; this.syncRtc(); }, Math.min(60000, 3000 * 2 ** this.rtcTries++));
  }
  makeLink(to, gen, iceServers, key = null, relay = false) {
    const pc = new RTCPeerConnection({ iceServers });
    const link = { to, gen, key, relay, pc, dc: null, pending: [], remote: false, sentReady: false, gotReady: false,
      peerLen: 0, active: false, dead: false, t0: Date.now(), lastPong: Date.now(), timers: [] };
    pc.onicecandidate = e => { if (e.candidate) this.signal(link, { candidate: e.candidate }); };
    pc.ondatachannel = e => { link.dc = e.channel; this.bindChannel(link); };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.linkFailed(link);
      else if (pc.connectionState === 'disconnected') link.timers.push(setTimeout(() => { if (pc.connectionState === 'disconnected') this.linkFailed(link); }, 5000));
    };
    link.timers.push(setTimeout(() => { if (!link.active) this.linkFailed(link); }, RTC_OPEN_MS));
    if (relay) this.relays.set(key, link); else this.link = link;
    return link;
  }
  signal(link, payload) { this.sendWs({ t: 'signal', to: link.to, payload: { ...payload, gen: link.gen } }); }
  async startLink(to) {
    if (this.starting || this.link) return;
    this.starting = true;
    let link;
    try {
      const ice = await this.iceServers();
      if (this.dead || this.link) return;
      link = this.makeLink(to, nonce(), ice);
      link.dc = link.pc.createDataChannel('chess'); this.bindChannel(link);
      await link.pc.setLocalDescription(await link.pc.createOffer());
      this.signal(link, { sdp: link.pc.localDescription });
    } catch (e) { console.warn('chess: offer failed', e); if (link) this.linkFailed(link); }
    finally { this.starting = false; }
  }
  bindChannel(link) {
    const dc = link.dc;
    dc.onopen = () => { link.sentReady = this.sendLink(link, { t: 'ready', len: this.s.log.length }); this.maybeActive(link); };
    dc.onclose = () => this.linkFailed(link);
    dc.onmessage = e => {
      if (typeof e.data !== 'string' || e.data.length > 65536) return;
      try { this.enqueue(JSON.parse(e.data), link); } catch {}
    };
  }
  // A link carries moves only after both sides have sent AND received `ready`.
  maybeActive(link) {
    if (link.dead || link.active || !link.sentReady || !link.gotReady) return;
    link.active = true;
    if (link.peerLen < this.s.log.length) this.sendSteps(link, link.peerLen);   // catch the peer / spectator up
    if (link.relay) return;
    this.rtcTries = 0;
    link.lastPong = Date.now();
    link.timers.push(setInterval(() => {
      if (Date.now() - link.lastPong > DEAD_MS) return this.linkFailed(link);
      this.sendLink(link, { t: 'ping' });
    }, PING_MS));
    this.reportTransport('rtc'); this.updateNet();
  }
  closeLink(link) {
    if (link.dead) return;
    link.dead = true; link.active = false;
    link.timers.forEach(t => { clearTimeout(t); clearInterval(t); });
    try { link.dc?.close(); } catch {}
    try { link.pc.close(); } catch {}
    if (link.relay) return void this.relays.delete(link.key);
    if (this.link !== link) return;
    this.link = null;
    for (const t of this.acks.values()) clearTimeout(t);
    this.acks.clear();
    this.reportTransport('ws');
    if (this.s.seat) this.flushWs(); else this.requestSync();     // fall back: players push, spectators pull
    this.updateNet();
  }
  linkFailed(link) {
    const mine = link === this.link;
    this.closeLink(link);
    if (mine && this.spectator) this.relaySeat = this.relaySeat === 'w' ? 'b' : 'w';   // try the other player next
    if (mine) this.scheduleRtc();
  }
  async handleSignal({ from, payload }) {
    const { sdp, candidate, gen, want } = payload || {};
    if (typeof gen !== 'string') return;
    const s = this.s;
    if (this.spectator) {                                          // answers from our relay
      const l = this.link;
      if (l && from === l.to && l.gen === gen) await this.applySignal(l, sdp, candidate);
      return;
    }
    if (!s.seat) return;
    if (from === 'w' || from === 'b') {                            // player <-> player
      if (from === s.seat) return;
      if (want) {
        if (s.seat !== 'w' || this.peers < 2 || (this.link && Date.now() - this.link.t0 < 8000)) return;
        if (this.link) this.closeLink(this.link);
        clearTimeout(this.rtcRetry); this.rtcRetry = null;
        return this.startLink('b');
      }
      let l = this.link;
      if (sdp?.type === 'offer' && s.seat === 'b') {
        if (!l || l.gen !== gen) { if (l) this.closeLink(l); l = this.makeLink('w', gen, await this.iceServers()); }
      }
      if (l && l.gen === gen) await this.applySignal(l, sdp, candidate);
      return;
    }
    if (typeof from !== 'string') return;                          // spectator -> this player (relay)
    const key = `${from}:${gen}`;
    let l = this.relays.get(key);
    if (!l) {
      if (sdp?.type !== 'offer' || this.relays.size >= 8) return;
      for (const r of [...this.relays.values()]) if (r.to === from) this.closeLink(r);   // same spectator reconnected
      l = this.makeLink(from, gen, await this.iceServers(), key, true);
    }
    await this.applySignal(l, sdp, candidate);
  }
  async applySignal(l, sdp, candidate) {
    if (l.dead) return;
    if (sdp) {
      await l.pc.setRemoteDescription(sdp);
      l.remote = true;
      for (const c of l.pending.splice(0)) await l.pc.addIceCandidate(c).catch(() => {});
      if (sdp.type === 'offer') {
        await l.pc.setLocalDescription(await l.pc.createAnswer());
        this.signal(l, { sdp: l.pc.localDescription });
      }
    }
    if (candidate) {
      if (l.remote) await l.pc.addIceCandidate(candidate).catch(() => {});
      else l.pending.push(candidate);                              // arrived before the description
    }
  }
  dispose() {
    this.dead = true; clearInterval(this.tick); clearTimeout(this.rtcRetry);
    for (const t of this.acks.values()) clearTimeout(t);
    if (this.link) this.closeLink(this.link);
    for (const r of [...this.relays.values()]) this.closeLink(r);
    try { this.ws?.close(); } catch {}
  }
}

function chatErrText(err) {
  if (err === 'Slow down: 5 messages per 10 seconds.') return t('chat.slowDown');
  const m = /^Messages must be 1-(\d+) characters\.$/.exec(err || '');
  if (m) return t('chat.messagesLength', { max: m[1] });
  return err;
}
function translateError(err) {
  const map = {
    'game over': t('errors.gameOver'),
    'illegal move': t('errors.illegalMove'),
    'bad step': t('errors.badStep'),
    'conflict': t('errors.conflict'),
    'ahead': t('errors.ahead'),
    'log full': t('errors.logFull'),
    'bad signature': t('errors.badSignature'),
    'spectators are read-only': t('errors.spectatorsReadOnly'),
    'bad steps': t('errors.badSteps'),
  };
  return map[err] || err;
}
