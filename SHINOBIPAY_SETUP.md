# ShinobiPay integration — NexusPro

## Project values identified from the uploaded source

- Site name: NexusPro
- Stack: React + Vite frontend; Express + TypeScript backend
- Production database: PostgreSQL via `DATABASE_URL` (required by production startup)
- Payment purpose: wallet deposits
- Minimum deposit: controlled by the existing cashier setting; code default is GH₵200
- Maximum deposit: GH₵5,000
- Production frontend: `https://nexuspro-live.vercel.app`\n- Production backend: `https://nexuspro-backend-czzz.onrender.com`

## Current implementation

NexusPro uses **Path A: ShinobiPay hosted checkout** for Ghana GHS deposits. The server creates a local deposit first, then creates a ShinobiPay intent and sends the customer to its `checkout_url`. The frontend never receives the merchant secret key.

The existing wallet/deposit ledger remains the application source of truth. PostgreSQL also mirrors ShinobiPay deposits into `payments`, and payment notifications into the append-only `payment_events` table. The additive schema includes `webhook_deliveries` and provider intent fields on existing `deposits`.

## Render backend environment

Set these on the backend service:

- `SHINOBIPAY_SECRET_KEY` — live merchant secret beginning `sk_live_`.
- `SHINOBIPAY_WEBHOOK_SECRET` — signing secret beginning `whsec_`.
- `SHINOBIPAY_API_BASE=https://akwapayapi.onrender.com/v1`
- `FRONTEND_URL=https://nexuspro-live.vercel.app` — exact production frontend origin, no trailing slash.
- `DATABASE_URL` — persistent PostgreSQL; production startup already requires it.

The older `SHINOBIPAY_API_URL=https://akwapayapi.onrender.com` setting remains supported for backwards compatibility, but use `SHINOBIPAY_API_BASE` for new deployments.

Never place either secret in Vercel environment variables, frontend source, logs, or commits. Never use a test key: the supplied integration prompt states that ShinobiPay has no sandbox and every payment is live.

## Webhook

Register this HTTPS endpoint in the ShinobiPay dashboard:

`https://nexuspro-backend-czzz.onrender.com/api/webhooks/shinobipay`

Subscribe to `payment_intent.*` and copy the signing secret into Render. The handler verifies `X-AkwaPay-Signature` against the exact raw request body and rejects signatures older than 300 seconds. It responds 200 after signature verification, then asynchronously re-queries the intent with the server secret. The webhook payload itself never credits the wallet.

Legacy route aliases `/api/payments/webhook` and `/api/payments/shinobipay/webhook` remain available.

## Amounts and deposit rules

- The customer requests a GHS amount in major units in NexusPro.
- The server sends integer pesewas to ShinobiPay.
- Requested deposits are capped at GH₵5,000.
- Networks are sent exactly as `MTN`, `Telecel`, or `AirtelTigo`; the selected network is not inferred from the phone prefix.
- The provider's `merchant_amount` must match the requested amount exactly and currency must be `GHS` before the wallet is credited.
- The UI uses hosted checkout for all supported payment methods.
- The hosted checkout returns to `/?payment_result=1&deposit_id=...`; the result panel polls the backend every 4 seconds and provides a manual Check again button.
- A failed verify, timeout, 5xx, 409, or unknown result remains pending; customers are told not to pay again.
- Wallet credit, first-deposit bonus, and referral commission happen only after an authoritative server-side re-query confirms `succeeded`, with duplicate-credit guards.

## Reconciliation and admin

The backend runs a reconciliation sweep every 5 minutes. It re-queries pending ShinobiPay intents older than 2 minutes, never creates a new payment, and can re-credit late confirmations up to 48 hours. Local pending records are marked provider-expired after 30 minutes but remain re-checkable during that window.

Admins and Super Admins can see the intent id, provider status, failure reason, and manually re-check pending deposits from the Deposit Transaction Logs. Sub-Admins can re-check only deposits assigned to their referral scope.

## Verification status

- [x] Backend ShinobiPay client module and server-only secret handling.
- [x] Hosted checkout intent creation and idempotency key.
- [x] Raw-body signature verification.
- [x] Webhook acknowledgement followed by server-side intent re-query.
- [x] Exact merchant amount + GHS credit guard.
- [x] Idempotent wallet credit and duplicate notification guard.
- [x] Additive PostgreSQL schema for payments, events, webhook deliveries, and provider intent fields.
- [x] Result-page polling and manual re-check UI.
- [x] Five-minute reconciliation worker.
- [x] Admin payment details and manual re-check.
- [ ] Production webhook delivery and Render/Vercel environment configuration.
- [ ] Live GH₵1 end-to-end test. **Not run**: it spends real money and requires your explicit decision after production setup.
- [x] Unit tests for raw signature verification, exact merchant credit guard, and duplicate event/deposit guards (`npm run test:shinobipay`).
- [x] Explicitly gated live GH₵1 gateway round-trip test (`npm run test:shinobipay:live`); it was **not run**. It requires a real MoMo number and spends real money.
- [ ] Full live app/webhook/wallet end-to-end test and webhook delivery verification. Not run; do not mark the gateway live until the production checklist passes.

## Live safety checklist

Before accepting customer deposits:

1. Confirm the merchant account is approved and the live secret starts with `sk_live_`.
2. Set the Render secrets and `FRONTEND_URL`.
3. Register the webhook URL above and confirm a signed delivery returns 200.
4. Deploy both modified projects.
5. Review a real GH₵1 transaction only when ready to spend real money.
6. Verify wallet credited exactly GH₵1 once, event log and webhook delivery show the result, then restore the intended minimum deposit.
