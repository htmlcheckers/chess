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

## Piece images
Set `src` for each piece in `public/app/pieces.js` (coloured squares are the default).
