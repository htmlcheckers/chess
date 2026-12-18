// Rules core: pure, deterministic, DOM-free. Implements the GameDefinition contract
// (id, mode, players, initial, validate, apply, outcome, serialize, digest).
// Board: 64 entries, index = rank*8+file, index 0 = a8. Pieces: "wK", "bP", ...
// Step: {from,to,promo?} or {resign:"w"|"b"}. Shared by the browser and the Durable Object.
const N = [[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
const K = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
const DIRS = { R: K.slice(0, 4), B: K.slice(4), Q: K };
const RIGHTS = { 0: 'q', 4: 'kq', 7: 'k', 56: 'Q', 60: 'KQ', 63: 'K' };
const at = (f, r) => (f < 0 || f > 7 || r < 0 || r > 7 ? -1 : r * 8 + f);
export const other = t => (t === 'w' ? 'b' : 'w');
export const sqName = i => 'abcdefgh'[i & 7] + (8 - (i >> 3));
export const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
const positionKey = s => {
  const ep = s.ep >= 0 && legalMoves(s).some(m => m.ep) ? s.ep : -1;
  return s.board.map(p => p || '-').join('') + s.turn + s.castle.split('').sort().join('') + ep;
};

const fromFen = f => {
  const b = [];
  for (const ch of f.replace(/\//g, '')) {
    if (/\d/.test(ch)) for (let i = 0; i < +ch; i++) b.push(null);
    else b.push((ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase());
  }
  return b;
};

export function initial(cfg = {}) {
  const [pl, t = 'w', c = 'KQkq', ep = '-'] = (cfg.fen || START + ' w KQkq -').split(' ');
  const s = {
    board: fromFen(pl), turn: t, castle: c === '-' ? '' : c,
    ep: ep === '-' ? -1 : 'abcdefgh'.indexOf(ep[0]) + (8 - +ep[1]) * 8,
    half: 0, rev: 0, over: null, drawOffer: null,
  };
  s.positions = { [positionKey(s)]: 1 };
  return s;
}

function attacked(b, sq, by) {
  const f = sq & 7, r = sq >> 3, pr = by === 'w' ? 1 : -1;
  for (const df of [-1, 1]) { const i = at(f + df, r + pr); if (i >= 0 && b[i] === by + 'P') return true; }
  for (const [a, c] of N) { const i = at(f + a, r + c); if (i >= 0 && b[i] === by + 'N') return true; }
  for (const [a, c] of K) { const i = at(f + a, r + c); if (i >= 0 && b[i] === by + 'K') return true; }
  for (const [a, c] of K) {
    let x = f + a, y = r + c, i;
    while ((i = at(x, y)) >= 0) {
      const p = b[i];
      if (p) {
        if (p[0] === by && (p[1] === 'Q' || (p[1] === 'R' && (!a || !c)) || (p[1] === 'B' && a && c))) return true;
        break;
      }
      x += a; y += c;
    }
  }
  return false;
}

function pseudo(s) {
  const { board: b, turn: t } = s, out = [], o = other(t);
  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p || p[0] !== t) continue;
    const f = i & 7, r = i >> 3, k = p[1];
    const add = (to, x = {}) => out.push({ from: i, to, ...x });
    if (k === 'P') {
      const d = t === 'w' ? -1 : 1, start = t === 'w' ? 6 : 1, last = t === 'w' ? 0 : 7;
      const push = to => { if (to >> 3 === last) for (const q of 'QRBN') add(to, { promo: q }); else add(to); };
      const i1 = at(f, r + d);
      if (i1 >= 0 && !b[i1]) { push(i1); const i2 = at(f, r + 2 * d); if (r === start && !b[i2]) add(i2); }
      for (const df of [-1, 1]) {
        const j = at(f + df, r + d);
        if (j < 0) continue;
        if (b[j] && b[j][0] === o) push(j); else if (j === s.ep) add(j, { ep: 1 });
      }
    } else if (k === 'N' || k === 'K') {
      for (const [a, c] of k === 'N' ? N : K) { const j = at(f + a, r + c); if (j >= 0 && (!b[j] || b[j][0] === o)) add(j); }
      if (k === 'K' && i === (t === 'w' ? 60 : 4) && !attacked(b, i, o)) {
        const ks = t === 'w' ? 'K' : 'k', qs = t === 'w' ? 'Q' : 'q';
        if (s.castle.includes(ks) && !b[i + 1] && !b[i + 2] && b[i + 3] === t + 'R' && !attacked(b, i + 1, o)) add(i + 2, { castle: 'K' });
        if (s.castle.includes(qs) && !b[i - 1] && !b[i - 2] && !b[i - 3] && b[i - 4] === t + 'R' && !attacked(b, i - 1, o)) add(i - 2, { castle: 'Q' });
      }
    } else {
      for (const [a, c] of DIRS[k]) {
        let x = f + a, y = r + c, j;
        while ((j = at(x, y)) >= 0) {
          if (b[j]) { if (b[j][0] === o) add(j); break; }
          add(j); x += a; y += c;
        }
      }
    }
  }
  return out;
}

export function make(s, m) {
  const b = s.board.slice(), p = b[m.from], t = s.turn;
  let cap = b[m.to];
  b[m.to] = m.promo ? t + m.promo : p; b[m.from] = null;
  if (m.ep) { b[m.to + (t === 'w' ? 8 : -8)] = null; cap = 1; }
  if (m.castle === 'K') { b[m.to - 1] = b[m.to + 1]; b[m.to + 1] = null; }
  if (m.castle === 'Q') { b[m.to + 1] = b[m.to - 2]; b[m.to - 2] = null; }
  const gone = (RIGHTS[m.from] || '') + (RIGHTS[m.to] || '');
  return {
    ...s, board: b, turn: other(t),
    castle: s.castle.split('').filter(c => !gone.includes(c)).join(''),
    ep: p[1] === 'P' && Math.abs(m.to - m.from) === 16 ? (m.from + m.to) / 2 : -1,
    half: p[1] === 'P' || cap ? 0 : s.half + 1,
  };
}

export const inCheck = s => attacked(s.board, s.board.indexOf(s.turn + 'K'), other(s.turn));
export function legalMoves(s) {
  const t = s.turn;
  return pseudo(s).filter(m => { const n = make(s, m); return !attacked(n.board, n.board.indexOf(t + 'K'), other(t)); });
}
export const legalSteps = s => legalMoves(s).map(m => ({ from: m.from, to: m.to, ...(m.promo && { promo: m.promo }) }));

export function outcome(s) {
  if (s.over) return s.over;
  if (!legalMoves(s).length) return inCheck(s) ? { winner: other(s.turn), reason: 'checkmate' } : { winner: null, reason: 'stalemate' };
  if (s.half >= 100) return { winner: null, reason: 'fifty-move rule' };
  const rest = s.board.filter(p => p && p[1] !== 'K');
  if (!rest.length || (rest.length === 1 && 'BN'.includes(rest[0][1]))) return { winner: null, reason: 'insufficient material' };
  if ((s.positions?.[positionKey(s)] || 0) >= 3) return { winner: null, reason: 'threefold repetition' };
  return null;
}

export function san(s, step) {
  if (step.resign) return 'resigns';
  if (step.acceptDraw) return '½–½';
  const moves = legalMoves(s), move = moves.find(m => m.from === step.from && m.to === step.to && m.promo === step.promo);
  if (!move) return chess.serialize(step);
  const piece = s.board[move.from], type = piece[1], capture = !!s.board[move.to] || (type === 'P' && (move.from & 7) !== (move.to & 7));
  let text;
  if (move.castle === 'K') text = 'O-O';
  else if (move.castle === 'Q') text = 'O-O-O';
  else {
    text = type === 'P' ? (capture ? 'abcdefgh'[move.from & 7] : '') : type;
    if (type !== 'P') {
      const rivals = moves.filter(m => m.to === move.to && m.from !== move.from && s.board[m.from] === piece);
      if (rivals.length) {
        const sameFile = rivals.some(m => (m.from & 7) === (move.from & 7));
        const sameRank = rivals.some(m => (m.from >> 3) === (move.from >> 3));
        text += !sameFile ? 'abcdefgh'[move.from & 7] : !sameRank ? String(8 - (move.from >> 3)) : sqName(move.from);
      }
    }
    text += capture ? 'x' : '';
    text += sqName(move.to);
    if (move.promo) text += '=' + move.promo;
  }
  const next = chess.apply(s, step), result = outcome(next);
  if (result?.reason === 'checkmate') text += '#';
  else if (inCheck(next)) text += '+';
  if (step.offer) text += '=';
  return text;
}

export const chess = {
  id: 'chess', mode: 'turn-based', players: { min: 2, max: 2 },
  initial, outcome, legalSteps, inCheck, san,
  validate(s, step, actor) {
    if (!step || typeof step !== 'object') return { ok: false, error: 'bad step' };
    if (outcome(s)) return { ok: false, error: 'game over' };
    if (step.acceptDraw === true) return s.drawOffer && actor === other(s.drawOffer) && actor === s.turn
      ? { ok: true } : { ok: false, error: 'no draw offer to accept' };
    if (step.resign) return step.resign === actor ? { ok: true } : { ok: false, error: 'wrong seat' };
    if (step.offer !== undefined && step.offer !== true) return { ok: false, error: 'bad draw offer' };
    if (actor !== s.turn) return { ok: false, error: 'not your turn' };
    const ok = legalMoves(s).some(m => m.from === step.from && m.to === step.to && m.promo === step.promo);
    return ok ? { ok } : { ok: false, error: 'illegal move' };
  },
  apply(s, step) {
    if (step.acceptDraw) return { ...s, rev: s.rev + 1, over: { winner: null, reason: 'draw agreement' }, drawOffer: null };
    if (step.resign) return { ...s, rev: s.rev + 1, over: { winner: other(step.resign), reason: 'resignation' } };
    const m = legalMoves(s).find(m => m.from === step.from && m.to === step.to && m.promo === step.promo);
    if (!m) throw new Error('illegal step');
    const next = { ...make(s, m), rev: s.rev + 1, drawOffer: step.offer ? s.turn : null };
    const key = positionKey(next);
    next.positions = { ...s.positions, [key]: (s.positions?.[key] || 0) + 1 };
    return next;
  },
  serialize: st => (st.resign ? `resign-${st.resign}` : st.acceptDraw ? 'draw-accepted' : `${st.from}-${st.to}${st.promo || ''}${st.offer ? '-draw-offer' : ''}`),
  digest: positionKey,
};
