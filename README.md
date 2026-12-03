# NexusPro Sportsbook — Backend Source

## Structure
- `server.ts` — Express server entry point (port 3000) providing:
  - Auth & session tokens (`/api/auth/*`, `/api/users/*`)
  - PostgreSQL + JSON fallback persistence (`/server/pgStore.ts`, `/server/store.ts`)
  - Pending deposits, Paystack/HMAC webhook verification & idempotent crediting (`/api/deposits/*`, `/api/payments/webhook`)
  - Sequential 3-step withdrawal clearance & payout accounts (`/api/withdrawals/*`, `/api/payout-accounts/*`)
  - Server-controlled bet placement, booking codes, live cash-out, auto-settlement & manual admin settlement (`/api/bets/*`, `/api/booking-codes/*`, `/api/admin/bets/*`)
  - Server-authoritative live match controls, manual score/minute editor, odds editor, and no-cache API headers (`/api/sportsbook/*`)
  - Live Football News BBC Sport RSS proxy (`/api/football-news`)
- `server/pgStore.ts` — PostgreSQL schema migrations, atomic transaction locking (`pg_advisory_xact_lock`), and relational persistence
- `server/store.ts` — Serialized mutex store wrapper with automatic PostgreSQL or local JSON fallback
- `src/types/betting.ts` & `src/utils/{matchClock.ts,sportyMarkets.ts,ticketLiveEngine.ts}` — Shared domain types & deterministic clock/market/settlement modules imported directly by `server.ts`
- `.env.example` — Required and optional environment variable placeholders (`DATABASE_URL`, `PAYMENT_WEBHOOK_SECRET`, `PAYSTACK_SECRET_KEY`, `SESSION_SECRET`)
- `package.json` & `tsconfig.json` — Dependencies & TypeScript configuration

## Quick Start
```bash
cp .env.example .env
npm install
npm run dev
```


## Production deployment (Vercel + Render + Neon)

### Render (backend)
- Create a Render **Web Service** with the Root Directory set to `nexuspro-backend`.
- Build Command: `npm ci && npm run build`
- Start Command: `npm start`
- Health Check Path: `/health`
- Set `NODE_ENV=production`, `DATABASE_URL` (Neon connection string), `SESSION_SECRET` (long random secret), and `FRONTEND_URL` (the exact deployed Vercel origin).
- Optionally set `FRONTEND_URLS` to a comma-separated list of additional exact origins. Set `ALLOW_VERCEL_PREVIEWS=true` only if preview deployments need access.
- Production startup intentionally fails if `DATABASE_URL` or `SESSION_SECRET` is missing; this prevents ephemeral JSON storage and unstable login tokens on Render.

### Vercel (frontend)
- Import the repository and set Root Directory to `nexuspro-frontend`.
- Framework Preset: Vite; Install Command: `npm ci`; Build Command: `npm run build`; Output Directory: `dist`.
- Add `VITE_API_BASE_URL` with the full Render service URL, for example `https://nexuspro-api.onrender.com` (no trailing slash). Add it for Production and Preview environments as needed.
- Redeploy after changing this variable because Vite embeds it at build time.

### Neon (database)
- Create a PostgreSQL database and place its connection string in Render as `DATABASE_URL`.
- Keep the connection string private; never put it in a `VITE_` variable or commit it to the frontend.
- Use Neon's pooled connection string for the Render service where available.

The frontend uses `VITE_API_BASE_URL` for API requests. The backend accepts cross-origin requests only from the configured Vercel origin(s).


## ShinobiPay integration

See [`docs/shinobipay-integration.md`](docs/shinobipay-integration.md) for required live environment variables, webhook registration, hosted checkout, reconciliation, and the verification status. Do not run live payment tests until you are ready to spend real money.
