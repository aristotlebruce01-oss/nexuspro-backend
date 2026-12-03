# ShinobiPay deposit integration — NexusPro

## Production URLs

- Frontend: `https://nexuspro-live.vercel.app`
- Backend: `https://nexuspro-backend-czzz.onrender.com`
- Webhook: `https://nexuspro-backend-czzz.onrender.com/api/webhooks/shinobipay`

## Render environment variables

Set these on the backend service only:

- `SHINOBIPAY_SECRET_KEY`: approved live merchant key (`sk_live_...`).
- `SHINOBIPAY_WEBHOOK_SECRET`: webhook signing secret (`whsec_...`).
- `SHINOBIPAY_API_BASE`: `https://akwapayapi.onrender.com/v1`.
- `FRONTEND_URL`: `https://nexuspro-live.vercel.app`.
- Keep the existing `DATABASE_URL` and `SESSION_SECRET`.

The backend accepts the documented `SHINOBIPAY_API_BASE` (with `/v1`) and legacy `SHINOBIPAY_API_URL` (with or without `/v1`); it normalizes the base so `/v1` is appended exactly once. Never put either secret in Vercel or frontend code.

## Deposit flow and guards

- The customer amount is GHS major units; the backend sends integer pesewas.
- GHS deposits are capped at GH₵5,000. The existing cashier minimum still applies.
- Network enum values are exactly `MTN`, `Telecel`, and `AirtelTigo`; the selected network is sent, not inferred from the phone prefix.
- Path A uses the returned hosted `checkout_url` for mobile money and card. The frontend redirects to it even when `next_action.type` is `await_prompt`.
- The app resumes confirmation when it returns with `?ref=<merchant-reference>` (or `?payment_result=1&deposit_id=<local-deposit-id>`). The verify endpoint accepts either the local deposit ID or the unique merchant reference.
- The frontend polls the NexusPro backend every 4 seconds for up to 15 minutes. Unknown, timeout, 5xx, and non-terminal states remain pending; the customer must not pay again.
- The backend verifies webhook signatures against the raw body, then re-queries the intent with the live secret. Webhook payloads and browser redirects never credit the wallet.
- Wallet credit requires provider status `succeeded`, exact `merchant_amount` equal to the requested deposit amount, and currency `GHS`. The gross `amount` must never be used for wallet credit because it includes the customer fee.
- Credits, first-deposit bonus, and referral commission remain behind the existing idempotent wallet-credit function.

## Webhook registration

Register `https://nexuspro-backend-czzz.onrender.com/api/webhooks/shinobipay` and subscribe to `payment_intent.*`. The legacy aliases `/api/payments/webhook` and `/api/payments/shinobipay/webhook` remain available.

## Verification status

- Backend TypeScript check: passed after the changes in this package.
- Live ShinobiPay payment: not run. ShinobiPay has no sandbox; a live test spends real money.
- Frontend production build: not verified in this Linux environment because the uploaded `node_modules` contains Windows-native binaries. Run `npm ci` and `npm run build` in the frontend project before deployment.
