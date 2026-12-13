// Lobby client: live list of public games, publish/withdraw, claim, quick match.
export class LobbyClient {
  constructor(token) { Object.assign(this, { idn: token, ls: {}, list: new Map(), n: 0, own: null, online: false }); }
  on(e, f) { (this.ls[e] ??= []).push(f); }
  emit(e, d) { (this.ls[e] || []).forEach(f => f(d)); }
  async connect() {
    let t;
    try { t = await this.idn.token(); } catch {
      if (!this.dead) this.retry = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.n++));
      return;
    }
    const u = new URL(`/api/lobby/ws?token=${t}`, location.href);
    u.protocol = u.protocol.replace('http', 'ws');
    const ws = (this.ws = new WebSocket(u));
    ws.onopen = () => { this.n = 0; this.online = true; if (this.own) this.send({ t: 'publish', ...this.own }); this.emit('net'); };
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.t === 'list') this.list = new Map(m.listings.map(l => [l.id, l]));
      else if (m.t === 'add') this.list.set(m.l.id, m.l);
      else if (m.t === 'del') this.list.delete(m.id);
      else return this.emit(m.t, m.id);
      this.emit('list');
    };
    ws.onclose = () => {
      this.online = false; this.list.clear(); this.emit('net'); this.emit('list');
      if (!this.dead) this.retry = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.n++));
    };
  }
  send(m) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m)); }
  publish(id, name) {
    this.own = { id, name }; this.send({ t: 'publish', id, name });
    clearInterval(this.hb); this.hb = setInterval(() => this.send({ t: 'publish', ...this.own }), 60000);   // keep TTL alive
  }
  withdraw() { if (this.own) this.send({ t: 'withdraw', id: this.own.id }); this.own = null; clearInterval(this.hb); }
  claim(id) { this.send({ t: 'claim', id }); }
  quick() { this.send({ t: 'quick', id: this.own?.id }); }
}
