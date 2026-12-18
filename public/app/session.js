// Platform layer: session (state + log + events), opponent port (computer | remote),
// local-first store, and log reconcile. Depends only on the GameDefinition contract.
import { chess } from '../core/chess.js';

export const store = {
  load(id) { try { return JSON.parse(localStorage.getItem('chess:game:' + id)); } catch { return null; } },
  save(id, rec) { try { localStorage.setItem('chess:game:' + id, JSON.stringify({ ...rec, v: 1, updated: Date.now() })); } catch {} },
};

export class GameSession {
  constructor({ id, seat = null, mode, def = chess }) {
    Object.assign(this, { id, seat, mode, def, log: [], frozen: null, opp: null, ls: {} });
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
    if (!step.resign && this.state.turn !== this.seat) return;
    if (!this.append(step, this.seat).ok) return;
    this.opp?.onLocalMove(step);
    this.opp?.onTurnStart(this);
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
  constructor(s, room, id) { Object.assign(this, { s, room, id }); }
  async connect() {
    let t;
    try { t = await this.id.token(); } catch {
      if (!this.dead) this.retry = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.n++));
      return;
    }
    const u = new URL(`/api/room/${this.room}/ws?token=${t}`, location.href);
    u.protocol = u.protocol.replace('http', 'ws');
    const ws = (this.ws = new WebSocket(u));
    ws.onopen = () => this.s.emit('net', 'online');
    ws.onmessage = e => this.msg(JSON.parse(e.data));
    ws.onclose = () => {
      this.s.emit('net', 'offline');
      if (!this.dead) this.retry = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.n++));
    };
  }
  send(m) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m)); }
  // Steps are signed with the player's key; sends are queued so order is preserved.
  sendStep(rev, step) {
    this.q = (this.q || Promise.resolve()).then(async () => {
      const sig = await this.id.sign(`${this.room}:${rev}:${this.s.def.serialize(step)}`);
      this.send({ t: 'step', rev, step, sig });
    });
  }
  onLocalMove(step) { this.sendStep(this.s.log.length - 1, step); }
  onTurnStart() {}
  msg(m) {
    const s = this.s, ser = s.def.serialize;
    if (m.t === 'hello') {
      if (m.error === 'room_limit') {
        this.dead = true; s.freeze('You can join only one online game at a time.'); this.ws?.close(); return;
      }
      this.n = 0; s.seat = m.seat; s.emit('peers', m.peers);
      const { action, k } = reconcile(s.log.map(ser), m.log.map(ser));
      if (action === 'conflict') return s.freeze('Your saved game and the room disagree.');
      if (action === 'server') s.replay(m.log);
      if (action === 'push') s.log.slice(k).forEach((step, j) => this.sendStep(k + j, step));
      s.persist(); s.emit('change');
    } else if (m.t === 'step') {
      if (m.rev === s.log.length) s.append(m.step, m.by);
      else if (m.rev > s.log.length) this.send({ t: 'sync' });
    } else if (m.t === 'peers') s.emit('peers', m.n);
    else if (m.t === 'err') s.freeze('The room rejected a move: ' + m.error);
  }
  dispose() { this.dead = true; clearTimeout(this.retry); this.ws?.close(); }
}
