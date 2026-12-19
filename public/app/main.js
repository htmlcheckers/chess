import { chess, sqName } from '../core/chess.js';
import { GameSession, ComputerOpponent, RemoteOpponent } from './session.js';
import { pieceEl } from './pieces.js';
import { LobbyClient } from './lobby.js';
import { identity } from './identity.js';

const $ = s => document.querySelector(s);
const rnd = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
const name = c => (c === 'w' ? 'White' : 'Black');
let S = null, sel = null, peers = 0, net = '', quickRoom = null, quickTimer = null, boardFlipped = false, dragFrom = null;
window.addEventListener('pagehide', () => { try { S?.opp?.flushWs?.(); } catch {} });
window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') try { S?.opp?.flushWs?.(); } catch {} });
const lobby = new LobbyClient(identity);

function open(session) {
  S?.opp?.dispose(); S = session; sel = null; peers = 0; net = ''; boardFlipped = false;
  S.on('change', render); S.on('freeze', render);
  S.on('net', v => { net = v; render(); }); S.on('peers', n => { peers = n; if (n >= 2 && !S.spectator) { stopQuick(); lobby.withdraw(); } render(); });
  S.on('meta', () => render());
  S.on('chat', m => { addChat(m); if ($('#chatPanel').classList.contains('hidden')) $('#unreadDot').classList.remove('hidden'); }); $('#chatLog').replaceChildren();
  localStorage.setItem('chess:last', JSON.stringify({ id: S.id, mode: S.mode, watch: !!S.spectator }));
  $('#menu').hidden = true; $('#game').hidden = false;
  if (window.innerWidth < 700) $('#chatPanel').classList.add('hidden'); else $('#chatPanel').classList.remove('hidden');
  render();
}
function addChat(m) {
  const li = document.createElement('li'), log = $('#chatLog');
  if (m.system) { li.className = 'system'; li.textContent = m.text; }
  else {
    const who = m.by === 'w' ? 'White' : m.by === 'b' ? 'Black' : 'Spectator';
    li.className = m.by || 'system';
    const label = document.createElement('strong'); label.textContent = who + ': ';
    li.append(label, document.createTextNode(m.text));
  }
  log.append(li); log.scrollTop = log.scrollHeight;
}
function playComputer(side) {
  const s = new GameSession({ id: 'cpu' + rnd(8), seat: side, mode: 'computer' });
  s.opp = new ComputerOpponent(side === 'w' ? 'b' : 'w'); open(s); s.persist(); s.opp.onTurnStart(s);
}
function playOnline(id, spectator = false) {
  const s = new GameSession({ id, mode: 'online' });
  s.spectator = spectator;
  if (!spectator) s.restore();
  s.opp = new RemoteOpponent(s, id, identity, spectator); open(s); s.opp.connect();
  history.replaceState(null, '', '#join=' + id + (spectator ? '&watch=1' : ''));
}
function resume() {
  const l = JSON.parse(localStorage.getItem('chess:last') || 'null');
  if (!l) return;
  if (l.mode === 'online') return playOnline(l.id, l.watch);
  const s = new GameSession({ id: l.id, mode: 'computer' });
  if (!s.restore()) return;
  s.opp = new ComputerOpponent(s.seat === 'w' ? 'b' : 'w'); open(s); s.opp.onTurnStart(s);
}
function showMenu(mode = 'home') {
  $('#game').hidden = true; $('#menu').hidden = false;
  $('#modeChooser').hidden = mode !== 'home';
  $('#computerPanel').hidden = mode !== 'computer';
  $('#onlinePanel').hidden = mode !== 'online';
  if (mode === 'online') refreshMyGames();
  if (mode === 'computer') refreshMyComputerGames();
}
function leave() {
  const mode = S?.mode === 'online' ? 'online' : 'computer';
  const cancelQuickListing = !!quickRoom;
  stopQuick();
  if (cancelQuickListing) lobby.withdraw();
  S?.opp?.dispose(); S = null;
  history.replaceState(null, '', location.pathname);
  showMenu(mode);
}

function render() {
  if (!S) return;
  const st = S.state, out = chess.outcome(st), legal = chess.legalSteps(st);
  const last = S.log.at(-1), flip = (S.seat === 'b') !== boardFlipped;
  const targets = new Set(sel == null ? [] : legal.filter(m => m.from === sel).map(m => m.to));
  const king = chess.inCheck(st) ? st.board.indexOf(st.turn + 'K') : -1;
  const board = $('#board'); board.replaceChildren();
  for (let k = 0; k < 64; k++) {
    const i = flip ? 63 - k : k, b = document.createElement('button');
    b.className = 'sq ' + (((i & 7) + (i >> 3)) % 2 ? 'dk' : 'lt') + (i === sel ? ' sel' : '') + (targets.has(i) ? ' tgt' : '') +
      (last && last.from != null && (i === last.from || i === last.to) ? ' last' : '') + (i === king ? ' chk' : '');
    const p = st.board[i];
    b.dataset.i = i; b.setAttribute('aria-label', sqName(i));
    b.draggable = !!(S && !S.frozen && chess.outcome(st) == null && S.seat && st.turn === S.seat && p && p[0] === S.seat);
    if ((k & 7) === 0) { const rank = document.createElement('span'); rank.className = 'coord rank'; rank.textContent = sqName(i)[1]; b.append(rank); }
    if ((k >> 3) === 7) { const file = document.createElement('span'); file.className = 'coord file'; file.textContent = sqName(i)[0]; b.append(file); }
    if (st.board[i]) b.append(pieceEl(st.board[i]));
    board.append(b);
  }
  $('#turnInfo').textContent = S.spectator ? `${name(S.state.turn)} to move` : (S.state.turn === S.seat ? 'Your turn' : "Opponent's turn");
  $('#gameHeader').classList.toggle('your-turn', !S.spectator && S.state.turn === S.seat);
  if ($('#resignBtn')) $('#resignBtn').hidden = !!S.spectator;
  if ($('#offerDrawBtn')) $('#offerDrawBtn').hidden = !!S.spectator;
  if ($('#acceptDrawBtn')) $('#acceptDrawBtn').hidden = !!S.spectator || !S.seat || !S.state.drawOffer || S.state.drawOffer === S.seat || !!chess.outcome(S.state);
  let txt;
  if (S.frozen) txt = S.frozen;
  else if (out) txt = out.winner ? `${name(out.winner)} wins by ${out.reason}` : `Draw by ${out.reason}`;
  else if (S.spectator) txt = 'Watching this game.';
  else if (S.mode === 'online' && net === 'online' && !S.seat) txt = 'This room is full.';
  else if (S.mode === 'online' && peers < 2 && (S.log?.length || 0) === 0) txt = 'Waiting for your opponent. Share the link below.';
  else if (S.mode === 'online' && S.seat && S.opp?.meta?.removed?.[S.seat === 'w' ? 'b' : 'w']) txt = 'Opponent removed this game and will not return.';
  else if (S.mode === 'online' && peers < 2) txt = 'Opponent is away. Moves sync when they return.';
  else txt = `${name(st.turn)} to move${king >= 0 ? ', in check' : ''}${S.seat && st.turn === S.seat ? ' (you)' : ''}`;
  if (!out && st.drawOffer && st.drawOffer !== S.seat) txt += ` — ${name(st.drawOffer)} offered a draw.`;
  else if (!out && S.offerNext) txt += ' — Draw offer will accompany your next move.';
  const connText = S.mode === 'online'
    ? (net === 'webrtc' ? 'Connected · WebRTC' : net === 'online' ? 'Connected · WebSocket' : 'Reconnecting…')
    : '';
  $('#net').textContent = connText;
  const dot = $('#connDot');
  if (dot) {
    dot.classList.remove('green','orange','red');
    if (S.mode !== 'online') dot.classList.add('green');
    else if (net === 'webrtc' || net === 'online') dot.classList.add('green');
    else if (net === 'offline') dot.classList.add('red');
    else dot.classList.add('orange');
  }
  if (S.mode === 'online') {
    const invite = new URL(location.href), watch = new URL(location.href);
    invite.hash = `join=${S.id}`; watch.hash = `join=${S.id}&watch=1`;
    $('#link').value = invite.href; $('#watchLink').value = watch.href;
  }
  // actions handled by dropdown

  $('#promo').hidden = true;
}

function go(step) { sel = null; S.play(step); render(); }
function tap(i) {
  if (!S || S.frozen || chess.outcome(S.state) || !S.seat || S.state.turn !== S.seat) return;
  if (sel != null) {
    const c = chess.legalSteps(S.state).filter(m => m.from === sel && m.to === i);
    if (c.length === 1) return go(c[0]);
    if (c.length > 1) {
      const bar = $('#promo'); bar.replaceChildren(); bar.hidden = false;
      for (const m of c) { const b = document.createElement('button'); b.className = 'pp'; b.append(pieceEl(S.seat + m.promo)); b.onclick = () => go(m); bar.append(b); }
      return;
    }
  }
  const p = S.state.board[i]; sel = p && p[0] === S.seat ? i : null; render();
}

$('#board').onclick = e => { const b = e.target.closest('.sq'); if (b) tap(+b.dataset.i); };
$('#board').addEventListener('dragstart', e => {
  const b = e.target.closest('.sq'); if (!b || !S) return;
  const i = +b.dataset.i, p = S.state.board[i];
  if (S.frozen || chess.outcome(S.state) || !S.seat || S.state.turn !== S.seat || !p || p[0] !== S.seat) return;
  dragFrom = sel = i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); render();
});
$('#board').addEventListener('dragover', e => { const b = e.target.closest('.sq'); if (b) e.preventDefault(); });
$('#board').addEventListener('drop', e => {
  const b = e.target.closest('.sq'); if (!b || dragFrom == null) return;
  e.preventDefault();
  const to = +b.dataset.i;
  if (to !== dragFrom) { sel = dragFrom; tap(to); }
  dragFrom = null;
});
$('#board').addEventListener('dragend', () => { dragFrom = null; });
$('#vsW').onclick = () => playComputer('w'); $('#vsB').onclick = () => playComputer('b');
$('#chooseComputer').onclick = () => showMenu('computer');
$('#chooseOnline').onclick = () => showMenu('online');
document.querySelectorAll('.backToModes').forEach(button => { button.onclick = () => showMenu('home'); });
$('#refreshMyGames').onclick = refreshMyGames;
$('#leaveBtn').onclick = () => { leave(); };
$('#menuBtn').onclick = () => $('#menuDropdown').classList.toggle('hidden');
$('#actionMenuBtn').onclick = () => $('#actionSubmenu').classList.toggle('hidden');
$('#inviteMenuBtn').onclick = () => $('#inviteSubmenu').classList.toggle('hidden');
$('#resignBtn').onclick = () => { if (!S) return; if (confirm('Are you sure you want to resign?')) { S.play({ resign: S.seat }); $('#menuDropdown').classList.add('hidden'); } };
$('#offerDrawBtn').onclick = () => { if (!S) return; if (confirm('Are you sure you want to offer a draw?')) { S.toggleDrawOffer(); $('#menuDropdown').classList.add('hidden'); } };
$('#acceptDrawBtn').onclick = () => { if (S) S.play({ acceptDraw: true }); $('#menuDropdown').classList.add('hidden'); };
$('#flipBtn').onclick = () => { boardFlipped = !boardFlipped; render(); $('#menuDropdown').classList.add('hidden'); };
$('#copy').onclick = async () => { await navigator.clipboard?.writeText($('#link').value); const m=$('#copiedMsg'); m.classList.remove('hidden'); setTimeout(()=>m.classList.add('hidden'),1200); };
$('#copyWatch').onclick = async () => { await navigator.clipboard?.writeText($('#watchLink').value); const m=$('#copiedMsg'); m.classList.remove('hidden'); setTimeout(()=>m.classList.add('hidden'),1200); };
$('#chatBtn').onclick = () => { $('#chatPanel').classList.toggle('hidden'); $('#unreadDot').classList.add('hidden'); };
$('#chatToggle').onclick = () => $('#chatPanel').classList.toggle('hidden');
$('#chatMinimize').onclick = () => $('#chatPanel').classList.add('hidden');
$('#copy').onclick = () => navigator.clipboard?.writeText($('#link').value);
$('#copyWatch').onclick = () => navigator.clipboard?.writeText($('#watchLink').value);
$('#chatForm').onsubmit = e => {
  e.preventDefault();
  const text = $('#chatInput').value.trim();
  if (!text || !S || S.mode !== 'online') return;
  S.opp?.sendChat(text); $('#chatInput').value = '';
};
const myName = () => $('#name').value.trim() || 'Guest';
$('#name').value = localStorage.getItem('chess:name') || '';
$('#name').oninput = () => localStorage.setItem('chess:name', $('#name').value);
function stopQuick() { clearInterval(quickTimer); quickTimer = quickRoom = null; }
function renderGames() {
  const ul = $('#games'); ul.replaceChildren();
  const entries = new Map(lobby.list);
  if (lobby.own && !entries.has(lobby.own.id)) entries.set(lobby.own.id, { ...lobby.own, created: 0 });
  const open = [...entries.values()].sort((a, b) => a.created - b.created);
  $('#lobbyNote').textContent = !lobby.online ? 'Lobby offline, reconnecting…' : open.length ? '' : 'No open games. Open one, or try quick match.';
  for (const l of open) {
    const li = document.createElement('li'), mins = Math.floor((Date.now() - l.created) / 60000);
    const who = document.createElement('div'); who.textContent = l.name;
    const own = l.id === lobby.own?.id;
    const age = document.createElement('span');
    age.textContent = own ? (lobby.list.has(l.id) ? 'your open game' : 'your game was claimed; enter to join') : mins < 1 ? 'just now' : mins + ' min ago';
    who.append(age);
    const actions = document.createElement('div'); actions.className = 'row'; actions.style.margin = '0';
    const b = document.createElement('button'); b.textContent = own ? 'Open' : 'Join';
    b.onclick = () => own ? playOnline(l.id) : lobby.claim(l.id);
    actions.append(b);
    if (own && lobby.list.has(l.id)) {
      const close = document.createElement('button'); close.textContent = 'Close listing';
      close.onclick = () => { lobby.withdraw(); $('#hostNote').hidden = true; renderGames(); };
      actions.append(close);
    }
    li.append(who, actions); ul.append(li);
  }
}
function renderMyGames(games = []) {
  const ul = $('#myGames'); ul.replaceChildren();
  for (const game of games) {
    const li = document.createElement('li'), info = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = `Game ${game.rid}`;
    const updated = document.createElement('span'); updated.textContent = game.updated ? `Updated ${new Date(game.updated).toLocaleString()}` : '';
    info.append(title, updated);
    const button = document.createElement('button'); button.textContent = 'Open'; button.onclick = () => playOnline(game.rid);
    const remove = document.createElement('button'); remove.textContent = 'Remove'; remove.onclick = () => removeGame(game.rid);
    li.append(info, button, remove); ul.append(li);
  }
  $('#myGamesNote').textContent = games.length ? '' : 'No unfinished games.';
}
async function refreshMyGames() {
  const note = $('#myGamesNote');
  if (!note) return;
  note.textContent = 'Loading your games…';
  try {
    const games = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('chess:game:')) continue;
      const rid = key.slice('chess:game:'.length);
      let rec; try { rec = JSON.parse(localStorage.getItem(key)); } catch { continue; }
      if (!rec || rec.mode !== 'online') continue;
      let state = chess.initial();
      for (const st of (rec.log || [])) try { state = chess.apply(state, st); } catch {}
      const finished = !!chess.outcome(state);
      if (finished) continue;
      games.push({ rid, updated: rec.updated, seat: rec.seat });
    }
    const open = games.sort((a, b) => (b.updated || 0) - (a.updated || 0));
    renderMyGames(open);
  } catch (e) {
    note.textContent = 'Could not load your games. Try refreshing.';
    console.warn('chess: game list unavailable', e);
  }
}
function renderMyComputerGames(games = []) {
  const ul = $('#myComputerGames'); ul.replaceChildren();
  for (const game of games) {
    const li = document.createElement('li'), info = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = `Game ${game.rid} (${game.seat === 'w' ? 'White' : 'Black'})`;
    const updated = document.createElement('span'); updated.textContent = game.updated ? `Updated ${new Date(game.updated).toLocaleString()}` : '';
    info.append(title, updated);
    const button = document.createElement('button'); button.textContent = 'Continue'; button.onclick = () => {
      const s = new GameSession({ id: game.rid, mode: 'computer' });
      if (!s.restore()) return;
      s.opp = new ComputerOpponent(s.seat === 'w' ? 'b' : 'w'); open(s); s.opp.onTurnStart(s);
    };
    li.append(info, button); ul.append(li);
  }
  $('#myComputerGamesNote').textContent = games.length ? '' : 'No previous computer games.';
}
async function refreshMyComputerGames() {
  const note = $('#myComputerGamesNote');
  if (!note) return;
  note.textContent = 'Loading your games…';
  try {
    const games = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('chess:game:')) continue;
      const rid = key.slice('chess:game:'.length);
      let rec; try { rec = JSON.parse(localStorage.getItem(key)); } catch { continue; }
      if (!rec || rec.mode !== 'computer') continue;
      let state = chess.initial();
      for (const st of (rec.log || [])) try { state = chess.apply(state, st); } catch {}
      if (chess.outcome(state)) continue;
      games.push({ rid, updated: rec.updated, seat: rec.seat });
    }
    games.sort((a, b) => (b.updated || 0) - (a.updated || 0));
    renderMyComputerGames(games);
  } catch (e) {
    note.textContent = 'Could not load your games. Try refreshing.';
    console.warn('chess: computer game list unavailable', e);
  }
}
async function removeGame(rid) {
  try {
    const token = await identity.token();
    await fetch(`/api/rooms/${rid}/remove`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    try { localStorage.removeItem('chess:game:' + rid); } catch {}
    await refreshMyGames();
  } catch (e) {
    console.warn('chess: remove failed', e);
  }
}
function host(label) {
  const id = rnd(12); lobby.publish(id, label);
  $('#hostNote').hidden = false; $('#hostNote').textContent = 'Your public game is open. It will appear in the list below; open it when you are ready to play.';
  return id;
}
$('#pub').onclick = () => host(myName());
$('#quick').onclick = () => lobby.quick();
lobby.on('list', renderGames); lobby.on('net', () => { renderGames(); if (lobby.online) refreshMyGames(); });
lobby.on('match', id => { stopQuick(); lobby.withdraw(); playOnline(id); });
lobby.on('gone', () => { $('#lobbyNote').textContent = 'That game was just taken.'; });
lobby.on('none', () => {                       // nobody waiting: open a room and keep looking
  if (quickRoom) return;
  quickRoom = host(myName() + ' (quick match)'); playOnline(quickRoom);
  quickTimer = setInterval(() => lobby.quick(), 4000);
});
lobby.connect();
document.addEventListener('click', e => {
  const panel = $('#chatPanel');
  if (!panel || panel.classList.contains('hidden')) return;
  if (panel.contains(e.target) || e.target === $('#chatBtn')) return;
  if (window.innerWidth < 700) panel.classList.add('hidden');
});
refreshMyComputerGames();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshMyGames(); });
const j = location.hash.match(/^#join=([a-z0-9]{8,24})(?:&watch=1)?$/); if (j) playOnline(j[1], location.hash.endsWith('&watch=1'));
