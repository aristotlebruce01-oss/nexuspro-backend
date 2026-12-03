-- Additive only: does not drop, truncate, or rewrite existing wallet data.
ALTER TABLE deposits
  ADD COLUMN IF NOT EXISTS provider_intent_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS provider_checkout_url TEXT NULL,
  ADD COLUMN IF NOT EXISTS provider_client_secret TEXT NULL,
  ADD COLUMN IF NOT EXISTS provider_status TEXT NULL,
  ADD COLUMN IF NOT EXISTS provider_failure_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS provider_next_action JSONB NULL,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS deposits_idempotency_key_unique
  ON deposits (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS deposits_provider_intent_id_unique
  ON deposits (provider_intent_id) WHERE provider_intent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  event_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  verified BOOLEAN NOT NULL,
  processed_at TEXT NULL
);
