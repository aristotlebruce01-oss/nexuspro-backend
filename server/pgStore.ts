import { Pool, type PoolClient } from 'pg';
import type {
  BetTicket,
  BoostedSpecial,
  CashierSettings,
  CommissionEntry,
  DepositLog,
  MatchEvent,
  PayoutAccount,
  StoredBookingCode,
  WalletTransaction,
} from '../src/types/betting.ts';
import type {
  NexusDb,
  PaymentNotificationRecord,
  StoredBetTicket,
  StoredUser,
  StoredWalletTransaction,
} from './store.ts';

declare global {
  var _nexusPgPool: Pool | undefined;
}

const DEFAULT_CASHIER_SETTINGS: CashierSettings = {
  minDeposit: 200,
  minWithdrawal: 50,
};

function getPgConnectionConfig() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return null;
  const isLocal =
    connectionString.includes('localhost') ||
    connectionString.includes('127.0.0.1') ||
    process.env.PGSSLMODE === 'disable';
  return {
    connectionString,
    max: 10,
    connectionTimeoutMillis: 15000,
    // Keep idle Neon sockets alive and retire idle connections before stale
    // server-side sockets are likely to be reused.
    idleTimeoutMillis: 30000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  };
}

export function isPostgresConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function getPgPool(): Pool {
  if (!global._nexusPgPool) {
    const cfg = getPgConnectionConfig();
    if (!cfg) {
      throw new Error('DATABASE_URL is not configured.');
    }
    global._nexusPgPool = new Pool(cfg);
    // `pg` emits this for errors on idle pooled clients (for example,
    // Neon closing an idle socket). Always attach a listener so the event
    // is logged and does not become an unhandled EventEmitter error.
    global._nexusPgPool.on('error', (err) => {
      const pgError = err as NodeJS.ErrnoException;
      console.error('Unexpected PostgreSQL pool error:', {
        message: pgError.message,
        code: pgError.code,
        stack: pgError.stack,
      });
    });
  }
  return global._nexusPgPool;
}

const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    contact TEXT NOT NULL,
    phone TEXT NULL,
    email TEXT NULL,
    role TEXT NOT NULL,
    referral_code TEXT NULL,
    referred_by_code TEXT NULL,
    referred_by_user_id TEXT NULL,
    balance DOUBLE PRECISION NOT NULL DEFAULT 0,
    demo_balance DOUBLE PRECISION NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'GHS',
    created_at TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    withdrawal_clearance_step INTEGER NOT NULL DEFAULT 0,
    first_deposit_bonus_claimed BOOLEAN NOT NULL DEFAULT FALSE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS deposits (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    user_contact TEXT NOT NULL,
    amount DOUBLE PRECISION NOT NULL,
    currency TEXT NOT NULL,
    method_label TEXT NOT NULL,
    phone_or_ref TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    provider_reference TEXT NULL UNIQUE,
    provider_event_id TEXT NULL,
    bonus_credited DOUBLE PRECISION NOT NULL DEFAULT 0,
    confirmed_at TEXT NULL,
    clearance_step INTEGER NULL,
    referral_code_used TEXT NULL,
    sub_admin_id TEXT NULL,
    commission_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
    commission_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    archived_at TEXT NULL,
    sort_order BIGINT NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS commissions (
    id TEXT PRIMARY KEY,
    deposit_id TEXT NOT NULL,
    sub_admin_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    user_contact TEXT NOT NULL,
    deposit_amount DOUBLE PRECISION NOT NULL,
    currency TEXT NOT NULL,
    commission_rate DOUBLE PRECISION NOT NULL,
    commission_amount DOUBLE PRECISION NOT NULL,
    created_at TEXT NOT NULL,
    sort_order BIGINT NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS payout_accounts (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    account_name TEXT NOT NULL,
    account_number TEXT NOT NULL,
    bank_or_network TEXT NOT NULL,
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sort_order BIGINT NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    sport TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    is_live BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at BIGINT NULL,
    sort_order BIGINT NOT NULL DEFAULT 0,
    data JSONB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS boosted_specials (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    sort_order BIGINT NOT NULL DEFAULT 0,
    data JSONB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS booking_codes (
    code TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    selections JSONB NOT NULL,
    usage_count INTEGER NOT NULL DEFAULT 0,
    sort_order BIGINT NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS bet_tickets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    wallet_mode TEXT NOT NULL DEFAULT 'real',
    booking_code TEXT NOT NULL,
    mode TEXT NOT NULL,
    selections JSONB NOT NULL,
    stake DOUBLE PRECISION NOT NULL,
    total_odds DOUBLE PRECISION NOT NULL,
    bonus_percent DOUBLE PRECISION NOT NULL DEFAULT 0,
    potential_payout DOUBLE PRECISION NOT NULL,
    cashout_offer DOUBLE PRECISION NOT NULL DEFAULT 0,
    cashout_locked BOOLEAN NOT NULL DEFAULT FALSE,
    cashout_lock_reason TEXT NULL,
    settled_payout DOUBLE PRECISION NULL,
    status TEXT NOT NULL DEFAULT 'open',
    currency TEXT NOT NULL,
    placed_at TEXT NOT NULL,
    settled_at TEXT NULL,
    sort_order BIGINT NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS wallet_transactions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    deposit_id TEXT NULL,
    type TEXT NOT NULL,
    method_label TEXT NOT NULL,
    amount DOUBLE PRECISION NOT NULL,
    currency TEXT NOT NULL,
    timestamp_label TEXT NOT NULL,
    reference TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    sort_order BIGINT NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS payment_notifications (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    provider_event_id TEXT NOT NULL UNIQUE,
    provider_reference TEXT NOT NULL,
    deposit_id TEXT NULL,
    status TEXT NOT NULL,
    amount DOUBLE PRECISION NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'GHS',
    processed_at TEXT NOT NULL,
    payload JSONB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS payment_events (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
    event_id TEXT PRIMARY KEY,
    received_at TEXT NOT NULL,
    verified BOOLEAN NOT NULL,
    processed_at TEXT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cashier_settings (
    id TEXT PRIMARY KEY,
    min_deposit DOUBLE PRECISION NOT NULL,
    min_withdrawal DOUBLE PRECISION NOT NULL,
    updated_at TEXT NULL,
    updated_by TEXT NULL
  )`,
];

let schemaReadyPromise: Promise<void> | null = null;

export async function ensurePgSchema(seedFallback?: () => NexusDb): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      const pool = getPgPool();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const stmt of SCHEMA_STATEMENTS) {
          await client.query(stmt);
        }
        // Additive ShinobiPay migration: preserve existing deposits and wallet data.
        await client.query(`ALTER TABLE deposits
          ADD COLUMN IF NOT EXISTS provider_intent_id TEXT NULL,
          ADD COLUMN IF NOT EXISTS provider_checkout_url TEXT NULL,
          ADD COLUMN IF NOT EXISTS provider_client_secret TEXT NULL,
          ADD COLUMN IF NOT EXISTS provider_status TEXT NULL,
          ADD COLUMN IF NOT EXISTS provider_failure_reason TEXT NULL,
          ADD COLUMN IF NOT EXISTS provider_next_action JSONB NULL,
          ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS deposits_idempotency_key_unique
          ON deposits (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS deposits_provider_intent_id_unique
          ON deposits (provider_intent_id) WHERE provider_intent_id IS NOT NULL`);
        const userCountRes = await client.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM users');
        const matchCountRes = await client.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM matches');
        const userCount = Number(userCountRes.rows[0]?.cnt ?? 0);
        const matchCount = Number(matchCountRes.rows[0]?.cnt ?? 0);
        if (userCount === 0 && matchCount === 0 && seedFallback) {
          const seed = seedFallback();
          await writeDbSnapshot(client, seed);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        schemaReadyPromise = null;
        throw err;
      } finally {
        client.release();
      }
    })();
  }
  return schemaReadyPromise;
}

async function readDbSnapshot(client: PoolClient): Promise<NexusDb> {
  // A PoolClient represents one PostgreSQL connection. Do not submit
  // concurrent queries to it with Promise.all(): pg clients execute one
  // query at a time, and overlapping submissions can trigger the
  // "client is already executing a query" warning. Keep these reads
  // sequential on this client so pgMutateDb retains its transaction snapshot.
  const usersRes = await client.query('SELECT * FROM users ORDER BY created_at ASC');
  const depositsRes = await client.query(
    'SELECT * FROM deposits ORDER BY sort_order ASC, created_at DESC'
  );
  const commissionsRes = await client.query(
    'SELECT * FROM commissions ORDER BY sort_order ASC, created_at DESC'
  );
  const payoutsRes = await client.query(
    'SELECT * FROM payout_accounts ORDER BY sort_order ASC, updated_at DESC'
  );
  const matchesRes = await client.query('SELECT data FROM matches ORDER BY sort_order ASC');
  const boostsRes = await client.query(
    'SELECT data FROM boosted_specials ORDER BY sort_order ASC'
  );
  const codesRes = await client.query('SELECT * FROM booking_codes ORDER BY sort_order ASC');
  const ticketsRes = await client.query('SELECT * FROM bet_tickets ORDER BY sort_order ASC');
  const txRes = await client.query('SELECT * FROM wallet_transactions ORDER BY sort_order ASC');
  const notifRes = await client.query(
    'SELECT * FROM payment_notifications ORDER BY processed_at DESC'
  );
  const settingsRes = await client.query(
    'SELECT * FROM cashier_settings WHERE id = $1',
    ['default']
  );

  const users: StoredUser[] = usersRes.rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    contact: String(r.contact),
    phone: r.phone ? String(r.phone) : undefined,
    email: r.email ? String(r.email) : undefined,
    role: r.role as StoredUser['role'],
    referralCode: r.referral_code ? String(r.referral_code) : undefined,
    referredByCode: r.referred_by_code ? String(r.referred_by_code) : undefined,
    referredByUserId: r.referred_by_user_id ? String(r.referred_by_user_id) : undefined,
    balance: Number(r.balance ?? 0),
    demoBalance: Number(r.demo_balance ?? 0),
    currency: r.currency as StoredUser['currency'],
    createdAt: String(r.created_at),
    isActive: Boolean(r.is_active),
    withdrawalClearanceStep: (Number(r.withdrawal_clearance_step ?? 0) as 0 | 1 | 2 | 3),
    firstDepositBonusClaimed: Boolean(r.first_deposit_bonus_claimed),
    passwordHash: String(r.password_hash),
    passwordSalt: String(r.password_salt),
  }));

  const deposits: DepositLog[] = depositsRes.rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    userName: String(r.user_name),
    userContact: String(r.user_contact),
    amount: Number(r.amount),
    currency: r.currency as DepositLog['currency'],
    methodLabel: String(r.method_label),
    phoneOrRef: String(r.phone_or_ref),
    status: (r.status === 'pending' || r.status === 'failed' ? r.status : 'completed'),
    providerReference: r.provider_reference ? String(r.provider_reference) : undefined,
    providerEventId: r.provider_event_id ? String(r.provider_event_id) : undefined,
    providerIntentId: r.provider_intent_id ? String(r.provider_intent_id) : undefined,
    providerCheckoutUrl: r.provider_checkout_url ? String(r.provider_checkout_url) : undefined,
    providerClientSecret: r.provider_client_secret ? String(r.provider_client_secret) : undefined,
    providerStatus: r.provider_status ? String(r.provider_status) : undefined,
    providerFailureReason: r.provider_failure_reason ? String(r.provider_failure_reason) : undefined,
    providerNextAction: r.provider_next_action ? (r.provider_next_action as Record<string, unknown>) : undefined,
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : undefined,
    bonusCredited: r.bonus_credited !== null ? Number(r.bonus_credited) : 0,
    confirmedAt: r.confirmed_at ? String(r.confirmed_at) : undefined,
    clearanceStep:
      r.clearance_step === 1 || r.clearance_step === 2 || r.clearance_step === 3
        ? r.clearance_step
        : undefined,
    referralCodeUsed: r.referral_code_used ? String(r.referral_code_used) : undefined,
    subAdminId: r.sub_admin_id ? String(r.sub_admin_id) : undefined,
    commissionRate: Number(r.commission_rate ?? 0),
    commissionAmount: Number(r.commission_amount ?? 0),
    createdAt: String(r.created_at),
    archivedAt: r.archived_at ? String(r.archived_at) : null,
  }));

  const commissions: CommissionEntry[] = commissionsRes.rows.map((r) => ({
    id: String(r.id),
    depositId: String(r.deposit_id),
    subAdminId: String(r.sub_admin_id),
    userId: String(r.user_id),
    userName: String(r.user_name),
    userContact: String(r.user_contact),
    depositAmount: Number(r.deposit_amount),
    currency: r.currency as CommissionEntry['currency'],
    commissionRate: Number(r.commission_rate),
    commissionAmount: Number(r.commission_amount),
    createdAt: String(r.created_at),
  }));

  const payoutAccounts: PayoutAccount[] = payoutsRes.rows.map((r) => ({
    id: String(r.id),
    channel: r.channel as PayoutAccount['channel'],
    accountName: String(r.account_name),
    accountNumber: String(r.account_number),
    bankOrNetwork: String(r.bank_or_network),
    isPrimary: Boolean(r.is_primary),
    updatedBy: String(r.updated_by),
    updatedAt: String(r.updated_at),
  }));

  const matches: MatchEvent[] = matchesRes.rows.map((r) => r.data as MatchEvent);
  const boostedSpecials: BoostedSpecial[] = boostsRes.rows.map((r) => r.data as BoostedSpecial);

  const bookingCodes: StoredBookingCode[] = codesRes.rows.map((r) => ({
    code: String(r.code),
    label: String(r.label),
    createdAt: String(r.created_at),
    selections: Array.isArray(r.selections) ? r.selections : [],
    usageCount: Number(r.usage_count ?? 0),
  }));

  const tickets: StoredBetTicket[] = ticketsRes.rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    walletMode: r.wallet_mode === 'demo' ? 'demo' : 'real',
    bookingCode: String(r.booking_code),
    mode: r.mode === 'single' ? 'single' : 'multi',
    selections: Array.isArray(r.selections) ? r.selections : [],
    stake: Number(r.stake),
    totalOdds: Number(r.total_odds),
    bonusPercent: Number(r.bonus_percent ?? 0),
    potentialPayout: Number(r.potential_payout),
    cashoutOffer: Number(r.cashout_offer ?? 0),
    cashoutLocked: Boolean(r.cashout_locked),
    cashoutLockReason: r.cashout_lock_reason ? String(r.cashout_lock_reason) : undefined,
    settledPayout: r.settled_payout !== null && r.settled_payout !== undefined ? Number(r.settled_payout) : undefined,
    status: r.status as BetTicket['status'],
    currency: r.currency as BetTicket['currency'],
    placedAt: String(r.placed_at),
    settledAt: r.settled_at ? String(r.settled_at) : undefined,
  }));

  const transactions: StoredWalletTransaction[] = txRes.rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    depositId: r.deposit_id ? String(r.deposit_id) : undefined,
    type: r.type as WalletTransaction['type'],
    methodLabel: String(r.method_label),
    amount: Number(r.amount),
    currency: r.currency as WalletTransaction['currency'],
    timestamp: String(r.timestamp_label),
    reference: String(r.reference),
    status: (r.status === 'pending' || r.status === 'failed' ? r.status : 'completed'),
  }));

  const paymentNotifications: PaymentNotificationRecord[] = notifRes.rows.map((r) => ({
    id: String(r.id),
    provider: String(r.provider),
    providerEventId: String(r.provider_event_id),
    providerReference: String(r.provider_reference),
    depositId: r.deposit_id ? String(r.deposit_id) : undefined,
    status: String(r.status),
    amount: Number(r.amount ?? 0),
    currency: String(r.currency ?? 'GHS'),
    processedAt: String(r.processed_at),
    payload: (r.payload as Record<string, unknown>) ?? {},
  }));

  const sRow = settingsRes.rows[0];
  const cashierSettings: CashierSettings = sRow
    ? {
        minDeposit: Number(sRow.min_deposit),
        minWithdrawal: Number(sRow.min_withdrawal),
        updatedAt: sRow.updated_at ? String(sRow.updated_at) : undefined,
        updatedBy: sRow.updated_by ? String(sRow.updated_by) : undefined,
      }
    : { ...DEFAULT_CASHIER_SETTINGS };

  return {
    users,
    deposits,
    commissions,
    payoutAccounts,
    matches,
    boostedSpecials,
    bookingCodes,
    tickets,
    transactions,
    paymentNotifications,
    cashierSettings,
  };
}

async function syncDeletions(client: PoolClient, table: string, pkCol: string, activeIds: string[]) {
  if (activeIds.length === 0) {
    await client.query(`DELETE FROM ${table}`);
  } else {
    await client.query(`DELETE FROM ${table} WHERE NOT (${pkCol} = ANY($1::text[]))`, [activeIds]);
  }
}

async function writeDbSnapshot(client: PoolClient, db: NexusDb): Promise<void> {
  await syncDeletions(client, 'users', 'id', db.users.map((u) => u.id));
  for (const u of db.users) {
    await client.query(
      `INSERT INTO users (
        id, name, contact, phone, email, role, referral_code, referred_by_code, referred_by_user_id,
        balance, demo_balance, currency, created_at, is_active, withdrawal_clearance_step,
        first_deposit_bonus_claimed, password_hash, password_salt
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        contact = EXCLUDED.contact,
        phone = EXCLUDED.phone,
        email = EXCLUDED.email,
        role = EXCLUDED.role,
        referral_code = EXCLUDED.referral_code,
        referred_by_code = EXCLUDED.referred_by_code,
        referred_by_user_id = EXCLUDED.referred_by_user_id,
        balance = EXCLUDED.balance,
        demo_balance = EXCLUDED.demo_balance,
        currency = EXCLUDED.currency,
        is_active = EXCLUDED.is_active,
        withdrawal_clearance_step = EXCLUDED.withdrawal_clearance_step,
        first_deposit_bonus_claimed = EXCLUDED.first_deposit_bonus_claimed,
        password_hash = EXCLUDED.password_hash,
        password_salt = EXCLUDED.password_salt`,
      [
        u.id,
        u.name,
        u.contact,
        u.phone ?? null,
        u.email ?? null,
        u.role,
        u.referralCode ?? null,
        u.referredByCode ?? null,
        u.referredByUserId ?? null,
        u.balance,
        u.demoBalance,
        u.currency,
        u.createdAt,
        u.isActive,
        u.withdrawalClearanceStep ?? 0,
        Boolean(u.firstDepositBonusClaimed),
        u.passwordHash,
        u.passwordSalt,
      ]
    );
  }

  await syncDeletions(client, 'deposits', 'id', db.deposits.map((d) => d.id));
  for (let i = 0; i < db.deposits.length; i += 1) {
    const d = db.deposits[i];
    await client.query(
      `INSERT INTO deposits (
        id, user_id, user_name, user_contact, amount, currency, method_label, phone_or_ref,
        status, provider_reference, provider_event_id, provider_intent_id, provider_checkout_url,
        provider_client_secret, provider_status, provider_failure_reason, provider_next_action,
        idempotency_key, bonus_credited, confirmed_at, clearance_step, referral_code_used,
        sub_admin_id, commission_rate, commission_amount, created_at, archived_at, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
      ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status,
        provider_reference = EXCLUDED.provider_reference,
        provider_event_id = EXCLUDED.provider_event_id,
        provider_intent_id = EXCLUDED.provider_intent_id,
        provider_checkout_url = EXCLUDED.provider_checkout_url,
        provider_client_secret = EXCLUDED.provider_client_secret,
        provider_status = EXCLUDED.provider_status,
        provider_failure_reason = EXCLUDED.provider_failure_reason,
        provider_next_action = EXCLUDED.provider_next_action,
        idempotency_key = EXCLUDED.idempotency_key,
        bonus_credited = EXCLUDED.bonus_credited,
        confirmed_at = EXCLUDED.confirmed_at,
        clearance_step = EXCLUDED.clearance_step,
        sub_admin_id = EXCLUDED.sub_admin_id,
        commission_rate = EXCLUDED.commission_rate,
        commission_amount = EXCLUDED.commission_amount,
        archived_at = EXCLUDED.archived_at,
        sort_order = EXCLUDED.sort_order`,
      [
        d.id,
        d.userId,
        d.userName,
        d.userContact,
        d.amount,
        d.currency,
        d.methodLabel,
        d.phoneOrRef,
        d.status ?? 'completed',
        d.providerReference ?? null,
        d.providerEventId ?? null,
        d.providerIntentId ?? null,
        d.providerCheckoutUrl ?? null,
        d.providerClientSecret ?? null,
        d.providerStatus ?? null,
        d.providerFailureReason ?? null,
        d.providerNextAction ? JSON.stringify(d.providerNextAction) : null,
        d.idempotencyKey ?? null,
        d.bonusCredited ?? 0,
        d.confirmedAt ?? null,
        d.clearanceStep ?? null,
        d.referralCodeUsed ?? null,
        d.subAdminId ?? null,
        d.commissionRate,
        d.commissionAmount,
        d.createdAt,
        d.archivedAt ?? null,
        i,
      ]
    );
  }

  await syncDeletions(client, 'commissions', 'id', db.commissions.map((c) => c.id));
  for (let i = 0; i < db.commissions.length; i += 1) {
    const c = db.commissions[i];
    await client.query(
      `INSERT INTO commissions (
        id, deposit_id, sub_admin_id, user_id, user_name, user_contact, deposit_amount,
        currency, commission_rate, commission_amount, created_at, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (id) DO UPDATE SET sort_order = EXCLUDED.sort_order`,
      [
        c.id,
        c.depositId,
        c.subAdminId,
        c.userId,
        c.userName,
        c.userContact,
        c.depositAmount,
        c.currency,
        c.commissionRate,
        c.commissionAmount,
        c.createdAt,
        i,
      ]
    );
  }

  await syncDeletions(client, 'payout_accounts', 'id', db.payoutAccounts.map((a) => a.id));
  for (let i = 0; i < db.payoutAccounts.length; i += 1) {
    const a = db.payoutAccounts[i];
    await client.query(
      `INSERT INTO payout_accounts (
        id, channel, account_name, account_number, bank_or_network, is_primary, updated_by, updated_at, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (id) DO UPDATE SET
        is_primary = EXCLUDED.is_primary,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at,
        sort_order = EXCLUDED.sort_order`,
      [a.id, a.channel, a.accountName, a.accountNumber, a.bankOrNetwork, a.isPrimary, a.updatedBy, a.updatedAt, i]
    );
  }

  await syncDeletions(client, 'matches', 'id', db.matches.map((m) => m.id));
  for (let i = 0; i < db.matches.length; i += 1) {
    const m = db.matches[i];
    await client.query(
      `INSERT INTO matches (id, sport, status, is_live, updated_at, sort_order, data)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
      ON CONFLICT (id) DO UPDATE SET
        sport = EXCLUDED.sport,
        status = EXCLUDED.status,
        is_live = EXCLUDED.is_live,
        updated_at = EXCLUDED.updated_at,
        sort_order = EXCLUDED.sort_order,
        data = EXCLUDED.data`,
      [m.id, m.sport, m.status ?? 'open', m.isLive, m.updatedAt ?? null, i, JSON.stringify(m)]
    );
  }

  await syncDeletions(client, 'boosted_specials', 'id', db.boostedSpecials.map((b) => b.id));
  for (let i = 0; i < db.boostedSpecials.length; i += 1) {
    const b = db.boostedSpecials[i];
    await client.query(
      `INSERT INTO boosted_specials (id, match_id, sort_order, data)
      VALUES ($1,$2,$3,$4::jsonb)
      ON CONFLICT (id) DO UPDATE SET
        match_id = EXCLUDED.match_id,
        sort_order = EXCLUDED.sort_order,
        data = EXCLUDED.data`,
      [b.id, b.matchId, i, JSON.stringify(b)]
    );
  }

  await syncDeletions(client, 'booking_codes', 'code', db.bookingCodes.map((c) => c.code));
  for (let i = 0; i < db.bookingCodes.length; i += 1) {
    const b = db.bookingCodes[i];
    await client.query(
      `INSERT INTO booking_codes (code, label, created_at, selections, usage_count, sort_order)
      VALUES ($1,$2,$3,$4::jsonb,$5,$6)
      ON CONFLICT (code) DO UPDATE SET
        label = EXCLUDED.label,
        selections = EXCLUDED.selections,
        usage_count = EXCLUDED.usage_count,
        sort_order = EXCLUDED.sort_order`,
      [b.code, b.label, b.createdAt, JSON.stringify(b.selections), b.usageCount ?? 0, i]
    );
  }

  await syncDeletions(client, 'bet_tickets', 'id', db.tickets.map((t) => t.id));
  for (let i = 0; i < db.tickets.length; i += 1) {
    const t = db.tickets[i];
    await client.query(
      `INSERT INTO bet_tickets (
        id, user_id, wallet_mode, booking_code, mode, selections, stake, total_odds,
        bonus_percent, potential_payout, cashout_offer, cashout_locked, cashout_lock_reason,
        settled_payout, status, currency, placed_at, settled_at, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      ON CONFLICT (id) DO UPDATE SET
        cashout_offer = EXCLUDED.cashout_offer,
        cashout_locked = EXCLUDED.cashout_locked,
        cashout_lock_reason = EXCLUDED.cashout_lock_reason,
        settled_payout = EXCLUDED.settled_payout,
        status = EXCLUDED.status,
        settled_at = EXCLUDED.settled_at,
        sort_order = EXCLUDED.sort_order`,
      [
        t.id,
        t.userId,
        t.walletMode,
        t.bookingCode,
        t.mode,
        JSON.stringify(t.selections),
        t.stake,
        t.totalOdds,
        t.bonusPercent,
        t.potentialPayout,
        t.cashoutOffer,
        Boolean(t.cashoutLocked),
        t.cashoutLockReason ?? null,
        t.settledPayout ?? null,
        t.status,
        t.currency,
        t.placedAt,
        t.settledAt ?? null,
        i,
      ]
    );
  }

  await syncDeletions(client, 'wallet_transactions', 'id', db.transactions.map((tx) => tx.id));
  for (let i = 0; i < db.transactions.length; i += 1) {
    const tx = db.transactions[i];
    await client.query(
      `INSERT INTO wallet_transactions (
        id, user_id, deposit_id, type, method_label, amount, currency, timestamp_label, reference, status, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status,
        method_label = EXCLUDED.method_label,
        sort_order = EXCLUDED.sort_order`,
      [
        tx.id,
        tx.userId,
        tx.depositId ?? null,
        tx.type,
        tx.methodLabel,
        tx.amount,
        tx.currency,
        tx.timestamp,
        tx.reference,
        tx.status ?? 'completed',
        i,
      ]
    );
  }

  for (const n of db.paymentNotifications) {
    await client.query(
      `INSERT INTO payment_notifications (
        id, provider, provider_event_id, provider_reference, deposit_id, status, amount, currency, processed_at, payload
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
      ON CONFLICT (provider_event_id) DO NOTHING`,
      [
        n.id,
        n.provider,
        n.providerEventId,
        n.providerReference,
        n.depositId ?? null,
        n.status,
        n.amount,
        n.currency,
        n.processedAt,
        JSON.stringify(n.payload ?? {}),
      ]
    );
    await client.query(
      `INSERT INTO payment_events (id, payment_id, event_type, payload, created_at)
       VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT (id) DO NOTHING`,
      [n.id, n.depositId ?? n.providerReference, n.status, JSON.stringify(n.payload ?? {}), n.processedAt]
    );
  }

  await client.query(
    `INSERT INTO cashier_settings (id, min_deposit, min_withdrawal, updated_at, updated_by)
    VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (id) DO UPDATE SET
      min_deposit = EXCLUDED.min_deposit,
      min_withdrawal = EXCLUDED.min_withdrawal,
      updated_at = EXCLUDED.updated_at,
      updated_by = EXCLUDED.updated_by`,
    [
      'default',
      db.cashierSettings.minDeposit,
      db.cashierSettings.minWithdrawal,
      db.cashierSettings.updatedAt ?? null,
      db.cashierSettings.updatedBy ?? null,
    ]
  );
}

export async function pgReadDb(seedFallback?: () => NexusDb): Promise<NexusDb> {
  await ensurePgSchema(seedFallback);
  const pool = getPgPool();
  const client = await pool.connect();
  try {
    return await readDbSnapshot(client);
  } finally {
    client.release();
  }
}

export async function pgMutateDb<M extends { result: unknown; save?: boolean }>(
  mutator: (db: NexusDb) => Promise<M> | M,
  seedFallback?: () => NexusDb
): Promise<M['result']> {
  await ensurePgSchema(seedFallback);
  const pool = getPgPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(7429103)');
    const db = await readDbSnapshot(client);
    const { result, save = true } = await mutator(db);
    if (save) {
      await writeDbSnapshot(client, db);
    }
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}


// Dedicated delivery ledger for webhook receipt/signature/processing timestamps.
export async function recordWebhookDeliveryAudit(
  eventId: string,
  verified: boolean,
  processed = false
): Promise<void> {
  await ensurePgSchema();
  const pool = getPgPool();
  const now = new Date().toISOString();
  await pool.query(
    `INSERT INTO webhook_deliveries (event_id, received_at, verified, processed_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id) DO UPDATE SET
       verified = EXCLUDED.verified,
       processed_at = COALESCE(EXCLUDED.processed_at, webhook_deliveries.processed_at)`,
    [eventId, now, verified, processed ? now : null]
  );
}

// Atomically claim a webhook event before asynchronous processing. A completed
// event can never be claimed again; a stuck claim can be retried after 10 minutes.
export async function claimWebhookDelivery(eventId: string): Promise<boolean> {
  await ensurePgSchema();
  const pool = getPgPool();
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const result = await pool.query(
    `INSERT INTO webhook_deliveries (event_id, received_at, verified, processed_at)
     VALUES ($1, $2, TRUE, NULL)
     ON CONFLICT (event_id) DO UPDATE SET
       received_at = EXCLUDED.received_at,
       verified = TRUE,
       processed_at = NULL
     WHERE webhook_deliveries.processed_at IS NULL
       AND webhook_deliveries.received_at < $3
     RETURNING event_id`,
    [eventId, now, staleBefore]
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

export async function finishWebhookDeliveryClaim(eventId: string, succeeded: boolean): Promise<void> {
  await ensurePgSchema();
  const pool = getPgPool();
  if (succeeded) {
    await recordWebhookDeliveryAudit(eventId, true, true);
    return;
  }
  const retryableReceivedAt = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  await pool.query(
    `UPDATE webhook_deliveries
     SET received_at = $2, processed_at = NULL
     WHERE event_id = $1`,
    [eventId, retryableReceivedAt]
  );
}

