import { t } from './i18n.js';
// Piece art: vector SVGs in public/img (wK.svg ... bP.svg). Replace the files, or point `src` elsewhere.
// Clear `src` to fall back to the coloured-square placeholder (`color`).
export const PIECE_ASSETS = {
  wK: { color: '#f2c14e', src: '/img/wK.svg' }, wQ: { color: '#f28ab2', src: '/img/wQ.svg' }, wR: { color: '#6ec6f2', src: '/img/wR.svg' },
  wB: { color: '#9be37f', src: '/img/wB.svg' }, wN: { color: '#f2a05c', src: '/img/wN.svg' }, wP: { color: '#f4f1e6', src: '/img/wP.svg' },
  bK: { color: '#9a6d00', src: '/img/bK.svg' }, bQ: { color: '#9c2f66', src: '/img/bQ.svg' }, bR: { color: '#1f6f9c', src: '/img/bR.svg' },
  bB: { color: '#2f8a3c', src: '/img/bB.svg' }, bN: { color: '#b25a14', src: '/img/bN.svg' }, bP: { color: '#2b2b2b', src: '/img/bP.svg' },
};
export const PIECE_NAMES = { K: 'King', Q: 'Queen', R: 'Rook', B: 'Bishop', N: 'Knight', P: 'Pawn' };
export function pieceEl(code) {
  const a = PIECE_ASSETS[code], name = `${code[0] === 'w' ? t('color.white') : t('color.black')} ${t('piece.' + PIECE_NAMES[code[1]])}`;
  const el = document.createElement(a.src ? 'img' : 'span');
  el.className = 'chip'; el.title = name; el.setAttribute('aria-label', name); el.draggable = false;
  if (a.src) { el.src = a.src; el.alt = name; } else el.style.background = a.color;
  return el;
}
