// Platform layer: session (state + log + events), opponent port (computer | remote),
// local-first store, and log reconcile. Depends only on the GameDefinition contract.
import { chess } from '../core/chess.js';

export const store = {
  load(id) { try { return JSON.parse(localStorage.getItem('chess:game:' + id)); } catch { return null; } },
  save(id, rec) { try { localStorage.setItem('chess:game:' + id, JSON.stringify({ ...rec, v: 1, updated: Date.now() })); } catch {} },
};

export class GameSession {
  constructor({ id, seat = null, mode, def = chess }) {
    Object.assign(this, { id, seat, mode, def, log: [], frozen: null, opp: null, ls: {}, offerNext: false });
    this.state = def.initial();
  }
  on(e, f) { (this.ls[e] ??= []).push(f); }
  emit(e, d) { (this.ls[e] || []).forEach(f => f(d)); }
  freeze(reason) { this.frozen = reason; this.emit('freeze', reason); }
  restore() { const r = store.load(this.id); if (r) { this.seat ??= r.seat; this.replay(r.log); } return !!r; }
  replay(steps) {
    this.state = this.def.initial(); this.log = []; this.quiet = true;
    for (const st of steps) this.append(st);
    this.quiet = false; this.persist(); this.emit('change');
  }
  persist() { store.save(this.id, { mode: this.mode, seat: this.seat, log: this.log }); }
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

// Remote seat over the room WebSocket relay (authoritative room replays every step).
export class RemoteOpponent {
  kind = 'remote'; n = 0;
  constructor(s, room, id, spectator = false) { Object.assign(this, { s, room, id, spectator, rtcOpen: false, pc: null, dc: null, spectatorPeers: new Map(), iceServers: null }); }
  async connect() {
    let t;
    try { t = await this.id.token(); } catch {
      if (!this.dead) this.retry = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.n++));
      return;
    }
    const u = new URL(`/api/room/${this.room}/ws?token=${t}${this.spectator ? '&watch=1' : ''}`, location.href);
    u.protocol = u.protocol.replace('http', 'ws');
    const ws = (this.ws = new WebSocket(u));
    ws.onopen = () => { this.s.emit('net', 'online'); this.startWebRTC(); };
    ws.onmessage = e => {
      this.incoming = (this.incoming || Promise.resolve()).then(() => this.msg(JSON.parse(e.data))).catch(() => this.badSignature());
    };
    ws.onclose = () => {
      this.closeWebRTC(); this.s.emit('net', 'offline');
      if (!this.dead) this.retry = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.n++));
    };
  }
  send(m) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m)); }
  // Steps are signed with the player's key; sends are queued so order is preserved.
  sendStep(rev, step) {
    this.q = (this.q || Promise.resolve()).then(async () => {
      const sig = await this.id.sign(`${this.room}:${rev}:${this.s.def.serialize(step)}`);
      const m = { t: 'step', rev, step, sig }, raw = JSON.stringify(m);
      this.send(m);                                   // authoritative relay (also feeds WS spectators)
      if (this.rtcOpen && this.dc?.readyState === 'open') this.dc.send(raw);
      for (const p of this.spectatorPeers.values()) if (p.open && p.dc?.readyState === 'open') p.dc.send(raw);
    });
  }
  sendChat(text) {
    const m = { t: 'chat', text };
    if (this.rtcOpen && this.dc?.readyState === 'open') this.dc.send(JSON.stringify(m)); else this.send(m);
  }
  onLocalMove(step) { this.sendStep(this.s.log.length - 1, step); }
  onTurnStart() {}
  badSignature() {
    this.dead = true; this.s.freeze('An opponent move failed signature verification.'); this.ws?.close();
  }
  async verifyOpponentStep(step, rev, sig, by) {
    if (!this.s.seat) return true;
    if (by === this.s.seat) return true;
    if (!this.peerPub || typeof sig !== 'string') return false;
    return this.id.verify(this.peerPub, sig, `${this.room}:${rev}:${this.s.def.serialize(step)}`);
  }
  async verifyHistory(log, sigs) {
    if (!this.s.seat) return true;
    if (!Array.isArray(log) || !Array.isArray(sigs) || sigs.length < log.length) return false;
    try {
      let state = this.s.def.initial();
      for (let rev = 0; rev < log.length; rev++) {
        const step = log[rev], by = step.resign || state.turn;
        if (!(await this.verifyOpponentStep(step, rev, sigs[rev], by))) return false;
        state = this.s.def.apply(state, step);
      }
      return true;
    } catch { return false; }
  }
  async msg(m) {
    const s = this.s, ser = s.def.serialize;
    if (m.t === 'hello') {
      if (m.error === 'room_limit') {
        this.dead = true; s.freeze('You can join only one online game at a time.'); this.ws?.close(); return;
      }
      this.n = 0; s.seat = m.seat; this.peerPub = m.peer || null; s.emit('peers', m.peers);
      if (!(await this.verifyHistory(m.log, m.sigs))) return this.badSignature();
      const { action, k } = reconcile(s.log.map(ser), m.log.map(ser));
      if (action === 'conflict') return s.freeze('Your saved game and the room disagree.');
      if (action === 'server') s.replay(m.log);
      if (action === 'push') s.log.slice(k).forEach((step, j) => this.sendStep(k + j, step));
      s.persist(); s.emit('change');
    } else if (m.t === 'step') {
      if (!(await this.verifyOpponentStep(m.step, m.rev, m.sig, m.by))) return this.badSignature();
      if (m.rev === s.log.length) s.append(m.step, m.by);
      else if (m.rev > s.log.length) this.send({ t: 'sync' });
      else if (ser(s.log[m.rev]) !== ser(m.step)) s.freeze('The room sent conflicting moves.');
    } else if (m.t === 'signal') return this.handleSignal(m);
    else if (m.t === 'peers') s.emit('peers', m.n);
    else if (m.t === 'peer' && m.seat !== s.seat) this.peerPub = m.pub;
    else if (m.t === 'chat') s.emit('chat', m);
    else if (m.t === 'chatErr') s.emit('chat', { system: true, text: m.error });
    else if (m.t === 'err') s.freeze('The room rejected a move: ' + m.error);
  }
  async ice() {
    if (this.iceServers) return this.iceServers;
    let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    try { const r = await fetch('/api/ice'); if (r.ok) { const j = await r.json(); if (Array.isArray(j.iceServers) && j.iceServers.length) iceServers = j.iceServers; } } catch {}
    return (this.iceServers = iceServers);
  }
  async startWebRTC() {
    if (this.pc) return;
    const iceServers = await this.ice();
    if (this.spectator) {                    // watch-only peer: offer to White, receive a data channel
      this.pc = new RTCPeerConnection({ iceServers });
      this.pc.onicecandidate = e => { if (e.candidate) this.send({ t: 'signal', to: 'w', payload: { candidate: e.candidate } }); };
      this.setupDataChannel(this.pc.createDataChannel('chess'));
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      return this.send({ t: 'signal', to: 'w', payload: { sdp: this.pc.localDescription } });
    }
    if (!this.s.seat) return;
    const peer = (this.s.seat === 'w') ? 'b' : 'w';
    this.pc = new RTCPeerConnection({ iceServers });
    this.pc.onicecandidate = e => { if (e.candidate) this.send({ t: 'signal', to: peer, payload: { candidate: e.candidate } }); };
    this.pc.ondatachannel = e => this.setupDataChannel(e.channel);
    if (this.s.seat === 'w') {
      this.setupDataChannel(this.pc.createDataChannel('chess'));
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.send({ t: 'signal', to: peer, payload: { sdp: this.pc.localDescription } });
    }
  }
  setupDataChannel(dc) {
    this.dc = dc;
    dc.onopen = () => { this.rtcOpen = true; this.s.emit('net', 'webrtc'); };
    dc.onclose = () => { this.rtcOpen = false; if (this.ws?.readyState === 1) this.s.emit('net', 'online'); };
    dc.onmessage = e => { try { this.msg(JSON.parse(e.data)).catch(() => this.badSignature()); } catch {} };
  }
  setupSpectatorChannel(key, dc) {
    const p = this.spectatorPeers.get(key);
    if (!p) return;
    p.dc = dc;
    dc.onopen = () => { p.open = true; };
    dc.onclose = () => { p.open = false; };
    dc.onmessage = e => { try { this.msg(JSON.parse(e.data)).catch(() => this.badSignature()); } catch {} };
  }
  async handleSignal(m) {
    const { sdp, candidate } = m.payload || {};
    if (this.spectator) {
      if (m.from !== 'w' || !this.pc) return;
      if (sdp) await this.pc.setRemoteDescription(sdp);
      if (candidate) await this.pc.addIceCandidate(candidate);
      return;
    }
    if (!this.s.seat) return;
    if (m.from === 'w' || m.from === 'b') {  // player-to-player signaling
      if (!this.pc) await this.startWebRTC();
      if (sdp) {
        await this.pc.setRemoteDescription(sdp);
        if (sdp.type === 'offer') {
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.send({ t: 'signal', to: m.from, payload: { sdp: this.pc.localDescription } });
        }
      }
      if (candidate) await this.pc.addIceCandidate(candidate);
      return;
    }
    if (this.s.seat !== 'w') return;          // only White answers spectator offers
    let p = this.spectatorPeers.get(m.from);
    if (!p) {
      const iceServers = await this.ice();
      const pc = new RTCPeerConnection({ iceServers });
      pc.onicecandidate = e => { if (e.candidate) this.send({ t: 'signal', to: m.from, payload: { candidate: e.candidate } }); };
      pc.ondatachannel = e => this.setupSpectatorChannel(m.from, e.channel);
      p = { pc, dc: null, open: false };
      this.spectatorPeers.set(m.from, p);
    }
    if (sdp) {
      await p.pc.setRemoteDescription(sdp);
      if (sdp.type === 'offer') {
        const answer = await p.pc.createAnswer();
        await p.pc.setLocalDescription(answer);
        this.send({ t: 'signal', to: m.from, payload: { sdp: p.pc.localDescription } });
      }
    }
    if (candidate) await p.pc.addIceCandidate(candidate);
  }
  closeWebRTC() {
    try { this.dc?.close(); } catch {}
    try { this.pc?.close(); } catch {}
    for (const p of this.spectatorPeers.values()) { try { p.dc?.close(); } catch {} try { p.pc.close(); } catch {} }
    this.spectatorPeers.clear(); this.dc = null; this.pc = null; this.rtcOpen = false;
  }
  dispose() { this.dead = true; clearTimeout(this.retry); this.closeWebRTC(); this.ws?.close(); }
}
