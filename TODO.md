# Remaining tasks

Status: rules, computer opponent, private rooms, public lobby, quick match, signed identity
and signed steps are built. Rules and auth have unit tests. Nothing has been run end-to-end yet.

## Verify first
- [ ] Run `npm run dev` with two browsers: private invite, public listing, quick match, reconnect, resign.
- [ ] Deploy to a test Worker and set `SESSION_SECRET` (`npx wrangler secret put SESSION_SECRET`).
- [ ] Check the piece SVGs on the board at small sizes and on mobile.
- [ ] WebRTC: two players reach `Connected · WebRTC`, kill the channel mid-game and confirm fallback to WebSocket, then a spectator in both modes.

## Rules
- [x] Threefold repetition draw (needs position history in the state or log replay).
- [x] Draw offers and acceptance.
- [x] Standard algebraic notation (SAN) in the move list instead of coordinates.
- [ ] Time controls (clocks), with server-side timeout handling in the room.

## Security and abuse
- [x] Opponent client verifies step signatures (needs the other seat's public key in `hello`).
- [x] Token revocation or shorter lifetime; refresh on reconnect is already handled.
- [x] Replace the in-memory `/api/session` limiter with a Cloudflare rate-limit binding.
- [x] Turnstile (or similar) on session issue to slow bots.
- [x] Check the `Origin` header on WebSocket upgrades.
- [x] Per-player cap on concurrent rooms (the lobby already allows one listing per player).

## Multiplayer
- [ ] Ratings (Glicko-2 or openskill) keyed by player id, with rating-band matchmaking.
- [ ] Lobby: send list diffs only, add listing filters, shard the Lobby DO if one instance gets busy.
- [x] Spectators (read-only sockets).
- [x] Chat, with length and rate limits.
- [x] Optional WebRTC path with WebSocket relay as the fallback.
- [ ] RTC integration tests (two links plus a spectator; chat routing is unit-tested in `test/chat.js`).
- [ ] Chat catch-up for spectators that join a link late (no chat history today).
- [ ] Periodic `flushWs()` in RTC mode (for example every 10 moves) so the room log is not stale for long.
- [ ] Rejoin flow for a finished game (view result and move list from a link).

## Computer opponent
- [ ] Difficulty levels (deeper search, e.g. minimax with alpha-beta, run in a Web Worker).

## UI
- [x] Captured pieces display and material count.
- [x] Board coordinates (a-h, 1-8) and a flip-board button.
- [ ] Sounds, move animation, drag and drop.
- [ ] Rematch button after a game ends.
- [ ] Accessibility pass: keyboard move entry, screen-reader announcements for moves.

## Tests and tooling
- [ ] Durable Object integration tests (`@cloudflare/vitest-pool-workers`).
- [ ] Browser end-to-end test for the two-player flow (Playwright).
- [x] CI (run `npm test` on push).
