import { initial, legalMoves, make } from '../public/core/chess.js';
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
process.exit(bad ? 1 : 0);
