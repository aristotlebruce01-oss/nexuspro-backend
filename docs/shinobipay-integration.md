# ShinobiPay integration — NexusPro

## Configuration
- API base: `https://akwapayapi.onrender.com/v1`
- Production frontend: `https://nexuspro-live.vercel.app`
- Production backend: `https://nexuspro-backend-czzz.onrender.com`
- Webhook: `https://nexuspro-backend-czzz.onrender.com/api/webhooks/shinobipay`
- Chosen flow: Path A — hosted checkout.
- Database: PostgreSQL. Existing `deposits` rows are the local payment records; `payment_events` is the append-only event trail.

## Render environment
- `SHINOBIPAY_SECRET_KEY` — live `sk_live_...` value only; server-side.
- `SHINOBIPAY_WEBHOOK_SECRET` — `whsec_...` value only; server-side.
- `SHINOBIPAY_API_BASE=https://akwapayapi.onrender.com/v1`
- `FRONTEND_URL=https://nexuspro-live.vercel.app`
- Keep `DATABASE_URL` and `SESSION_SECRET` configured as already required by the app.

## Implemented flow
1. User selects MTN, Telecel, or AirtelTigo and enters the mobile number and requested amount.
2. Backend normalizes Ghana numbers to local `0XXXXXXXXX`, uses the selected network (never silently overrides based on prefix), and sends integer pesewas to `POST /v1/payment_intents`.
3. Backend sends a unique idempotency key and stores the intent ID, hosted checkout URL, client secret, status, and next action.
4. Backend supplies a result `return_url` containing the merchant reference. The frontend reopens the wallet on return and polls its own authenticated verification endpoint.
5. The backend re-queries the intent using the live secret. Only `succeeded` plus exact `merchant_amount` match plus GHS can credit the wallet.
6. Webhook signatures are checked against the captured raw request body with a 300-second timestamp window; webhook processing re-queries the intent.
7. A five-minute reconciliation sweep re-queries pending intents for up to 48 hours. It never creates another charge.

## Persistence
- Additive columns on `deposits` persist provider intent/checkout/idempotency information. This is essential for PostgreSQL-backed deployments and safe retries.
- `payment_notifications` retains provider event idempotency; `payment_events` records append-only receipt, signature, processing, duplicate, and re-check audit entries.
- `webhook_deliveries` is now actively written: each verified delivery is recorded immediately and marked processed after the asynchronous re-query path finishes. Invalid signatures are recorded as rejected deliveries.
- Webhook HTTP 200 is returned after raw-body signature verification and durable receipt logging; the intent re-query and credit decision run asynchronously. The 5-minute reconciliation sweep remains the recovery path if background processing fails.
- Admin/Super Admin Deposit Logs now show ShinobiPay intent IDs, provider status, and failure reason. `Check Again` calls `POST /api/admin/deposits/:id/shinobipay-recheck`, re-queries ShinobiPay server-side, and applies the same amount/currency/idempotency credit rule. It never allows a manual paid override.
- Migration SQL: `docs/migrations/2026-12-02-shinobipay-additive.sql`.

## Validation status
- Added webhook delivery ledger writes and append-only event audit records.
- Added authenticated Admin/Super Admin manual re-check endpoint and dashboard action.
- TypeScript/build checks: NOT RUN after these changes in this workspace (dependency installation timed out; `node_modules` is unavailable). Run `npm ci` then `npm run lint` in both project folders before deployment.
- Production webhook delivery: not verified from this workspace.
- Production webhook delivery: not verified from this workspace.
- Live GH₵1 payment: NOT RUN. ShinobiPay has no sandbox; a live charge requires the owner's explicit approval and a real MoMo number.
- Do not call the integration production-verified until the live end-to-end test passes.
