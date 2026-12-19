// Chat routing over WebRTC links: sender derived from the link, fan-out never echoes to the origin,
// rate/length limits, WebSocket fallback, spectator relay.
import { GameSession, RemoteOpponent } from '../public/app/session.js';
const dc = () => ({ readyState: 'open', sent: [], send(x) { this.sent.push(JSON.parse(x)); } });
const mkLink = (to, relay = false) => ({ to, relay, active: true, dead: false, dc: dc() });
const make = (seat, spectator = false) => {
  const s = new GameSession({ id: 't', seat, mode: 'online' }); s.spectator = spectator;
  const got = []; s.on('chat', m => got.push(m));
  const o = new RemoteOpponent(s, 'room', {}, spectator);
  o.ws = { readyState: 1, sent: [], send(x) { this.sent.push(JSON.parse(x)); } };
  return { o, got };
};
const ok = [];

{ // White with Black as peer and one spectator relay
  const { o, got } = make('w'), peer = mkLink('b'), spec = mkLink('pid1', true), spec2 = mkLink('pid2', true);
  o.link = peer; o.relays.set('a', spec); o.relays.set('b', spec2);
  o.onLinkChat({ t: 'chat', text: 'hi', by: 'w' }, peer);                       // peer lies about its seat
  ok.push(got[0]?.by === 'b' && got[0].text === 'hi');                           // sender comes from the link
  ok.push(peer.dc.sent.length === 0 && spec.dc.sent.length === 1 && spec2.dc.sent.length === 1);
  o.onLinkChat({ t: 'chat', text: 'yo', by: 'w' }, spec);                        // spectator cannot claim a seat
  ok.push(got[1].by === 'spectator' && peer.dc.sent[0].by === 'spectator' && spec.dc.sent.length === 1 && spec2.dc.sent.length === 2);
  o.sendChat('mine');                                                            // local echo, no server echo, all links
  ok.push(got[2].by === 'w' && peer.dc.sent[1].text === 'mine' && spec.dc.sent.length === 2 && o.ws.sent.length === 0);
  for (let i = 0; i < 10; i++) o.onLinkChat({ text: 'x' + i }, spec);            // relay limit 5 / 10 s
  ok.push(got.filter(m => m.by === 'spectator').length === 5);
  const n = got.length;
  o.onLinkChat({ text: 'y'.repeat(201) }, peer); o.onLinkChat({ text: '   ' }, peer); o.onLinkChat({ text: 5 }, peer);
  ok.push(got.length === n);
}
{ // no active link: WebSocket fallback
  const { o, got } = make('b');
  o.sendChat('  hello   there ');
  ok.push(o.ws.sent[0]?.t === 'chat' && o.ws.sent[0].text === 'hello there' && got.length === 0);
}
{ // spectator on a link: sends and receives through the relay
  const { o, got } = make(null, true), relay = mkLink('w');
  o.link = relay;
  o.sendChat('from spectator');
  ok.push(relay.dc.sent[0]?.t === 'chat' && got[0]?.by === 'spectator' && o.ws.sent.length === 0);
  o.onLinkChat({ text: 'move on', by: 'b' }, relay); o.onLinkChat({ text: 'odd', by: 'zzz' }, relay);
  ok.push(got[1].by === 'b' && got[2].by === 'spectator');
}
{ // relay is chosen from both seats
  const seats = new Set(Array.from({ length: 60 }, () => make(null, true).o.relaySeat));
  ok.push(seats.has('w') && seats.has('b'));
}
console.log(ok.every(Boolean) ? 'ok   chat' : 'FAIL chat', ok); process.exit(ok.every(Boolean) ? 0 : 1);
