import { chess, sqName } from '../core/chess.js';
import { GameSession, ComputerOpponent, RemoteOpponent } from './session.js';
import { pieceEl } from './pieces.js';
import { LobbyClient } from './lobby.js';
import { identity } from './identity.js';
import { t, initI18n, setLang, getLang } from './i18n.js';
function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  document.querySelectorAll('[data-i18n-aria]').forEach(el => { el.setAttribute('aria-label', t(el.dataset.i18nAria)); });
  document.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = t(el.dataset.i18nTitle); });
  document.title = t('app.title');
}

const $ = s => document.querySelector(s);
const rnd = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
const name = c => (c === 'w' ? t('color.white') : t('color.black'));
const reasonKey = r => ({ 'checkmate': 'checkmate', 'stalemate': 'stalemate', 'fifty-move rule': 'fiftyMove', 'insufficient material': 'insufficientMaterial', 'threefold repetition': 'threefoldRepetition', 'draw agreement': 'drawAgreement', 'resignation': 'resignation' }[r] || r);
let S = null, sel = null, peers = 0, net = '', quickRoom = null, quickTimer = null, boardFlipped = false, dragFrom = null;
window.addEventListener('pagehide', () => { try { S?.opp?.flushWs?.(); } catch {} });
window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') try { S?.opp?.flushWs?.(); } catch {} });
const lobby = new LobbyClient(identity);
initI18n();
applyI18n();
const langSelect = document.querySelector('#langSelect');
if (langSelect) {
  langSelect.value = getLang();
  langSelect.addEventListener('change', () => {
    setLang(langSelect.value);
    applyI18n();
    if (S && typeof render === 'function') render();
  });
}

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
    const who = m.by === 'w' ? t('color.white') : m.by === 'b' ? t('color.black') : t('spectator');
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
  $('#turnInfo').textContent = S.spectator ? t('turn.toMove', { name: name(S.state.turn) }) : (S.state.turn === S.seat ? t('turn.yourTurn') : t('turn.opponentTurn'));
  $('#gameHeader').classList.toggle('your-turn', !S.spectator && S.state.turn === S.seat);
  if ($('#resignBtn')) $('#resignBtn').hidden = !!S.spectator;
  if ($('#offerDrawBtn')) $('#offerDrawBtn').hidden = !!S.spectator;
  if ($('#acceptDrawBtn')) $('#acceptDrawBtn').hidden = !!S.spectator || !S.seat || !S.state.drawOffer || S.state.drawOffer === S.seat || !!chess.outcome(S.state);
  let txt;
  if (S.frozen) txt = S.frozen;
  else if (out) txt = out.winner ? t('outcome.win', { name: name(out.winner), reason: t('reason.' + reasonKey(out.reason)) }) : t('outcome.draw', { reason: t('reason.' + reasonKey(out.reason)) });
  else if (S.spectator) txt = t('turn.watching');
  else if (S.mode === 'online' && net === 'online' && !S.seat) txt = t('turn.roomFull');
  else if (S.mode === 'online' && peers < 2 && (S.log?.length || 0) === 0) txt = t('turn.waitingOpponent');
  else if (S.mode === 'online' && S.seat && S.opp?.meta?.removed?.[S.seat === 'w' ? 'b' : 'w']) txt = t('turn.opponentRemoved');
  else if (S.mode === 'online' && peers < 2) txt = t('turn.opponentAway');
  else txt = t('turn.toMove', { name: name(st.turn) }) + (king >= 0 ? t('turn.inCheck') : '') + (S.seat && st.turn === S.seat ? t('turn.you') : '');
  if (!out && st.drawOffer && st.drawOffer !== S.seat) txt += t('draw.offered', { name: name(st.drawOffer) });
  else if (!out && S.offerNext) txt += t('draw.offerWillAccompany');
  const connText = S.mode === 'online'
    ? (net === 'webrtc' ? t('conn.webrtc') : net === 'online' ? t('conn.websocket') : t('conn.reconnecting'))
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
$('#resignBtn').onclick = () => { if (!S) return; if (confirm(t('confirm.resign'))) { S.play({ resign: S.seat }); $('#menuDropdown').classList.add('hidden'); } };
$('#offerDrawBtn').onclick = () => { if (!S) return; if (confirm(t('confirm.offerDraw'))) { S.toggleDrawOffer(); $('#menuDropdown').classList.add('hidden'); } };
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
const myName = () => $('#name').value.trim() || t('common.guest');
$('#name').value = localStorage.getItem('chess:name') || '';
$('#name').oninput = () => localStorage.setItem('chess:name', $('#name').value);
function stopQuick() { clearInterval(quickTimer); quickTimer = quickRoom = null; }
function renderGames() {
  const ul = $('#games'); ul.replaceChildren();
  const entries = new Map(lobby.list);
  if (lobby.own && !entries.has(lobby.own.id)) entries.set(lobby.own.id, { ...lobby.own, created: 0 });
  const open = [...entries.values()].sort((a, b) => a.created - b.created);
  $('#lobbyNote').textContent = !lobby.online ? t('online.lobbyOffline') : open.length ? '' : t('online.noOpenGames');
  for (const l of open) {
    const li = document.createElement('li'), mins = Math.floor((Date.now() - l.created) / 60000);
    const who = document.createElement('div'); who.textContent = l.name;
    const own = l.id === lobby.own?.id;
    const age = document.createElement('span');
    age.textContent = own ? (lobby.list.has(l.id) ? t('lobby.yourOpenGame') : t('lobby.gameClaimed')) : mins < 1 ? t('lobby.justNow') : t('lobby.minAgo', { n: mins });
    who.append(age);
    const actions = document.createElement('div'); actions.className = 'row'; actions.style.margin = '0';
    const b = document.createElement('button'); b.textContent = own ? t('lobby.open') : t('lobby.join');
    b.onclick = () => own ? playOnline(l.id) : lobby.claim(l.id);
    actions.append(b);
    if (own && lobby.list.has(l.id)) {
      const close = document.createElement('button'); close.textContent = t('lobby.closeListing');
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
  note.textContent = t('online.loadingGames');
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
    note.textContent = t('online.loadError');
    console.warn('chess: game list unavailable', e);
  }
}
function renderMyComputerGames(games = []) {
  const ul = $('#myComputerGames'); ul.replaceChildren();
  for (const game of games) {
    const li = document.createElement('li'), info = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = t('myComputerGames.game', { rid: game.rid, color: game.seat === 'w' ? t('color.white') : t('color.black') });
    const updated = document.createElement('span'); updated.textContent = game.updated ? t('myGames.updated', { date: new Date(game.updated).toLocaleString() }) : '';
    info.append(title, updated);
    const button = document.createElement('button'); button.textContent = t('myComputerGames.continue'); button.onclick = () => {
      const s = new GameSession({ id: game.rid, mode: 'computer' });
      if (!s.restore()) return;
      s.opp = new ComputerOpponent(s.seat === 'w' ? 'b' : 'w'); open(s); s.opp.onTurnStart(s);
    };
    li.append(info, button); ul.append(li);
  }
  $('#myComputerGamesNote').textContent = games.length ? '' : t('myComputerGames.noGames');
}
async function refreshMyComputerGames() {
  const note = $('#myComputerGamesNote');
  if (!note) return;
  note.textContent = t('online.loadingGames');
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
    note.textContent = t('online.loadError');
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
  $('#hostNote').hidden = false; $('#hostNote').textContent = t('host.note');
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
