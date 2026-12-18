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
let offered = chess.apply(initial(), { from: 52, to: 36, offer: true });
const offerValid = offered.drawOffer === 'w' && chess.validate(offered, { acceptDraw: true }, 'b').ok;
offered = chess.apply(offered, { from: 12, to: 28 });
const declined = offered.drawOffer === null && !chess.outcome(offered);
const accepted = chess.apply(chess.apply(initial(), { from: 52, to: 36, offer: true }), { acceptDraw: true });
const drawAgreed = chess.outcome(accepted)?.reason === 'draw agreement';
console.log(offerValid && declined && drawAgreed ? 'ok  ' : 'FAIL', 'draw offer and acceptance');
if (!offerValid || !declined || !drawAgreed) bad++;
let sanState = initial();
const sanMoves = [[53,45],[12,28],[54,38],[3,39]].map(([from, to]) => {
  const step = { from, to }, text = chess.san(sanState, step);
  sanState = chess.apply(sanState, step); return text;
});
const sanOk = sanMoves.join(' ') === 'f3 e5 g4 Qh4#';
const disambiguationState = initial({ fen: '4k3/8/8/8/1N3N2/8/8/4K3 w - -' });
const disambiguationOk = chess.san(disambiguationState, { from: 33, to: 27 }) === 'Nbd5' &&
  chess.san(disambiguationState, { from: 37, to: 27 }) === 'Nfd5';
console.log(sanOk && disambiguationOk ? 'ok  ' : 'FAIL', 'algebraic notation', sanMoves, disambiguationOk);
if (!sanOk || !disambiguationOk) bad++;
process.exit(bad ? 1 : 0);
