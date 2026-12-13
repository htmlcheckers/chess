// Piece art. Placeholder = a coloured square per piece. To use real images, set `src`
// (e.g. src: '/img/wK.svg'); any entry with a src is drawn as an <img> instead.
export const PIECE_ASSETS = {
  wK: { color: '#f2c14e', src: '' }, wQ: { color: '#f28ab2', src: '' }, wR: { color: '#6ec6f2', src: '' },
  wB: { color: '#9be37f', src: '' }, wN: { color: '#f2a05c', src: '' }, wP: { color: '#f4f1e6', src: '' },
  bK: { color: '#9a6d00', src: '' }, bQ: { color: '#9c2f66', src: '' }, bR: { color: '#1f6f9c', src: '' },
  bB: { color: '#2f8a3c', src: '' }, bN: { color: '#b25a14', src: '' }, bP: { color: '#2b2b2b', src: '' },
};
export const PIECE_NAMES = { K: 'King', Q: 'Queen', R: 'Rook', B: 'Bishop', N: 'Knight', P: 'Pawn' };
export function pieceEl(code) {
  const a = PIECE_ASSETS[code], name = `${code[0] === 'w' ? 'White' : 'Black'} ${PIECE_NAMES[code[1]]}`;
  const el = document.createElement(a.src ? 'img' : 'span');
  el.className = 'chip'; el.title = name; el.setAttribute('aria-label', name);
  if (a.src) { el.src = a.src; el.alt = name; } else el.style.background = a.color;
  return el;
}
