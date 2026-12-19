# Resume and asynchronous play (players hold the truth)

How to let a player go offline and come back later, play asynchronously, or resume live when
both are connected.

**Principle.** The players hold the source of truth: the signed step log plus the signed
record of who the two players are. The server keeps a copy only so that the two clients can
synchronise when one of them is offline and the other has already made the next move. It is a
mailbox and a signalling point, not an authority. If the server copy disappears, the game is
not lost, and either player can put it back.

This is a design and implementation plan for the current codebase (`src/index.js`,
`src/lobby.js`, `public/app/session.js`, `public/app/main.js`). Names such as `flushWs`,
`serverLen`, `reconcile`, `hello`, `closeLink`, `verifyLog` refer to existing code.

## 1. Goals

1. Either player (or both) can leave for days and the game continues from the same position.
2. A returning player gets the moves they missed from the server mailbox, and can move at once
   if it is their turn, even if the opponent is away.
3. When both are online the game runs live over WebRTC with WebSocket fallback, as now.
4. Losing the server copy (expiry, outage, bug) never loses a game while a player has the local
   record.
5. A player can find their games again ("My games") and is told when it is their turn.

Non-goals for the first iteration: ratings, large-scale archive, full accounts.

## 2. Trust model and invariants

Each client holds, per game, a **record**: `{genesis, log, sigs}` (section 5). Rules:

1. **Clients verify everything.** Every step is checked for legality (`def.validate`) and for a
   signature by the seat that played it, against keys fixed by the genesis. The server cannot
   forge a move because it holds no player key.
2. **A client never accepts server-asserted state without proof.** The server's log replaces
   the local log only when the local log is a verified prefix of it (`reconcile` action
   `server`). Outcomes come from replaying the log, never from server `meta`.
3. **The server can only withhold, delay or deny.** The design tolerates that: players can sync
   directly over WebRTC, and either can re-create the room from their record (section 7.4).
4. **Server validation is hygiene.** The room still replays and verifies each step to keep
   garbage out of the mailbox, and rejects bad input early. If it ever disagrees with both
   clients, the clients win and the room copy is simply stale.
5. **A step is delivered** once the opponent acknowledged it *after persisting it locally*, or
   the server mailbox stored it. A step that is delivered by neither must be uploaded.
6. **Expiry of the server copy is never destructive** while at least one player still has the
   record.

## 3. What already fits

- Both clients already verify every step and the full history (`verifyOpponentStep`,
  `verifyLog`) and `reconcile` only adopts the server log when local is a prefix.
- WebRTC mode deliberately leaves the room log behind: both players hold the steps and `ack`
  each other. Under this principle that is correct, not a bug (section 4).
- A player can already move while the opponent is offline: with no active link `afterStep`
  calls `flushWs`, and the room accepts steps from either seated player.
- On link loss `closeLink` calls `flushWs`, so the remaining player uploads the tail, including
  the away player's signed steps.
- Local persistence happens before sending (`play` → `append` → `persist`).

## 4. Gaps in the current code

| # | Gap | Where | Consequence |
|---|-----|-------|-------------|
| 1 | `persist()` swallows storage errors, and the peer `ack` does not depend on a successful write | `session.js` `store.save`, `onStep` | An ack can claim "delivered" for a step that was never saved |
| 2 | Local record is `localStorage` only, with no export, no restore | `store` | Clearing site data or eviction loses the player's copy |
| 3 | Opponent public keys come from `hello.pubs` each time (trust on every connect) | `onHello`, `peer` message | A malicious or buggy server could substitute a key and forge the opponent's moves |
| 4 | Signatures cover `rid:rev:step` only, not the previous position | `payload()` | A player can sign two different moves for the same `rev` and show each to a different party. It is not detectable as a proof |
| 5 | No record of who the players are, apart from the room's seat table | `room.seats` | If the room is deleted, the game cannot be re-created or verified from the clients alone |
| 6 | 24 h retention, extended by every connect, then `deleteAll()` | `RETENTION_MS`, `alarm` | Games vanish; abandoned rooms live as long as someone connects |
| 7 | `chess:last` remembers one game | `main.js` | No way to find other games |
| 8 | Lobby `active` map: one room per player, freed when the last socket closes | `Lobby.fetch` attach/detach | Presence is confused with membership; a returning player can get a 409 |
| 9 | Rooms are created implicitly by connecting to any valid id | `index.js` router | Storage abuse, worse with longer retention |
| 10 | Seat and key live only in `localStorage` (`chess:key`) | `identity.js` | The player's key is their identity; losing it loses the seat |
| 11 | UI says "Waiting for your opponent. Share the link below." whenever `peers < 2` | `main.js render` | Wrong for a started game whose opponent is only away |
| 12 | No notification of "your move" | n/a | Async play is unusable without polling |
| 13 | No timeout or forfeit | n/a | A game can be stalled forever |

## 5. The self-certifying game record

Make the record verifiable by a client with no server help.

### 5.1 Genesis

A countersigned statement of the two players and the game settings. It is created when the
second player joins.

```js
offer  = sign_w({ v: 1, rid, game: 'chess', w: pubW, cfg, created })        // creator, at room creation
accept = sign_b({ v: 1, rid, offerHash: H(offer), b: pubB })               // joiner, at join
genesis = { offer, accept }
```

- `cfg` holds the settings that affect validity (`mode: 'live' | 'async'`, optional per-move
  deadline, starting FEN if ever allowed).
- Both clients store the genesis locally; the room stores a copy and returns it in `hello`.
- Clients verify both signatures and then **pin** the two public keys in the local record.
  After that `hello.pubs` and `peer` messages are compared with the pinned keys; a mismatch
  freezes the game with a clear error (gap 3).
- The invite link carries a fingerprint of the creator's key
  (`#join=<rid>&k=<first 12 chars of base64url(SHA-256(pubW))>`), so the joiner can check the
  creator. The creator learns the joiner's key from the room (trust on first use). The server
  cannot later swap it, because the `accept` signature binds it. It could at most seat a fake
  joiner at join time, which is a denial of service, not a forged game.

### 5.2 Hash-chained signatures

```js
head[-1] = H('chess:' + rid + ':' + H(genesis))
head[n]  = H(head[n-1] + ':' + serialize(step[n]))
sig[n]   = sign(`${rid}:${n}:${head[n]}`)          // replaces `${rid}:${rev}:${serialize(step)}`
```

Effects:

- A signature commits to the whole history, so a step cannot be replayed into a different game
  or a different position.
- **Equivocation is provable.** Two valid signatures by the same key over different heads at the
  same `rev` are evidence the player signed two moves. Today `conflict` only freezes the game.
- Cheap fork detection: `ready`, `hello` and `ack` carry `head` as well as `len`. Peers with the
  same `len` and different `head` have forked; show the evidence and freeze.
- Clients never need to trust the order the server relays, only the chain.

Migration: add `v` to the record and the room; no game is deployed yet, so switching the
signature payload is cheap now and expensive later. Do it in phase 0.

### 5.3 Merge rule

With no equivocation the logs of the two players and the server are always prefixes of one
another, so merging is "take the longest log that verifies". The existing `reconcile` already
does this (`push`, `server`, `continue`). `conflict` is reserved for real forks and is the only
case that needs a human.

## 6. Delivery rule (replaces "lazy vs strict")

Under the principle, the room log may lag in WebRTC mode as long as **both players hold the
step**. The rule is delivery-based, not count-based:

```js
// highest number of steps the opponent has acked; an ack means "verified AND persisted"
this.peerLen = Math.max(this.peerLen, rev + 1);

needsUpload() { return this.s.log.length > Math.max(this.serverLen, this.peerLen); }
```

- Mover persists locally, then sends the step on the active link and waits for the peer `ack`
  (already 4 s).
- Acked: delivered, nothing to upload. The server stays behind and that is fine.
- Not acked within 4 s, link closed, or no link: `flushWs` uploads the **whole gap**
  `[serverLen, log.length)` (the room only accepts a contiguous tail).
- The receiver sends `ack` only after `persist()` succeeded. Make `store.save` return a boolean
  and skip the ack on failure, so the sender falls back to the mailbox (gap 1).
- Also flush on `pagehide` and when the tab becomes hidden if `needsUpload()`, because a tab
  that disappears mid-flight is the one case where the peer may not have the step yet.
- When the opponent returns after being away: `hello` brings the missing steps from the
  mailbox, the client verifies and persists them, then reports `ack {len, head}` to the room
  (section 7.2).

So there is no strict/lazy setting. Optional `backup` upload (flush every N moves even when
delivered) can be offered later to insure against both players losing local storage.

### 6.1 Both tabs die at once

Each player's record was persisted (locally) before sending, and the receiver persisted before acking.
Nothing is lost. When either returns, `reconcile` runs against whatever the room has:
`push` (the room is behind) or `continue`.

### 6.2 What is left to lose

Only a player who loses their local storage **and** whose steps were never uploaded **and**
whose opponent also loses theirs. Section 8 shrinks even that.

## 7. The server as a mailbox

### 7.1 Room lifecycle and metadata

Add a `meta` key beside `room` (keep `room`; migrate lazily):

```js
meta = {
  v: 2,
  status: 'open' | 'active' | 'finished',
  cfg,                           // copy of genesis cfg
  genesis,                       // copy, returned in hello
  created, updated, expireAt,
  acks: { w: {len, head}, b: {len, head} },   // what each seat reports holding and having verified
  lastSeen: { w, b },            // ms, set when a seat's last socket closes
  deadline: null,                // section 11
  names: { w, b },
}
```

| Status | Meaning | Server copy lifetime |
|--------|---------|----------------------|
| `open` | one seat taken, waiting for the second | 24 h from creation |
| `active` | both seats taken | 30 days since the last accepted step |
| `finished` | `outcome(state)` is non-null | 24 h once both seats acked the final head, otherwise 30 days |

**Mailbox shrink (optional, recommended):** when both seats' acks equal the log head and the
game is idle, `expireAt = min(expireAt, now + 7 days)`. The copy is then pure backup, and
expiry is harmless because of section 7.4.

What extends `expireAt`: accepted steps and seat claims only. Connecting, spectating, chat and
acks must not, otherwise abandoned games live forever.

One alarm drives everything:

```js
async alarm() {
  const meta = await this.meta(), now = Date.now();
  if (meta.deadline && now >= meta.deadline) await this.markDeadline(meta);   // section 11
  if (now >= meta.expireAt) return this.destroy(meta);
  await this.ctx.storage.setAlarm(Math.min(meta.expireAt, meta.deadline ?? Infinity));
}
```

`destroy` closes sockets, removes the game from both `Player` indexes, then `deleteAll()`.

### 7.2 Acks: knowing that the other side has it

New client message after every successful verify-and-persist from the server, and on every
step received over a link:

```js
{ t: 'ack', len, head }      // WebSocket; the room stores meta.acks[seat]
```

The room uses it to:

- show the mover "Delivered" vs "Waiting for opponent to pick it up" (`acks` in `meta` event),
- decide when the copy is only a backup (mailbox shrink),
- decide whether to send a push (section 10): the other seat has no socket and `acks` is behind.

The room never trusts an `ack` for game state. It is bookkeeping only.

### 7.3 Server-side validation stays

`onSteps`/`accept` keep replaying through the core and verifying signatures, now against the
genesis keys and the chained head. This stops junk and impersonation in the mailbox and gives
early errors. It is not what decides the game: clients verify again (invariant 4).

### 7.4 Restore: rebuild the server copy from a client

If the room is gone (expiry, outage, bug), a player with the record re-creates it:

```
POST /api/rooms/:rid/restore   { genesis, log, sigs }       Authorization: Bearer <token>
```

The Worker verifies:

1. both genesis signatures, `rid` matches, the token's `pid` is one of the two genesis keys;
2. the whole chain and every signature, replaying with `def.validate`;
3. the room does not already exist (otherwise normal `steps` upload applies).

It then creates `meta` from the genesis, seats from the genesis keys, stores the log, and
re-indexes both players. Nobody else can restore a room, because they cannot produce
signatures. The client triggers this automatically when it opens a room and gets 404 for a game
it holds locally.

If the opponent is online, they come back through the normal invite link or "My games" and the
room already exists; their client reconciles as usual.

### 7.5 Explicit creation

```
POST /api/rooms   { offer, name }   ->   { rid }
```

The Worker generates `rid`, verifies the `offer` signature, calls `Player.upsert` (cap check)
and `GameRoom.init(rid, meta)`. `GameRoom.fetch` returns 404 when `meta` is missing, so random
ids no longer create rooms (gap 9). Joining submits `accept`, which the room verifies against
`offerHash` before claiming the second seat (also through `Player.upsert`).

## 8. Durable local record

Because the clients are the truth, the local store has to be much better than a `localStorage`
key.

1. Move records to **IndexedDB** (`games` store keyed by `rid`), keep `localStorage` only for the
   key and small preferences. Call `navigator.storage.persist()` when the first online game
   starts.
2. `persist()` returns success; failures show a visible warning ("This browser cannot save the
   game. Moves are still sent to the server.") and force upload of every step.
3. **Export / import** a game: signed record as JSON, plus a PGN for people. Import re-verifies
   everything and, if the room is missing, calls restore (section 7.4).
4. **Export / import the identity key** (encrypted with a passphrase, PBKDF2 + AES-GCM). The
   key is the player's identity under this model, so back it up (section 13).
5. **Recovery from the opponent.** A client with the key but no local record can fetch the log
   from the mailbox, or, if the mailbox is gone, ask the opponent over the existing `need`
   message once both are connected. The only thing that cannot be recovered is the key itself.

The local list of records is the primary "My games" list. The server `Player` index (section 9)
is a convenience that adds cross-device discovery and notifications.

## 9. Player index (a cache, not a source of truth)

One `Player` Durable Object per `pid` (`idFromName(pid)`), new binding and migration in
`wrangler.toml`. Storage key `games`:

```js
games = { [rid]: { seat, status, turn, updated, opp: 'Name', last: 'Nf3' } }
```

Internal API, called by the room:

| Request | Purpose |
|---------|---------|
| `POST /internal/game/upsert` `{rid, seat, status, turn, updated, opp, last}` | On seat claim, on each persisted batch, on finish. Returns 409 if adding a new game would exceed `MAX_GAMES` |
| `POST /internal/game/remove` `{rid}` | When the room is destroyed or the player leaves |

Public API (`Authorization: Bearer <token>`):

| Request | Purpose |
|---------|---------|
| `GET /api/me/games` | Server-known games, newest activity first, `turn === seat` flagged |
| `POST /api/me/push` | Register a push subscription (section 10) |

The index can be wrong or lost. Clients merge it with the local records on startup; any game
found locally but missing in the index is re-registered by `restore` the next time it is opened.

Replace the Lobby `active` map (`/internal/room/attach|detach`, gap 8). "One online room per
player" becomes "at most `MAX_GAMES` (suggest 10) unfinished games per player", enforced
atomically in `Player.upsert`. Leaving a page no longer frees or blocks anything. The Lobby
keeps only public listings and matchmaking.

## 10. Notifications

The mailbox knows when a step reached the server and the other seat has no socket and has not
acked it. That is the moment to nudge.

1. **"My games" screen and `/api/me/ws`** push a "your move" badge when the app is open.
2. **Web Push** (recommended). Add `public/sw.js`, a "Notify me" button, `POST /api/me/push`
   storing the subscription in `Player`. Rules:
   - The payload carries no move or name, only the room id and generic text ("Your move").
   - At most one push per game per 10 minutes; drop subscriptions that answer 404 or 410.
   - Workers can do VAPID (ES256 JWT) and `aes128gcm` payload encryption with WebCrypto (about
     100 lines). A library would break the "no dependencies" convention; decide explicitly.
   - iOS delivers web push only to an installed PWA; add a manifest.
3. Email or a chat webhook: only if there is an address or token to use.

## 11. Timeouts and forfeits (server as a witness, not a judge)

The server cannot declare a result (invariant 2), but it can witness time. The result is still
a step in the log, and clients verify it.

1. Core: new step `{timeout: 'w'|'b', att}` meaning "side X ran out of time". `validate`
   accepts it only from the **other** side's seat when the game is not over. `serialize` is
   `timeout-w` (the attestation is carried but is not part of the signed string).
   `apply` sets `over = {winner: other, reason: 'timeout'}`.
2. The claimant asks the room for an attestation (`{t:'attest'}`). The room answers only if
   `now >= meta.deadline` and its `log.length` equals the claimant's `len`. It returns
   `att = {rid, rev, deadline, at, sig}`, signed with a Worker secret `SERVER_SIGNING_KEY`; the
   public key is in `/api/config` and `hello`.
3. The claimant appends and signs the `timeout` step like any step. The opponent's client
   verifies the step signature (chain), the attestation signature, and that `att.rev` equals the
   step's `rev` and `att.at >= att.deadline`. Without a valid attestation it rejects the step.
4. A server that lies can only produce a false *timeout attestation* (a clock lie), never a
   move. This is the one place the server is trusted, and only for time. State that in
   `ARCHITECTURE.md`.
5. Because the deadline is computed from the server's last accepted step, a room with a move
   deadline must see every step. For those rooms (`cfg.deadlineMs` set) always upload every
   move to the room in addition to the link (dual-write), otherwise the server clock would be
   behind and an early claim could be attested. The claimant's `len` check blocks the rest.
6. The `core/` stays pure: it never verifies signatures or reads clocks. Signature and
   attestation checks live in the session layer, like the step signatures today.

The same `meta.deadline` feeds real chess clocks later (the "Time controls" TODO).

## 12. Resume flows

**A. Both online.** Unchanged: single WebSocket for signalling, WebRTC when both links are
confirmed, WebSocket fallback. The server log may lag; both hold the record.

**B. Opponent goes away while I move.**
1. The room records `lastSeen`, broadcasts presence. My link fails or my move is not acked.
2. `flushWs` uploads the gap. The room verifies and stores it, and `Player.upsert` flags it as
   their turn.
3. My UI shows "Opponent is away (last seen 2 h ago). Your move is saved and waiting." Once
   their `ack` arrives: "Opponent has your move".
4. If a push subscription exists, the opponent is notified.

**C. Player returns, same device.**
1. Open "My games" or the invite link. The client loads the local record first and renders
   instantly, then opens the room WebSocket.
2. `hello` returns genesis, log, sigs, `meta`. The client verifies genesis and pinned keys, then
   the chain, then `reconcile`:
   - `server`: the mailbox has moves I missed. Verify, persist, then send `ack`.
   - `push`: I am ahead (for example I moved over a link that failed). Upload the tail.
   - `continue`: in sync.
3. If the opponent is online, `peers` reaches 2 and link negotiation starts. Otherwise I can
   move and leave again.

**D. Player returns on a new device.** They need the key (section 8, 13) and the room. The
mailbox supplies the record if it still exists; if not, the opponent supplies it over a link.

**E. The server copy is gone.** Client opens the room, gets 404, calls `restore` with its
record (section 7.4), and carries on. If both players are away, whoever returns first
restores the room; the other then reconciles normally.

**F. Forked logs.** Two valid, differently signed steps at the same `rev` and parent head are
equivocation evidence. Freeze, show the evidence, offer to export both records. Adjudication is
out of scope.

**G. Same player in two tabs.** Same `pid`; steps are idempotent in the room and chained, so no
fork. Tabs can lag; send `{t:'sync'}` on `visibilitychange` to visible. Optionally use
`BroadcastChannel` so one tab holds the live link.

**H. Server down.** Existing links keep working (the data channel does not need the server).
A player with no link can still read their record and review the game. Moves queue as
"not delivered" and upload when the server is back, because `needsUpload()` stays true.

## 13. Identity continuity

The player's key is their identity and their authority over the record. A seat is bound to
`pid`, derived from that key, so it has to survive device changes.

1. **Export and import** (phase 0): encrypted JWK file or QR; warn the user on the first online
   game that this is the only backup.
2. **Passkeys (WebAuthn)** as an optional account. The server stores a credential id mapped to a
   stable `pid`; a new device authenticates, makes a new ECDSA key, and the player registers it
   as a rotation.
3. **Email magic link**, only if an email provider is wanted.

For rotation under client truth, the player signs a **rotation certificate** with the old key
(or with the account credential when the old key is lost) naming the new key and the first
`rev` it applies to. The certificate is stored in the record next to the genesis. Clients verify
a signature at `rev` against the key valid at that `rev`. `pid` stops being a hash of the key
and becomes the stable id carried in the genesis. Mark this as phase 5; until then, key loss
means seat loss and the UI should say so.

## 14. Abuse and limits

- Rooms only through `POST /api/rooms`, rate limited per IP with a second rate-limit binding.
- `MAX_GAMES` unfinished games per player, enforced in `Player`.
- Restore is rate limited, needs a valid token, and a full verification of genesis and log
  (bounded by `MAX_LOG`, so cost is bounded).
- Retention extends only on steps and seat claims.
- Names, push endpoints and subscription counts sanitised and capped.
- Spectators of async games read the mailbox snapshot and receive step broadcasts over the
  WebSocket. They verify against the genesis keys like players do (this fixes the unverified
  spectator case permanently). WebRTC relays need both players online and are unaffected.

## 15. Client changes

- `identity.js`: key export/import; genesis offer/accept signing helpers.
- New `public/app/record.js`: IndexedDB store, export/import, `persist()` with success result,
  genesis verification and key pinning, chain helpers (`head`, `payload`).
- `session.js`:
  - `GameSession` holds `genesis` and `heads`; `persist()` returns a boolean.
  - `RemoteOpponent`: chained `payload`, `peerLen` and `needsUpload()`, ack only after persist,
    `head` in `ready`/`ack`/`hello`, `ack {len, head}` to the room, 404 → `restore`,
    `pagehide`/`visibilitychange` flush, fork detection, `presence` handling.
- `main.js`: "My games" list (turn flag, opponent, last move time, delivery state, Resume,
  Leave), status texts from `presence`/`meta`, "Discard local copy and reload from server"
  on a recoverable `conflict`, identity backup prompt.
- Keep `chess:last` only as a shortcut.

## 16. Protocol changes

| Direction | Message | Change |
|-----------|---------|--------|
| Server → client | `hello` | add `genesis`, `meta {status, cfg, lastSeen, acks, deadline, names}`; `pubs` is derived from genesis and only a hint |
| Server → client | `peers {n}` | replace with `presence {w, b, lastSeen}` |
| Server → client | `meta` | new; broadcast on status, acks, names, deadline change |
| Client → server | `ack {len, head}` | new, section 7.2 |
| Client → server | `attest` | new, section 11 |
| Peer ↔ peer | `ready`, `ack` | add `head` |
| HTTP | `POST /api/rooms`, `POST /api/rooms/:rid/restore`, `GET /api/me/games`, `POST /api/me/push` | new |

Server storage: `meta` added; `room` kept; version field and lazy migration.
`ARCHITECTURE.md` must be updated: truth model, genesis, chain, mailbox lifecycle, `Player` DO,
removal of the Lobby `active` map, timeout witness.

## 17. Rollout phases

| Phase | Scope | Result |
|-------|-------|--------|
| 0 Truth on the clients | genesis (offer/accept), hash chain and `v`, key pinning and `hello.pubs` check, IndexedDB record and `persist()` result, ack-after-persist, `peerLen` delivery rule, `pagehide` flush, key export/import | The game is self-certifying and survives server loss; no new server features needed |
| 1 Mailbox | `meta`, lifecycle and retention, acks, `presence`, status texts, restore endpoint | Offline play for days; expiry is harmless |
| 2 Index | `Player` DO, `POST /api/rooms`, `GET /api/me/games`, caps, remove Lobby `active`, "My games" UI | Players find and resume any game |
| 3 Notifications | `sw.js`, subscriptions, push on undelivered step | Real async play |
| 4 Timeouts | `timeout` step, attestation, deadline alarm | No stalled games |
| 5 Identity | rotation certificates, passkeys | Seats survive device loss |
| 6 Review | PGN export, optional archive | Rejoin finished games (existing TODO) |

Phases 0 and 1 are the minimum for "resume later". Phase 0 first, because changing the
signature payload later breaks every stored game.

## 18. Tests

Durable Object tests with `@cloudflare/vitest-pool-workers` plus pure client tests:

1. A plays 3 moves, goes offline; B joins and plays; A returns and gets the mailbox tail,
   verifies, acks.
2. WebRTC mode, 6 moves, acks received: the room log stays behind and no data is lost. Both
   sockets drop; each local record intact; either reconnecting pushes the gap.
3. Link drop mid-step: unacked step is uploaded to the room, including the peer's signed steps.
4. Receiver cannot persist (simulated storage failure): no ack is sent and the sender uploads.
5. Room deleted: client gets 404, restores from its record; a third party's restore is rejected;
   a record with a forged step or wrong genesis is rejected.
6. Server returns a different opponent key: client freezes (pinned key mismatch).
7. Equivocation: two valid signatures at the same `rev` and parent head are detected from the
   `head` exchange and from a server log.
8. Hash-chain: a step valid for another game, or at another position, fails verification.
9. Server withholds steps: two online players still sync over the link (`need`).
10. Retention: `active` rooms live 30 days from the last step, connecting does not extend, mailbox
    shrink applies only when both acked, finished rooms die after 24 h when both acked.
11. Cap: the 11th unfinished game is rejected; finishing one frees a slot.
12. Unknown room id returns 404.
13. Timeout: attestation refused before the deadline or when `len` differs; accepted step
    verified by the opponent; forged attestation rejected.
14. Two tabs with the same `pid`: no fork, both converge after `sync`.
15. Browser end-to-end (Playwright): the two-player flow with one page closed and reopened, and
    with the server copy deleted in between.

## 19. Decisions needed

1. Genesis countersigning at join (section 5.1) and the hash-chained signature payload
   (section 5.2): accept the extra moving parts for a self-certifying record?
   ==> accept yes
2. Retention numbers (24 h / 30 d / 24 h) and whether mailbox shrink (7 days when both are
   synced) is on by default.
   => 30d
3. `MAX_GAMES`, and the per-move deadline for async (3 days?).
=> 3 days
4. Web Push: implement VAPID directly or allow a dependency.
=> VAPID
5. Identity route: export/import only, or passkeys soon.
=> keep simple
6. Do public (lobby) games support async, or only live ones?
=> support async and live, no difference from player perspective
7. Is trusting the server clock for timeouts acceptable (section 11)?
=> acceptable
