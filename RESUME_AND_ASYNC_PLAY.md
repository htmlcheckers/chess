# Resume and asynchronous play

How to let a player go offline and come back later, with the game persisted on the server,
so a game can be played asynchronously or resumed live when both players are connected.
This is a design and implementation plan for the current codebase (`src/index.js`,
`src/lobby.js`, `public/app/session.js`, `public/app/main.js`). Terms (`flushWs`,
`serverLen`, `reconcile`, `hello`, `closeLink`) refer to existing code.

## 1. Goals

1. A game survives either player (or both) leaving, for days, not just 24 h.
2. A player who returns, even on another tab or after a reload, resumes the exact position
   from the server, and can move if it is their turn while the opponent is away.
3. If both are online, the game continues live over WebRTC with WebSocket fallback, as now.
4. The signed step log stays the single source of truth (layering rule 5). No game state
   that is not derivable from the log, except explicit room metadata.
5. A player can find their games again ("My games") and gets told when it is their turn.

Non-goals for the first iteration: ratings, spectating archived games at scale, full accounts.

## 2. What already works

- The room Durable Object stores `{seats, log, sigs}` in `room` and survives hibernation.
- Same identity (`pid`) reconnecting gets the same seat.
- `hello` returns `log`, `sigs`, `pubs`; the client verifies every signature and
  `reconcile` picks `continue | push | server | conflict`.
- A player can already move while the opponent is offline: with no active link,
  `afterStep` calls `flushWs`, the room validates and stores it.
- The room accepts steps from either seated player if the signature matches the side to move.

So the baseline "A leaves, B moves, A returns" mostly works. The gaps below are what stops it
being a reliable feature.

## 3. Gaps in the current code

| # | Gap | Where | Consequence |
|---|-----|-------|-------------|
| 1 | In RTC mode the room log is deliberately stale (only flushed on link drop and game end) | `afterStep`, `closeLink` | If both tabs die together, the unflushed moves exist only in localStorage |
| 2 | 24 h retention, reset on every connect, then `deleteAll()` | `RETENTION_MS`, `GameRoom.alarm` | Games vanish; abandoned rooms can be kept alive just by connecting |
| 3 | `chess:last` remembers one game; `resume()` only knows that | `main.js` | No way to find other games or games started on another device |
| 4 | Lobby `active` map allows one room per player and is freed when the last socket closes | `Lobby.fetch` attach/detach | Presence is confused with membership. A returning player can be blocked (409) because they joined another room meanwhile |
| 5 | Rooms are created implicitly by connecting to any valid id | `index.js` router | With long retention this is a storage abuse vector |
| 6 | Seat and keys live only in `localStorage` (`chess:key`) | `identity.js` | Clearing storage or switching device loses the seat permanently |
| 7 | UI shows "Waiting for your opponent. Share the link below." whenever `peers < 2` | `main.js render` | Wrong for a started game whose opponent is just away |
| 8 | No notification that it is your turn | n/a | Async play is unusable without checking manually |
| 9 | No timeout or forfeit | n/a | A game can be stalled forever by one side |

## 4. Design overview

- **The Durable Object storage is the durable layer.** No extra database is needed for game
  state. A second kind of Durable Object (`Player`, keyed by `pid`) is the index of a
  player's games.
- **Membership is separate from presence.** A seat belongs to a player until the game ends or
  expires. Sockets only say who is online right now.
- **Durability is a room setting**: `lazy` (bounded write-behind while on WebRTC) or `strict`
  (every move also reaches the server). Async games use `strict`.
- **Rooms have an explicit lifecycle** (`open → active → finished → deleted`) with different
  retention per state, driven by one alarm.
- **Return paths**: invite link, "My games" list, push notification. All end in the same
  `hello` reconcile that exists today.

## 5. Durable log while on WebRTC

Today the room log only advances over the WebSocket, so a WebRTC game can be ahead of the
server by many moves. Two policies, chosen per room.

### 5.1 `lazy` (live casual games)

Bound the staleness instead of removing it. Flush when any of these is true:

1. `log.length - serverLen >= LAG_MAX` (suggest 4).
2. The link closes (already done in `closeLink`).
3. The page is hidden or closing: `visibilitychange` to hidden, `pagehide`.
4. The game ends, a draw is offered or accepted, a resign happens (already done for the result).
5. A player's WebSocket closes while the link is still up (the peer still has the signed steps).

Sketch in `RemoteOpponent`:

```js
const LAG_MAX = 4;
afterStep(rev, local) {
  // ...existing send logic...
  if (s.seat && this.rtcActive && s.log.length - this.serverLen >= LAG_MAX) this.flushWs();
}
connect() {
  // ...existing...
  this.onHide = () => { if (document.visibilityState === 'hidden') this.flushWs(); };
  document.addEventListener('visibilitychange', this.onHide);
  addEventListener('pagehide', () => this.flushWs());
}
```

Also stop re-sending the same range while waiting for `stored`:

```js
flushWs() {
  // track this.sentLen; only send [max(serverLen, sentLen), log.length)
  // reset sentLen = serverLen on ws reconnect or on an `err`
}
```

Either player can flush the other's signed steps (the room already allows that), so as long
as one player is alive the tail is saved. Worst case, both die at once and you lose at most
`LAG_MAX - 1` moves from the server, and each player's local record still has them. When
either returns, `reconcile` returns `push` and the missing steps are uploaded.

Optional server nudge: players report `{t:'transport', mode, len}`; if `len - log.length >
LAG_MAX + 2` the room replies `{t:'flush'}`. This covers a client that never flushes.

### 5.2 `strict` (async and ranked)

Dual-write: every local move is sent over the link for speed **and** over the WebSocket for
durability. The room already treats duplicates as idempotent, so no server change is needed.

```js
afterStep(rev, local) {
  if (local) {
    if (this.rtcActive) { /* send over link + ack timer, as now */ }
    if (this.strict || !this.rtcActive) this.flushWs();
  }
}
```

Cost: one small WebSocket message per move. In `strict` mode the room log is never more than
one move behind and the opponent link is only a latency optimisation.

`strict` is set at room creation and stored in `meta.durability`; `hello` returns it.

## 6. Room lifecycle, metadata and retention

Add a `meta` key beside `room` (keep `room` as is for compatibility; migrate lazily):

```js
meta = {
  v: 2,
  status: 'open' | 'active' | 'finished',
  mode: 'live' | 'async',
  durability: 'lazy' | 'strict',
  created, updated,               // ms
  expireAt,                       // when the alarm deletes the room
  deadline: null,                 // ms, see section 11
  names: { w, b },                // display names, sanitised
  lastSeen: { w, b },             // ms, updated when a seat's last socket closes
  result: null,                   // copy of outcome() when finished, for listings only
}
```

| Status | Meaning | Retention after last relevant event |
|--------|---------|--------------------------------------|
| `open` | one seat taken, waiting for the second | 24 h from creation |
| `active` | both seats taken, game in progress | 30 days since the last accepted step |
| `finished` | `outcome(state)` is non-null | 7 days (so players can review) |

**What extends `expireAt`:** accepted steps and seat claims only. Connecting, spectating or
sending chat must not extend it, otherwise abandoned games live forever.

One alarm drives everything:

```js
async alarm() {
  const meta = await this.meta(), now = Date.now();
  if (meta.deadline && now >= meta.deadline) return this.onTimeout(meta);   // section 11
  if (now >= meta.expireAt) return this.destroy(meta);
  await this.ctx.storage.setAlarm(Math.min(meta.expireAt, meta.deadline ?? Infinity));
}
async destroy(meta) {
  // close sockets, remove the game from both Player indexes, then deleteAll()
}
```

`GameRoom.fetch` and the step path call a small `touch(meta, kind)` helper that sets status,
`updated`, `expireAt` and reschedules the alarm.

The state transitions are: first seat claimed → `open`; second seat claimed → `active`; a
persisted batch whose replay has `outcome()` → `finished`.

## 7. Player index and "My games"

### 7.1 `Player` Durable Object

One instance per player: `env.PLAYER.get(env.PLAYER.idFromName(pid))`. Add the binding and a
migration in `wrangler.toml`. Storage key `games`:

```js
games = { [rid]: { seat, status, turn, updated, opp: 'Name', last: 'Nf3' } }
```

Internal API (called by the room, not by browsers):

| Request | Purpose |
|---------|---------|
| `POST /internal/game/upsert` `{rid, seat, status, turn, updated, opp, last}` | Called on seat claim, on every persisted batch, on finish. Returns 409 if adding a new game would exceed `MAX_GAMES` |
| `POST /internal/game/remove` `{rid}` | Called by `destroy()` or when the player leaves |

Public API (HTTP, `Authorization: Bearer <token>`):

| Request | Purpose |
|---------|---------|
| `GET /api/me/games` | List, newest activity first, with `turn === seat` flagged |
| `POST /api/me/push` | Register a push subscription (section 10) |

The Worker verifies the token, then forwards to the player's DO. An optional WebSocket
`/api/me/ws` can push `{t:'game', ...}` updates to an open "My games" screen.

### 7.2 Replace the Lobby `active` map

Remove `/internal/room/attach|detach` from `lobby.js` and the attach call in `GameRoom.fetch`.
The "one online room per player" rule becomes "at most `MAX_GAMES` (suggest 10) unfinished
games per player", enforced atomically by `Player` on `upsert`. This also fixes gap 4: leaving
the page no longer frees or blocks anything.

The Lobby keeps only public listings and matchmaking. A listing is withdrawn when its room's
second seat is claimed (the Lobby already deletes it on `claim`/`quick`).

### 7.3 Explicit room creation

```
POST /api/rooms  {name, mode: 'live'|'async', durability}  ->  {rid}
```

The Worker generates `rid` server-side, calls `Player.upsert` (cap check), then
`GameRoom.init(rid, meta)`. `GameRoom.fetch` returns 404 if `meta` does not exist, so random
ids can no longer create rooms (gap 5). Joining by invite link still claims the second seat
and also goes through `Player.upsert`, so the joiner is capped too.

## 8. Resume flows

**A. Both online.** Unchanged: signalling over the single WebSocket, WebRTC when both links are
confirmed, WebSocket fallback.

**B. Opponent goes away.**
1. The room sees the socket close, sets `meta.lastSeen[seat]`, broadcasts presence.
2. The remaining player's link fails; `closeLink` flushes the tail (including the away
   player's signed steps).
3. UI shows "Opponent is away (last seen 2 h ago)". If it is the remaining player's turn they
   can move; the move goes over the WebSocket and the room stores it.
4. `Player.upsert` records the new turn for the away player and, if subscribed, a push is
   sent (section 10).

**C. Player returns, any device that has their key.**
1. Open the invite link, `#join=<rid>`, or pick the game from "My games".
2. `GET /api/me/games` is refreshed; the client opens the room WebSocket.
3. `hello` carries `log`, `sigs`, `pubs`, `meta`. `verifyLog` checks every signature.
4. `reconcile`: `server` (typical: replay the server log), `push` (local was ahead, e.g. a
   lazy-mode tail), or `continue`. A fresh browser with the same key has no local record, so it
   takes `server`.
5. If the opponent is online, `peers` reaches 2 and the link negotiation starts: live play
   resumes. If not, the player can move and leave again.

**D. Both away, game open.** Nothing runs. The DO is evicted; storage and the alarm remain.
Either player returning follows C.

**E. Local state is behind, or ahead.** Covered by `reconcile`. A genuine `conflict`
(different move at the same `rev`) can only come from a forged or corrupted record. Keep
`freeze` but add a "Discard local copy and load the server game" action instead of a dead end.

**F. Same player in two tabs.** Both sockets share `pid` and the seat. Steps are idempotent on
the server, so no fork is possible, but local logs can lag. On `visibilitychange` to visible,
send `{t:'sync'}`. Optionally use a `BroadcastChannel` so only one tab holds the live link.

## 9. Protocol changes

Client to server: none required for the basic flow. Optional: `transport` gains `len`.

Server to client:

| Message | Change |
|---------|--------|
| `hello` | add `meta: {status, mode, durability, names, lastSeen, deadline, result}` |
| `peers {n}` | replace with `presence {w: bool, b: bool, lastSeen: {w, b}}` so the UI can say who is away and since when |
| `meta` | new, broadcast when status, names or deadline change |
| `flush` | optional nudge, section 5.1 |

Storage: add `meta` (section 6). Keep `room`. Add `version` and migrate on first load
(`meta` absent means status `active` if two seats, else `open`, `expireAt = now + TTL`).

`ARCHITECTURE.md` must be updated: room protocol, lifecycle, the new `Player` DO and the
removal of the Lobby `active` map.

## 10. Notifications

An async game needs a nudge. Options, cheapest first:

1. **"My games" polling or `/api/me/ws`.** Shows a "your move" badge when the page is open.
2. **Web Push** (recommended). Add `public/sw.js`, a "Notify me" button, `POST /api/me/push`
   storing the subscription in `Player`. When the room persists a step and the other seat has
   no connected socket, it asks `Player` to push `{rid, title: "Your move"}`. Rules:
   - Payload carries no moves or names, only the room id and a generic text.
   - Coalesce: at most one push per game per 10 minutes.
   - Drop subscriptions that answer 404 or 410.
   - Workers can do VAPID (ES256 JWT) and `aes128gcm` payload encryption with WebCrypto
     (about 100 lines), or use a small library. That would break the "no dependencies" rule in
     `ARCHITECTURE.md`, so decide explicitly.
   - iOS delivers web push only to an installed PWA; add a manifest.
3. **Email or chat webhook.** Needs an address or token; skip unless wanted.

## 11. Timeouts and forfeits

Without them a player can stall a game forever. Keep determinism: `core/` cannot read a clock,
and layering rule 5 says results come from the log. So a timeout is a **server-signed step**.

1. Core: new step `{timeout: 'w'|'b'}` (the side that ran out). `validate` accepts it only when
   `actor === 'server'` and the game is not over; `apply` sets `over = {winner: other, reason:
   'timeout'}`. `serialize` gives `timeout-w`.
2. Server: a secret `SERVER_SIGNING_KEY` (ECDSA P-256 JWK). Its public key is returned in
   `/api/config` and in `hello.pubs.server`.
3. `meta.deadline = lastStepAt + perMoveMs` (suggest 3 days for async), reset on every accepted
   step. When the alarm fires and the deadline passed, the room appends the signed timeout
   step and broadcasts it like any step, status becomes `finished`.
4. Client: in `verifyLog` and `onStep`, derive `by` for a timeout step as `'server'` and verify
   against `pubs.server`. Players cannot submit it (`accept` rejects `timeout` from sockets).
5. The same `deadline` mechanism later serves real clocks (the "Time controls" TODO).

Clients trust the server clock for timeouts. That is acceptable here and should be stated in
`ARCHITECTURE.md`.

## 12. Identity continuity

A seat is bound to `pid`, derived from a key stored in `localStorage`. Losing it loses the
seat. Ordered options:

1. **Export and import identity** (small). Download the JWK, or an encrypted copy protected by a
   passphrase (PBKDF2 + AES-GCM), and an "Import identity" action. Show a one-time warning on
   the first online game.
2. **Passkeys (WebAuthn)** as an optional account. The server stores a credential id mapped to
   a stable `pid`. On a new device the user authenticates, the browser makes a new ECDSA key,
   and the server adds it to that player's key history.
3. **Email magic link.** Needs an email provider.

Options 2 and 3 require two code changes:
- `pid` stops being a hash of the key; it is assigned at account creation (`issue()` takes it).
- Seats store a key history, `seats[s].keys = [{pub, fromRev}]`. `verifyLog` and
  `accept` choose the key by `rev`, so old signatures stay valid after rotation.

## 13. Abuse and limits

- Rooms only via `POST /api/rooms`, rate limited per IP with a second Cloudflare rate-limit
  binding (the session limiter is for tokens).
- `MAX_GAMES` unfinished games per player, enforced in `Player`.
- Retention extends only on steps and seat claims (section 6).
- Cap log size stays at `MAX_LOG`; a finished game is not extendable.
- Push and name fields are sanitised; subscriptions capped per player.
- Spectators of async games get the `hello` snapshot and WebSocket step broadcasts only; WebRTC
  relays require both players online and are unaffected.

## 14. Client changes

- `main.js`: replace `chess:last` with a "My games" list (turn flag, opponent, last move time,
  Resume, Leave). Keep `chess:last` only as a convenience.
- Status text from `presence` and `meta`: "Opponent is away (last seen …). You can move now" vs
  "Waiting for your opponent. Share the link below" only when status is `open`.
- `RemoteOpponent`: `LAG_MAX` and hide/pagehide flushes (lazy), always-flush (strict),
  `presence` handling, sync on tab visible.
- `session.js` `GameSession.restore`: unchanged. Local records stay a cache; the server wins on
  `server`.
- Add a "Saved" indicator driven by `stored` (optional).
- A "Discard local copy" action on `conflict`.
- Warn about identity loss (section 12) and a way to export it.

## 15. Rollout phases

| Phase | Scope | Result |
|-------|-------|--------|
| 1 Durability | `meta`, lifecycle + retention + alarm, `touch`, `lastSeen`, `presence`, lazy flush policy (`LAG_MAX`, hide/pagehide), strict dual-write, status texts | Games survive offline players for days; no stale-tail data loss beyond a bounded window |
| 2 Index | `Player` DO, `POST /api/rooms`, `GET /api/me/games`, caps, remove Lobby `active`, "My games" UI | Players can find and resume any game; room creation is controlled |
| 3 Notifications | `sw.js`, subscriptions, push on persisted step | Real async play |
| 4 Timeouts | server key, `timeout` step in core, deadline alarm | No stalled games |
| 5 Identity | export/import; later passkeys and key history | Seats survive device loss |
| 6 Review | keep finished rooms 7 days, export PGN; optional archive in R2 or D1 | Rejoin finished games (existing TODO) |

Phases 1 and 2 are the minimum for "resume later". Each phase is shippable alone.

## 16. Tests

Use `@cloudflare/vitest-pool-workers` (already a TODO) with real Durable Objects:

1. A plays 3 moves, disconnects; B joins later: `hello` has 3 steps; B moves; A reconnects and
   sees 4.
2. Lazy mode over a simulated link: 6 moves, `serverLen` never lags more than `LAG_MAX`; both
   sockets drop; one returns with a local record that is ahead: `push` restores the tail.
3. Link drop: the remaining player flushes steps signed by the away player.
4. Strict mode: the room log equals the local log after every move.
5. Expiry: `active` rooms survive 29 days and die at 30; connecting does not extend; a step
   does; finished rooms die at 7 days; `Player` index entries are removed.
6. Cap: the 11th unfinished game is rejected; finishing one frees a slot.
7. Unknown room id returns 404; second seat claim goes through `Player` cap.
8. Timeout: the alarm appends a server-signed step; a player-submitted `timeout` is rejected;
   clients verify it against `pubs.server`.
9. Two tabs, same `pid`: no fork, both converge after `sync`.
10. Key rotation: a log signed under key 1 then key 2 verifies.
11. Browser end-to-end (Playwright): the two-player flow with one page closed and reopened.

## 17. Decisions needed

1. Retention numbers (24 h / 30 d / 7 d above).
2. Default durability: `lazy` for live, `strict` for async. Is `strict` acceptable for all
   rooms to keep the model simple?
3. `MAX_GAMES` and per-move deadline for async (3 days?).
4. Web Push: implement VAPID directly or allow a dependency.
5. Identity route: export/import only, or passkeys now.
6. Keep finished games only 7 days, or archive permanently.
7. Do public (lobby) games support async, or only live?
