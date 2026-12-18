# Chess

Multiplayer chess on Cloudflare Workers, following MULTIPLAYER_ARCHITECTURE.md:
pure rules core, session and opponent port, Lobby and GameRoom Durable Objects,
signed identity and signed steps.

## Run
    npm install
    cp .dev.vars.example .dev.vars
    npm run dev
    npm test

## Deploy
    npx wrangler secret put SESSION_SECRET
    npm run deploy

Optional bot protection: create a Turnstile widget, set its site key as the Worker variable
`TURNSTILE_SITE_KEY`, and add its secret with `npx wrangler secret put TURNSTILE_SECRET_KEY`.
Session challenges activate when both keys are set.

## Piece images
Set `src` for each piece in `public/app/pieces.js` (coloured squares are the default).
