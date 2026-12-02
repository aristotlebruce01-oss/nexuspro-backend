# ShinobiPay API Reference

**Version:** v1 · **Base URL:** `https://akwapayapi.onrender.com/v1`

ShinobiPay accepts mobile money, card, bank transfer and USSD payments in Ghana
(GHS) and Nigeria (NGN) through one integration. We route each charge across
several gateways, retry when it is safe to, and stop when it is not. You never
learn — and never need to learn — which gateway carried a given payment.

- **Dashboard:** https://akwapay.vercel.app (keys, webhooks, withdrawals, KYB)
- **API:** https://akwapayapi.onrender.com/v1 (everything in this document)
- **Hosted checkout:** `https://akwapay.vercel.app/checkout/{intent_id}?cs={client_secret}`
- **Support:** support@shinobipay.com

The online version of these docs lives at https://akwapay.vercel.app/docs —
this file is the same reference, in a form you can keep.

---

## Conventions

| Thing | Rule |
|---|---|
| Format | JSON in, JSON out. `Content-Type: application/json` on every POST. |
| Amounts | **Integers in minor units.** Pesewas for GHS, kobo for NGN — both are 2-decimal currencies, so GH₵ 250.00 and ₦5,000.00 are written `25000` and `500000`. Decimals are rejected with a 400. This is the single most common integration mistake. |
| Currencies | `GHS` and `NGN` only. Never summed together, never converted silently. |
| Timestamps | ISO 8601 in UTC, e.g. `2026-08-02T12:42:00Z`. |
| IDs | Prefixed and opaque: `pi_` payment intent, `chg_` charge, `po_` payout, `evt_` webhook event, `mch_` merchant, `cs_` client secret, `whsec_` webhook signing secret. Treat them as strings; never parse meaning out of them. |
| Errors | Always `{ "error": { "code": "...", "message": "..." } }` — see [Errors](#errors). |

---

## Quickstart

1. Sign up at https://akwapay.vercel.app and copy a **test secret key**
   (`sk_test_...`) from **Dashboard → Developers**. Test keys work immediately;
   live keys are issued once your business verification is approved.
2. Create a payment intent:

```bash
curl https://akwapayapi.onrender.com/v1/payment_intents \
  -H "Authorization: Bearer sk_test_..." \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{
    "amount": 25000,
    "currency": "GHS",
    "method": "mobile_money",
    "network": "MTN",
    "customer": { "phone": "0244123456" },
    "reference": "order-4471"
  }'
```

3. Read `next_action` in the 201 response and show the customer what it asks
   for (a prompt approval, a virtual account number, a redirect, an OTP).
4. Register a webhook endpoint (dashboard, or `POST /v1/webhook_endpoints`)
   and **ship goods on the webhook**, never on the browser returning.
5. When verification clears, swap `sk_test_` for `sk_live_` and the same code
   moves real money. Nothing else changes.

---

## Authentication

Every request carries a bearer key:

```
Authorization: Bearer sk_live_...
```

| Credential | Looks like | Where it belongs |
|---|---|---|
| Merchant ID | `mch_7QWv2Kx9Lp` | Anywhere. It identifies you; it does not authenticate you. |
| Publishable key | `pk_test_...` / `pk_live_...` | Browser, mobile app. Can **read** (GET) an intent; cannot create or move anything. |
| Secret key | `sk_test_...` / `sk_live_...` | **Your server only.** Required for every non-GET request. |
| Client secret | `cs_...` | Returned once when an intent is created; authenticates the public checkout calls for that one intent (see [Checkout](#checkout-client-secret)). |
| Webhook secret | `whsec_...` | Your webhook handler; verifies `X-AkwaPay-Signature` (see [Webhooks](#webhooks)). |

### Test and live modes

Test keys work the moment you sign up, before verification clears. Everything
behaves identically except that no money moves and no prompts reach real
handsets. A key's mode is bound to the data it can touch — a test key cannot
read or write live data, and that is enforced in the database rather than by
convention, so no configuration mistake can cross the boundary.

### Authentication failures

| HTTP | `code` | Meaning |
|---|---|---|
| 401 | `missing` | No `Authorization` header. |
| 401 | `malformed` | Not a recognisable key (expected `sk_`/`pk_` + mode + 40 characters). |
| 401 | `invalid_credentials` | Unknown or revoked key. |
| 401 | `wrong_key_type` | A publishable key was sent to an endpoint that moves money. Use the secret key. |
| 401 | `live_not_available` | Live keys are issued once verification is approved. |
| 403 | `account_suspended` | The merchant account is suspended. Contact support. |

### Rotating a key

Rotate from the dashboard. The old key keeps working for a grace period you
choose, so you can deploy the new one without a window where every request
returns 401. If a key is compromised, revoke it immediately instead and accept
the downtime.

### Check your key

```
GET /v1/account
```

```json
{ "merchant_id": "mch_7QWv2Kx9Lp", "mode": "live" }
```

---

## Idempotency

Every mutating request needs an `Idempotency-Key` header. This is required,
not optional, because your HTTP client retries on timeout by default — and the
request most likely to time out is the one that already reached the gateway.
Without a key, that retry is a second charge on a customer who has paid.

```bash
-H "Idempotency-Key: 8f14e45f-ea5b-4c0f-9b3a-2c1d4e5f6a7b"
```

| Situation | What happens |
|---|---|
| Same key, same body | The stored response comes back with an `idempotent-replay: true` header. No second charge. |
| Same key, different body | `409 idempotency_key_reuse`. We refuse rather than guess which body you meant. |
| Key still in flight | `409 request_in_flight`. Retry shortly. |
| No key at all | `400 idempotency_key_required`. |

Generate one fresh key per logical operation (a UUID per order attempt is the
usual pattern) and reuse it only for retries of that same operation.

---

## Payment intents

A payment intent represents one attempt to collect money from one customer.
The same endpoint handles both currencies; which fields are required — and
what `next_action` comes back — depends on `currency` and `method` together.

### Create a payment intent

```
POST /v1/payment_intents
```

**Headers:** `Authorization: Bearer sk_...`, `Idempotency-Key: <uuid>`,
`Content-Type: application/json`.

**Body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `amount` | integer | yes | Minor units (see Conventions). Must be a positive integer. |
| `currency` | string | yes | `GHS` or `NGN`. Defaults to `GHS` if omitted. |
| `reference` | string | yes | Your own order id. Unique within your account — reusing one returns `409 duplicate_reference`. |
| `method` | string | yes | `mobile_money` (GHS only), `bank_transfer` (NGN only), `ussd` (NGN only), or `card` (either currency). |
| `network` | string | for `mobile_money` | `MTN`, `TELECEL` or `AIRTELTIGO`. Ghana only. |
| `bank_code` | string | for `ussd` | The **customer's own bank's** numeric code (e.g. `058` for GTBank), not a mobile network. Fetch valid codes from `GET /v1/banks?country=NG` and let the customer pick — do not ask them to type it from memory. |
| `customer.phone` | string | for `mobile_money` | Local or international. `0244123456` and `233244123456` both work. |
| `customer.email` | string | no | Used for receipts if you want us to send them. |
| `customer.name` | string | no | The customer's name, where you have it. |
| `description` | string | no | Shown to the customer on the prompt where the network supports it. |
| `return_url` | string | no | Where the browser lands after a redirect flow. |
| `metadata` | object | no | Strings only. Round-tripped to your webhook. |

**Method × currency:**

| Currency | Available methods |
|---|---|
| GHS | `mobile_money`, `card` |
| NGN | `bank_transfer`, `ussd`, `card` |

A mismatched pair (e.g. `mobile_money` with `NGN`) returns
`400 invalid_method_for_currency`.

#### Ghana — mobile money

```bash
curl https://akwapayapi.onrender.com/v1/payment_intents \
  -H "Authorization: Bearer sk_test_..." \
  -H "Idempotency-Key: 8f14e45f-ea5b-4c0f-9b3a-2c1d4e5f6a7b" \
  -H "Content-Type: application/json" \
  -d '{
    "amount": 25000,
    "currency": "GHS",
    "method": "mobile_money",
    "network": "MTN",
    "customer": { "phone": "0244123456", "email": "ama@example.com" },
    "reference": "order-4471",
    "description": "Order #4471",
    "metadata": { "cart_id": "c_9912" }
  }'
```

**201 Created:**

```json
{
  "id": "pi_01HXYZ",
  "object": "payment_intent",
  "status": "requires_action",
  "amount": 25000,
  "currency": "GHS",
  "reference": "order-4471",
  "next_action": {
    "type": "await_prompt",
    "expires_at": "2026-08-02T12:47:00Z",
    "ussd_fallback": "*170#"
  },
  "client_secret": "cs_...",
  "checkout_url": "https://akwapay.vercel.app/checkout/pi_01HXYZ?cs=cs_...",
  "created_at": "2026-08-02T12:42:00Z"
}
```

Keep the `client_secret` — it is how the hosted checkout page (and the public
checkout calls below) proves it is acting on this intent.

#### Nigeria — bank transfer

A dynamic (one-time) virtual account number is generated for this exact
charge. The customer transfers the exact amount into it from their own banking
app or USSD — there is no push prompt to wait for. Show the account number,
bank name, account name and a countdown; do not reuse "check your phone" copy.

```json
// Request
{
  "amount": 500000,
  "currency": "NGN",
  "method": "bank_transfer",
  "customer": { "email": "chidi@example.com" },
  "reference": "order-4472"
}

// 201 Created
{
  "id": "pi_01HXAB",
  "object": "payment_intent",
  "status": "requires_action",
  "amount": 500000,
  "currency": "NGN",
  "reference": "order-4472",
  "next_action": {
    "type": "virtual_account",
    "accountNumber": "8901234567",
    "bankName": "Wema Bank",
    "accountName": "ShinobiPay",
    "expiresAt": "2026-08-02T13:42:00Z"
  },
  "client_secret": "cs_...",
  "checkout_url": "https://akwapay.vercel.app/checkout/pi_01HXAB?cs=cs_...",
  "created_at": "2026-08-02T12:42:00Z"
}
```

> **Dynamic virtual accounts expire — typically in 1 hour.** If the customer
> has not transferred before `next_action.expiresAt`, the account stops
> accepting funds. Show a live countdown, same as the MoMo prompt timer.

#### Nigeria — USSD

```json
// Request
{
  "amount": 250000,
  "currency": "NGN",
  "method": "ussd",
  "bank_code": "058",
  "customer": { "email": "ngozi@example.com" },
  "reference": "order-4473"
}

// 201 Created — next_action carries the string the customer dials
{
  "id": "pi_01HXCD",
  "object": "payment_intent",
  "status": "requires_action",
  "amount": 250000,
  "currency": "NGN",
  "reference": "order-4473",
  "next_action": {
    "type": "await_prompt",
    "expires_at": "2026-08-02T12:47:00Z",
    "ussd_fallback": "*737*50*2500#"
  },
  "client_secret": "cs_...",
  "checkout_url": "https://akwapay.vercel.app/checkout/pi_01HXCD?cs=cs_...",
  "created_at": "2026-08-02T12:42:00Z"
}
```

### Handling `next_action`

Branch on `next_action.type`. Do not assume mobile money always means a push
prompt: it depends which gateway carried the charge, and that can differ
between two identical requests if one gateway is degraded.

| Type | What to do |
|---|---|
| `await_prompt` | Show "check your phone and approve". Display `ussd_fallback` if present — push prompts do not always arrive, and the USSD string lets the customer finish anyway. |
| `virtual_account` | NGN `bank_transfer` only. Show `accountNumber`, `bankName`, `accountName`, and a countdown to `expiresAt`. |
| `redirect` | Send the browser to `next_action.url`. |
| `submit_otp` | Collect the code the customer received and POST it to `/v1/payment_intents/{id}/validate`. |
| `none` | Nothing to do. Wait for the webhook. |

### Retrieve a payment intent

```
GET /v1/payment_intents/{id}
```

Publishable keys may call this; secret keys may too. An intent belonging to a
different merchant returns `404`, not `403` — confirming it exists would let
anyone enumerate the platform's payment ids.

```json
{
  "id": "pi_01HXYZ",
  "object": "payment_intent",
  "status": "succeeded",
  "amount": 25000,
  "currency": "GHS"
}
```

Safe to poll, but webhooks are the intended mechanism. Polling every second
across thousands of intents will get you rate limited (see
[Rate limits](#rate-limits)).

### Validate an OTP

When a charge's `next_action.type` is `submit_otp`, collect the code from the
customer and submit it:

```
POST /v1/payment_intents/{id}/validate
```

```json
{ "otp": "123456" }
```

**200 OK:**

```json
{ "status": "requires_action", "next_action": { "type": "await_prompt" } }
```

The same call exists on the public checkout surface as
`POST /v1/checkout/{id}/validate?cs=cs_...` (see below) for browser flows.

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `otp_required` | No `otp` in the body. |
| 402 | `otp_invalid` | The gateway rejected the code. Let the customer re-enter it. |
| 404 | `not_found` | No such intent, or no gateway attempt exists to validate against yet. |

### Intent statuses

| Status | Meaning | What you do |
|---|---|---|
| `requires_action` | The customer needs to approve a prompt, transfer, redirect or enter an OTP. | Read `next_action` and branch on it. |
| `processing` | In flight at the gateway. | Wait. |
| `succeeded` | Money moved, confirmed by us — not just claimed by a callback. | Ship the goods. |
| `failed` | Terminal. The customer declined, had no funds, or the number was wrong. | Show the reason; let them retry as a **new** intent. |
| `unknown` | A gateway went quiet mid-charge. The customer may or may not have been debited. | Treat as pending and wait for the webhook. **Never re-charge on `unknown`** — we poll until we know, and if it is still unclear after a day a person investigates. |

> **The browser returning is not proof of payment.** A customer landing on
> your `return_url` means their browser finished a redirect. It does not mean
> money moved, and anyone who reads your JavaScript can hit that URL directly.
> Ship on the webhook, never on the redirect.

---

## Charges

There is no separate `/charges` endpoint, by design. Creating a payment
intent creates exactly **one charge** beneath it (its own id, `chg_...`), and
the intent is the handle you use for it everywhere:

- the intent's `status` **is** the charge's status;
- `GET /v1/payment_intents/{id}` returns the charge's amount, currency and
  status;
- the checkout payload (below) exposes the charge fields the customer-facing
  page needs;
- webhook `data` describes the charge that resolved — amount, currency,
  reference and final status.

If you are mapping this onto a Stripe-shaped mental model: intent ≈
PaymentIntent, and the single charge under it is created eagerly rather than
as a separate list you page through.

---

## Checkout (client secret)

The hosted checkout page lives at
`https://akwapay.vercel.app/checkout/{intent_id}?cs={client_secret}`. If you
build your own checkout UI instead, these public calls power it. They are
authenticated by the intent's **client secret** (`?cs=cs_...`), not by an API
key, so they are safe to call from a browser. Without it:
`401 client_secret_required`.

### Fetch the checkout intent

```
GET /v1/checkout/{id}?cs=cs_...
```

```json
{
  "id": "pi_01HXYZ",
  "object": "payment_intent",
  "status": "requires_action",
  "amount_minor": 25000,
  "currency": "GHS",
  "reference": "order-4471",
  "description": "Order #4471",
  "merchant_name": "Kaya Foods",
  "method": "mobile_money",
  "network": "MTN",
  "customer_hint": "024***456",
  "next_action": { "type": "await_prompt", "ussd_fallback": "*170#" },
  "return_url": "https://yourshop.com/thanks",
  "expires_at": "2026-08-02T12:52:00Z"
}
```

Note `customer_hint` is the customer's number **already masked server-side** —
the full MSISDN never reaches the browser.

### Start a MoMo collection from checkout

For a checkout intent that has not been initiated yet, collect the phone
number on your page and start the prompt:

```
POST /v1/checkout/{id}/momo?cs=cs_...
```

```json
{ "phone": "0244123456", "network": "MTN" }
```

`network` must be `MTN`, `TELECEL` or `AIRTELTIGO`. Returns
`201 { "status": "...", "next_action": { ... } }`. Errors:
`400 phone_required`, `400 invalid_network`, `402 payment_failed` (the gateway
refused to start the collection).

### Validate an OTP from checkout

```
POST /v1/checkout/{id}/validate?cs=cs_...
```

```json
{ "otp": "123456" }
```

Returns `200 { "status": "requires_action", "next_action": { ... } }` on
acceptance; a rejected code returns a `402` payment error.

---

## Banks

Reference data for checkout bank pickers. **Public — no API key required**,
because your checkout page needs it before a payment method is even chosen.

```
GET /v1/banks?country=NG
GET /v1/banks?country=GH
```

```json
{
  "data": [
    { "code": "044", "name": "Access Bank" },
    { "code": "058", "name": "Guaranty Trust Bank" },
    { "code": "057", "name": "Zenith Bank" }
  ]
}
```

`country` must be `NG` or `GH`; anything else returns `400 invalid_country`.

---

## Webhooks

Webhooks are how you find out money moved. Register an HTTPS endpoint and
every event is POSTed to it, signed with a secret only you and we know.

### Registering an endpoint

Either in the dashboard (**Developers → Webhook endpoints**) or via the API:

```
POST /v1/webhook_endpoints
```

```json
{ "url": "https://yourshop.com/hooks/shinobipay", "events": ["*"] }
```

**201 Created:**

```json
{
  "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "object": "webhook_endpoint",
  "url": "https://yourshop.com/hooks/shinobipay",
  "secret": "whsec_...",
  "events": ["*"],
  "message": "Store this secret now — it is shown only once. Use it to verify the X-AkwaPay-Signature header."
}
```

The `secret` is shown **once**, at creation. URLs must be HTTPS (in test mode,
`http://localhost` is also accepted, so you can develop without a tunnel).

### What arrives

```
POST https://yourshop.com/hooks/shinobipay
Content-Type: application/json
X-AkwaPay-Signature: t=1754049600,v1=5f3c9a...
X-AkwaPay-Event-Type: payment_intent.succeeded
X-AkwaPay-Delivery-Id: ...
User-Agent: AkwaPay-Webhooks/1.0

{
  "id": "evt_01HXYZ",
  "type": "payment_intent.succeeded",
  "sequence": 3,
  "created_at": "2026-08-02T12:44:12Z",
  "data": {
    "intent_id": "pi_01HXYZ",
    "amount": 25000,
    "currency": "GHS",
    "reference": "order-4471",
    "status": "succeeded"
  }
}
```

### Events

| Event | When |
|---|---|
| `payment_intent.succeeded` | Money moved and the ledger is written. Safe to ship goods. |
| `payment_intent.failed` | Terminal. The customer declined, had no funds, or the number was wrong. |
| `payment_intent.processing` | In flight. Informational. |
| `payout.paid` | A withdrawal reached your account. |
| `payout.failed` | A withdrawal was returned. The money is back in your balance. |

### Verify before you trust

Anyone can POST to your endpoint. The signature is what separates our event
from someone else's. The scheme:

```
X-AkwaPay-Signature: t=<unix seconds>,v1=<hex>
v1 = HMAC-SHA256(key = whsec_..., message = "<t>.<raw request body>")
```

```js
import crypto from 'node:crypto';

function verify(rawBody, header, secret) {
  const parts = Object.fromEntries(
    header.split(',').map(p => p.split('='))
  );

  // 1. Reject anything old. Without this, a captured event
  //    can be replayed forever, and the signature stays valid
  //    because it always was.
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t));
  if (age > 300) return false;

  // 2. Sign the RAW bytes. If you JSON.parse first and
  //    re-stringify, key order and whitespace change and this
  //    will never match.
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${parts.t}.${rawBody}`)
    .digest('hex');

  // 3. Constant time. `===` on a signature leaks it a byte
  //    at a time through response timing.
  return crypto.timingSafeEqual(
    Buffer.from(expected),
    Buffer.from(parts.v1)
  );
}
```

> **The raw body is the single most common webhook bug.** Express with
> `express.json()` gives you a parsed object, and re-serialising it produces
> different bytes. Capture the raw body first:
> `express.raw({ type: 'application/json' })`.

### Be idempotent, expect retries

Delivery is **at-least-once**. You *will* receive the same event twice: on our
retry, on a network blip, on your own 500 that actually succeeded. Key on
`event.id` and no-op if you have seen it.

```js
if (await seen(event.id)) return res.sendStatus(200);
await markSeen(event.id);
await fulfilOrder(event.data.reference);
```

Ordering is not guaranteed. Each event carries a `sequence` that increases
per intent. If you receive a lower sequence than one you have already
processed, discard it — otherwise a late `processing` event can overwrite a
`succeeded` you already handled.

Any non-2xx response, or anything slower than **10 seconds**, counts as a
failure. We retry on this schedule, then dead-letter and email you:

```
10s → 1m → 5m → 30m → 2h → 6h → 12h → 24h → dead letter
```

Roughly two days of attempts — long enough that a handler broken on Friday
evening still receives the weekend's payments on Monday. Return `200` fast,
then do the work: a handler that writes to three tables and calls two APIs
before responding will time out under load and land in the retry queue for
work it already completed.

---

## Payouts & withdrawals

Collections credit your ShinobiPay balance per currency. Getting money **out**
is a withdrawal: requested from the dashboard (**Settlements**), reviewed, and
paid to your mobile money wallet or bank account. There is deliberately no
secret-key endpoint that moves money out — a leaked key must never be able to
empty the account.

The lifecycle (statuses): `requested` → under review (larger withdrawals need
two approvals) → `paid`, or `failed` / `rejected` with the amount returned to
your balance. Completion fires the `payout.paid` / `payout.failed` webhooks
above, in the mode (test/live) of the balance withdrawn.

The dashboard speaks to these session-authenticated endpoints (cookie, not
API key) — documented here because the shapes are stable and useful if you
script against your own session:

### Request a withdrawal

```
POST /v1/me/payouts
```

```json
{
  "amount_minor": 100000,
  "currency": "GHS",
  "account": "0244123456",
  "account_name": "Ama Serwaa",
  "network": "MTN"
}
```

`network` present means a mobile-money destination; omit it for a bank
account. The amount is checked against your **available** balance in that
currency at request time — reserve and unsettled funds are not withdrawable,
and GHS and NGN balances are never mixed.

**201 Created** — gross, fee and net, every figure named:

```json
{
  "id": "po_9f2c41aa07b3e5d1",
  "status": "requested",
  "currency": "GHS",
  "gross_minor": 100000,
  "commission_minor": 0,
  "commission_percent": 0,
  "net_minor": 100000,
  "message": "Submitted for review. Larger withdrawals need two approvals."
}
```

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_amount` | Not a positive integer in minor units. |
| 400 | `unsupported_currency` | `currency` must be `GHS` or `NGN`. |
| 400 | `destination_required` | `account` and `account_name` are required. |
| 400 | `insufficient_balance` | More than your available balance in that currency. The message tells you the maximum. |
| 403 | `not_active` | Withdrawals open once business verification is approved. |

### List payouts

```
GET /v1/me/payouts
```

```json
{
  "data": [
    {
      "id": "po_9f2c41aa07b3e5d1",
      "amountMinor": "100000",
      "commissionMinor": "0",
      "netMinor": "100000",
      "currency": "GHS",
      "status": "paid",
      "destination": "Ama Serwaa (0244123456)",
      "requestedAt": "2026-08-02T09:15:00Z",
      "completedAt": "2026-08-02T11:40:00Z",
      "failureReason": null
    }
  ]
}
```

Latest 50, newest first. `GET /v1/me/withdrawal-fee` returns the withdrawal
fee that would apply, so the dashboard can quote it before you confirm.

---

## Lists & pagination

The public API is retrieve-by-id: there is no `GET /v1/payment_intents` list
endpoint, because a merchant's source of truth for "what happened" is the
webhook stream plus point lookups. The dashboard's session API lists are the
exception, and they are simple:

- Responses are `{ "data": [ ... ] }`, newest first.
- `GET /v1/me/payments` — latest **100** charges; accepts `?status=` to
  filter (e.g. `?status=failed`). Amounts are strings in minor units
  (`amountMinor`), customer numbers pre-masked.
- `GET /v1/me/payouts` — latest **50** (above).
- `GET /v1/me/keys` — all API keys, masked.

There are no cursors or page parameters — the caps are the contract. If you
need history beyond them, reconcile from your webhook log, which is complete.

---

## Errors

Every error carries a machine-readable `code` and a message written for a
human reading it at 2am:

```json
{
  "error": {
    "code": "insufficient_funds",
    "message": "The customer's mobile money wallet does not have enough balance.",
    "retryable_by_customer": true
  }
}
```

(`retryable_by_customer` appears on `402` payment failures.)

### Request errors

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_amount` | Not a positive integer. Remember: pesewas. GH₵ 50.00 is `5000`. |
| 400 | `unsupported_currency` | Only `GHS` and `NGN`. |
| 400 | `reference_required` | Every intent needs your unique `reference`. |
| 400 | `invalid_method` | `method` must be `mobile_money`, `card`, `bank_transfer` or `ussd`. |
| 400 | `invalid_method_for_currency` | e.g. `mobile_money` with `NGN`, `ussd` with `GHS`. |
| 400 | `invalid_network` | `network` must be `MTN`, `TELECEL` or `AIRTELTIGO`. |
| 400 | `customer_phone_required` | `mobile_money` requires `customer.phone`. |
| 400 | `bank_code_required` | `ussd` requires the customer's bank's numeric `bank_code`. |
| 400 | `invalid_json` | Request body is not valid JSON. |
| 400 | `idempotency_key_required` | Every mutating request needs one. |
| 400 | `url_required` / `https_required` | Webhook endpoint registration needs a valid HTTPS URL. |
| 401 | `client_secret_required` | A checkout call arrived without `?cs=cs_...`. |
| 401 / 403 | *(auth failures)* | See [Authentication](#authentication). |
| 402 | `payment_failed` / `otp_invalid` | The gateway refused the charge or the OTP. Carries `retryable_by_customer` where applicable. |
| 404 | `not_found` | No such object — or it belongs to another merchant. |
| 409 | `idempotency_key_reuse` | Same key, different body. We refuse rather than guess. |
| 409 | `request_in_flight` | Same key, still processing. Retry shortly. |
| 409 | `duplicate_reference` | You already created an intent with this `reference`. |
| 413 | `payload_too_large` | Request body over the 64 KB limit. |
| 429 | `rate_limited` | Back off. Honour `Retry-After`. |
| 501 | `not_configured` / `not_supported` | The feature is not available on this deployment / for this charge's gateway. |
| 503 | `gateway_unavailable` | Payments are paused platform-side, or no gateway is reachable. |

### Payment failures

These reach you as a `402` on create, or inside the webhook when a charge
resolves to `failed`:

| `code` | Cause | What to tell the customer |
|---|---|---|
| `insufficient_funds` | Wallet empty. | Top up and try again. |
| `customer_declined` | They rejected the prompt. | Retry if it was a mistake. |
| `customer_timeout` | No response to the prompt. | Resend, or offer the USSD code. |
| `invalid_number` | Not a valid or registered MSISDN. | Check the number. |
| `wrong_network` | The number is not on that network. | Pick the right network. |
| `limit_exceeded` | MNO wallet or transaction cap. | Try a smaller amount. |
| `provider_unavailable` | Gateway or MNO down. | We already tried the others. Retry shortly. |
| `validation_rejected` | The gateway's own validation refused the request. | Check the details and retry. |

> **Mobile number portability:** a number starting 024 is *usually* MTN, but
> Ghana has had number portability since 2011, so it might be on Telecel. We
> warn on a prefix mismatch rather than overriding what the customer chose —
> silently rerouting is worse than a clean decline.

### Retrying safely

Retry on `429` and `5xx` with exponential backoff and jitter. Do not retry on
`4xx` other than 429: the request is wrong, and sending it again will not fix
it.

```js
const wait = Math.min(1000 * 2 ** attempt, 30000);
await sleep(Math.random() * wait);   // jitter, or every
                                     // client retries in unison
```

---

## Rate limits

Limits are enforced per merchant. Exceeding them returns
`429 rate_limited` with a `Retry-After` header — honour it. The usual cause
is polling: webhooks exist precisely so you do not have to. Poll a single
intent a handful of times if you must; never poll in a tight loop and never
poll a list that does not exist.

---

## Testing

Test mode (`sk_test_...`) moves no money and sends no real prompts. The
outcome is driven by the `reference` you send — include a keyword anywhere in
it and you get that behaviour deterministically, every time:

| Put this in `reference` | What happens | Why you should test it |
|---|---|---|
| anything else | Succeeds. | The happy path. |
| `fail` | Resolves to `failed`. | Your decline handling and the message you show. |
| `timeout` | Resolves to `unknown` and stays there. | **The one most integrations get wrong.** |
| `pending` | Stays `processing`. | Your waiting state, and that you do not time out too early. |
| `reject` | Refused at creation with a `402`. | Errors on the create call itself. |
| `insufficient` | `insufficient_funds`. | The most common real decline in Ghana. |

Gateways and our own webhooks cannot reach `localhost` in live mode — use
`ngrok http 4000` or `cloudflared tunnel` and register the public URL. In
test mode we also accept `http://localhost` webhook URLs directly, so you can
skip the tunnel for our webhooks (though not for gateway callbacks).

---

*ShinobiPay API v1 — this reference is generated from the same source as the
docs at https://akwapay.vercel.app/docs. If the two ever disagree, tell us:
support@shinobipay.com.*
