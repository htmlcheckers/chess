import { chess, initial, legalMoves, make } from '../public/core/chess.js';
const perft = (s, d) => d === 0 ? 1 : legalMoves(s).reduce((n, m) => n + perft(make(s, m), d - 1), 0);
const cases = [
  ['start', undefined, 3, 8902],
  ['kiwipete', 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -', 3, 97862],
  ['endgame', '8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -', 4, 43238],
];
let bad = 0;
for (const [name, fen, d, want] of cases) {
  const got = perft(initial(fen ? { fen } : {}), d);
  console.log(got === want ? 'ok  ' : 'FAIL', name, got, want); if (got !== want) bad++;
}
let repeated = initial();
for (const [from, to] of [[62,45],[6,21],[45,62],[21,6],[62,45],[6,21],[45,62],[21,6]]) {
  repeated = chess.apply(repeated, { from, to });
}
const repetition = chess.outcome(repeated)?.reason === 'threefold repetition';
console.log(repetition ? 'ok  ' : 'FAIL', 'threefold repetition'); if (!repetition) bad++;
const epDiffers = chess.digest(initial({ fen: '4k3/8/8/8/3pP3/8/8/4K3 b - e3' })) !==
  chess.digest(initial({ fen: '4k3/8/8/8/3pP3/8/8/4K3 b - -' }));
const uncapturableEpMatches = chess.digest(initial({ fen: '4k3/8/8/8/8/8/8/4K3 b - e3' })) ===
  chess.digest(initial({ fen: '4k3/8/8/8/8/8/8/4K3 b - -' }));
console.log(epDiffers && uncapturableEpMatches ? 'ok  ' : 'FAIL', 'en passant repetition key');
if (!epDiffers || !uncapturableEpMatches) bad++;
process.exit(bad ? 1 : 0);
