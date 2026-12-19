# Architecture guide (for AI assistants and contributors)

Read this before changing code. It describes what exists today, the invariants that must
hold, and where each kind of change belongs. The original design is in
`MULTIPLAYER_ARCHITECTURE.md`; this repo implements a subset (see "Deviations").
Open work is in `TODO.md`.

## What this is
Browser chess on Cloudflare Workers. Play the computer, a friend via invite link, or a
stranger via a public lobby and quick match. No framework, no build step: plain ES modules
served from `public/`, a Worker and two Durable Objects in `src/`.

## Layout
```
public/core/chess.js     Rules. Pure, deterministic, no DOM/Node/network. Shared by browser AND server.
public/app/session.js    GameSession, opponent port (ComputerOpponent, RemoteOpponent), local store, reconcile.
public/app/lobby.js      LobbyClient (WebSocket): list, publish, withdraw, claim, quick.
public/app/identity.js   ECDSA key pair, session token, step signing.
public/app/pieces.js     Piece art mapping (SVGs in public/img, coloured-square fallback).
public/app/main.js       UI only: DOM, input, rendering. No rules, no networking details.
public/index.html        Markup and CSS.
src/index.js             Worker router + GameRoom Durable Object.
src/lobby.js             Lobby Durable Object (public listings, matchmaking).
src/auth.js              Token issue/verify, step signature verify, per-socket rate limit.
test/perft.js, auth.js, chat.js   Rules perft tests, auth round-trip test, chat routing test. Run: npm test
```

## Layering rules (do not break)
1. `core/` imports nothing. It must run unchanged in a browser and in a Durable Object.
   No `window`, `localStorage`, `fetch`, `Date.now`, `Math.random`.
2. `session.js` depends on the GameDefinition contract, not on chess internals
   (it calls `def.initial/validate/apply/outcome/serialize/legalSteps`).
3. `main.js` only renders and forwards intent (`S.play(step)`). Game logic never lives in the UI.
4. The server never trusts the client: every step is re-validated with the same core.
5. Anything that must survive a reload is derived from the **step log**, never from UI state.

## Core contract (`public/core/chess.js`, export `chess`)
- Board: array of 64, index = `rank*8 + file`, index 0 = a8, 63 = h1. Piece strings: `"wK"`, `"bP"`...
- State: `{ board, turn:'w'|'b', castle:'KQkq' subset, ep:-1|index, half, rev, over }`.
  `rev` increments per applied step. `over` is set only by resignation.
- Step (the only thing that is stored or sent): `{from,to,promo?}` or `{resign:'w'|'b'}`.
  Special-move flags (castle, en passant) are re-derived by the rules, never sent.
- `validate(state, step, actor)` -> `{ok:true}` or `{ok:false,error}`. Always call before `apply`.
- `apply(state, step)` -> new state (immutable). Throws on illegal steps.
- `outcome(state)` -> `null` or `{winner:'w'|'b'|null, reason}`.
- `serialize(step)` -> stable string, e.g. `52-36`, `12-4Q`, `resign-w`. Used for log comparison and signatures.
- `legalSteps(state)` for UI/AI; `inCheck(state)`; `digest(state)`.
- Changing a rule changes how stored logs replay. Keep replay of existing logs valid.
- Rules are verified by perft (start 8902 at depth 3, Kiwipete 97862, endgame 43238 at depth 4). Keep them passing.

## Data flow
Local move: `main.js` tap -> `session.play(step)` -> `append` (validate+apply+push log) ->
`persist` to localStorage -> `opp.onLocalMove(step)` -> `opp.onTurnStart`.

- **ComputerOpponent**: on its turn, picks a move (1-ply plus reply check, random tie-break) after a short delay and calls `session.append(step, side)`.
- **RemoteOpponent**: signs the step, then sends it over the WebRTC data channel when the link is active, otherwise over the room WebSocket. Appends opponent steps from either path.

Session state is `{ state, log, sigs }`. `state` is always `replay(log)`. `sigs[rev]` is the signature of step `rev` by the seat that played it. `session.freeze(reason)` stops play on unrecoverable disagreement.

## Opponent port
Any opponent implements `onLocalMove(step)`, `onTurnStart(session)`, `dispose()`. New opponent kinds plug in here without touching the session or UI.

## Transport (WebRTC first, WebSocket fallback)
- **One WebSocket per client, always open.** It carries signalling, presence, `hello`/`sync`, and moves and chat only while no WebRTC link is active.
- **WebRTC link between the players.** White offers, Black answers (Black asks with `{want:true}` if it has no link). Each signalling attempt has a `gen` id; stale offers, answers and candidates are ignored, and candidates are queued until the remote description is set.
- **A link is active only after both `ready{len}` messages** (each side sent and received one). Active links run a ping/pong heartbeat and each step must be acked within 4 s. Any failure closes the link, the player falls back to the WebSocket and pushes the unsent steps (`flushWs`). Retries use exponential backoff.
- **Players report `transport` (`rtc` | `ws`) to the room.** The room mode is `rtc` only if both seats report `rtc`. It is included in `hello` and broadcast on change.
- **Spectators follow the room mode.** In `ws` mode they use the WebSocket for everything. In `rtc` mode they open a data channel to a **randomly chosen player** (the relay; if that link fails they try the other player next). The relay sends the missing tail, relays every new step, and forwards chat both ways. When the room flips back to `ws` they close the channel and `sync`. Both players accept spectator offers (max 8 relay links each).
- **Chat follows the same rule as moves.** With an active link it goes over the data channel (`{t:'chat',text,by}`), with a local echo because the server does not echo it. Without one it goes over the WebSocket and the room broadcasts it. Players forward chat to the other player and to their own spectators, never back to its origin, so there are no loops. The sender is derived from the link, never trusted from the message (`by` is only honoured for `spectator` and for relay-to-spectator delivery). Limits are enforced by the receiver: 200 characters, 5 messages / 10 s per spectator link, 15 / 10 s per player link. Chat is best-effort: no ack, no history, and a spectator still on the WebSocket during link setup misses channel chat.
- **The room log only advances in WebSocket mode.** In RTC mode it is deliberately stale; it is caught up when the link drops and when the game ends.
- Data channels accept only `step`, `steps`, `ready`, `ack`, `ping`, `pong`, `need`, `chat`. Only a bad signature freezes the game; other errors are logged.

## Room protocol (WebSocket `/api/room/:id/ws?token=...[&watch=1]`)
Client -> server: `steps{from,steps,sigs}`, `sync`, `transport{mode}`, `signal{to,payload}`, `chat{text}`.
Server -> client: `hello{seat,log,sigs,pubs,peers,transport}`, `step{rev,step,by,sig}`, `stored{len}`, `peers{n}`, `peer{seat,pub}`, `transport{mode}`, `signal{from,payload}`, `chat`, `chatErr`, `err{error}`.
- `from` = index of the first step in a batch (max 25 per message). The server accepts a step only at `rev === log.length`.
- A resend of an already-applied step is idempotent; a different step at that rev is `conflict`; a gap is `ahead`.
- A step is accepted from **either seated player** if it is legal for the side to move and the signature matches that side's seat key. This lets a player push the other's signed steps after a fallback.
- Seats: first verified identity gets `w`, second `b`, later connections get `seat:null` (full). Same identity reconnects to its seat. Spectators connect with `watch=1` and are read-only.
- On `hello` the client verifies the room log and reconciles with its local log:
  `continue` | `push` (send local tail) | `server` (replay server log) | `conflict` (freeze).
- Room storage key `room`: `{ seats:{w:{pid,pub},b:{...}}, log:[steps], sigs:[...] }`.
  Limits: 1000 steps, 8192-byte messages, 24 h retention (alarm deletes the room).
- Rate limits per socket: 30 messages / 10 s, signalling 120 / 10 s (separate bucket), chat 5 / 10 s (WebSocket fallback path only).
- The room is authoritative: it replays the whole log through the core on each batch. Storage-touching handlers are serialised with `locked()`.

## Lobby protocol (WebSocket `/api/lobby/ws?token=...`)
Client -> server: `publish{id,name}`, `withdraw{id}`, `claim{id}`, `quick{id?}`.
Server -> client: `list{listings}`, `add{l}`, `del{id}`, `match{id}`, `gone{id}`, `none`.
- A listing is only `{id (room id), name, created}`; the seat is claimed in the room itself.
- One listing per player. TTL 150 s, client heartbeat (re-publish) every 60 s, alarm prune every 30 s. Closing the socket removes the player's listings.
- `claim`/`quick` are atomic inside the single Lobby DO: the listing is deleted before `match` is sent.
- Quick match with nobody waiting: client opens a room, publishes it, and retries `quick` every 4 s; if it matches another waiter, it leaves its own room (server deletes its listing).
- Storage key `l`: `id -> {id,name,owner(pid),created,exp}`.

## Identity and signatures
- Browser makes an ECDSA P-256 key (stored in localStorage `chess:key`), posts the public key to `POST /api/session`, receives a token (HMAC-SHA256 with `SESSION_SECRET`), valid 15 min. Body = `{pid,pub,exp}`; `pid` = first 22 chars of base64url SHA-256 of `x.y`.
- Both WebSockets require a valid token in the query string.
- Every step is signed over `"<roomId>:<rev>:<serialize(step)>"`; the room verifies against the seat's stored public key. Signatures are stored beside the log. Clients verify every incoming step and history against the seat public keys from `hello.pubs` / `peer`, including spectators.
- `SESSION_SECRET` must be set (`wrangler secret put`); code throws if missing. Never hard-code it.

## Client storage keys
`chess:game:<id>` (record `{v,mode,seat,log,sigs,updated}`, written by players only, never by spectators), `chess:last`, `chess:key`, `chess:name`.

## Conventions
- Plain JS ES modules, 2-space indent, no dependencies besides `wrangler`. Keep it that way unless asked.
- Durable Objects use hibernation (`ctx.acceptWebSocket`). Do not keep game or lobby state only in memory; the only in-memory state allowed is rate-limit buckets and the `locked()` queue.
- Sanitize everything from the network. The room rebuilds the step object from known fields instead of storing the client object.
- UI text is English. Colours and layout live in `index.html` CSS variables.
- Piece art: replace files in `public/img/` (same names `wK.svg`...), or edit `src` in `pieces.js`.

## Where to put a change
| Change | Where |
|---|---|
| Chess rule, draw condition | `core/chess.js` + perft/unit test |
| Computer strength | `ComputerOpponent` in `session.js` (heavy search: Web Worker) |
| New message or room behaviour | `GameRoom` in `src/index.js` **and** `RemoteOpponent.msg` in `session.js` |
| Matchmaking, listings | `src/lobby.js` **and** `public/app/lobby.js` |
| Auth, limits | `src/auth.js` (+ `test/auth.js`) |
| Screen, input, styling | `main.js`, `index.html` |

## Deviations from MULTIPLAYER_ARCHITECTURE.md
- Transport is WebRTC between the players with the room Durable Object as signalling server and WebSocket fallback relay. No gossip mesh or encrypted signalling.
- No server-signed certificate separate from the token: the signed token carries the public key.
- Lobby is one DO instance (`idFromName('main')`), no sharding, no ratings yet.
- Only chess is implemented. `src/index.js` imports `chess` directly; a game registry
  (select a GameDefinition by id) is not built. If adding a second game, introduce it in the room,
  the client session, and the UI together.

## Before you finish a change
1. `npm test` passes (perft + auth).
2. Core still has no DOM/Node/network use.
3. Client and server message shapes still match (check both sides).
4. If rules changed, existing logs still replay.
5. Update `TODO.md` and this file if behaviour or protocol changed.
