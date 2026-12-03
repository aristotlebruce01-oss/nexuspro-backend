import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AuthUser,
  BetTicket,
  BoostedSpecial,
  CashierSettings,
  CommissionEntry,
  CurrencyCode,
  DepositLog,
  MatchEvent,
  PayoutAccount,
  StoredBookingCode,
  UserRole,
  WalletTransaction,
} from '../src/types/betting.ts';
import { ensurePgSchema, isPostgresConfigured, pgMutateDb, pgReadDb } from './pgStore.ts';

export interface StoredUser extends AuthUser {
  passwordHash: string;
  passwordSalt: string;
}

export interface StoredBetTicket extends BetTicket {
  userId: string;
  walletMode: 'real' | 'demo';
}

export interface StoredWalletTransaction extends WalletTransaction {
  userId: string;
  depositId?: string;
}

export interface PaymentNotificationRecord {
  id: string;
  provider: string;
  providerEventId: string;
  providerReference: string;
  depositId?: string;
  status: string;
  amount: number;
  currency: string;
  processedAt: string;
  payload: Record<string, unknown>;
}

export interface NexusDb {
  users: StoredUser[];
  deposits: DepositLog[];
  commissions: CommissionEntry[];
  payoutAccounts: PayoutAccount[];
  matches: MatchEvent[];
  boostedSpecials: BoostedSpecial[];
  bookingCodes: StoredBookingCode[];
  tickets: StoredBetTicket[];
  transactions: StoredWalletTransaction[];
  paymentNotifications: PaymentNotificationRecord[];
  cashierSettings: CashierSettings;
}

export function appendPaymentAuditEvent(
  db: NexusDb,
  deposit: DepositLog,
  eventType: string,
  eventId: string,
  payload: Record<string, unknown> = {},
): void {
  if (db.paymentNotifications.some((event) => event.providerEventId === eventId)) return;
  db.paymentNotifications.unshift({
    id: `audit-${crypto.randomUUID()}`,
    provider: 'shinobipay',
    providerEventId: eventId,
    providerReference: deposit.providerReference ?? deposit.id,
    depositId: deposit.id,
    status: eventType,
    amount: deposit.amount,
    currency: deposit.currency,
    processedAt: new Date().toISOString(),
    payload,
  });
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'nexuspro-db.json');

const DEFAULT_CASHIER_SETTINGS: CashierSettings = {
  minDeposit: 200,
  minWithdrawal: 50,
};

function createInitialDb(): NexusDb {
  return {
    users: [],
    deposits: [],
    commissions: [],
    payoutAccounts: [],
    matches: [],
    boostedSpecials: [],
    bookingCodes: [],
    tickets: [],
    transactions: [],
    paymentNotifications: [],
    cashierSettings: { ...DEFAULT_CASHIER_SETTINGS },
  };
}

export function loadFileDb(): NexusDb {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<NexusDb>;
      const rawSettings = parsed.cashierSettings;
      const cashierSettings: CashierSettings = {
        minDeposit:
          rawSettings && typeof rawSettings.minDeposit === 'number' && rawSettings.minDeposit > 0
            ? rawSettings.minDeposit
            : DEFAULT_CASHIER_SETTINGS.minDeposit,
        minWithdrawal:
          rawSettings &&
          typeof rawSettings.minWithdrawal === 'number' &&
          rawSettings.minWithdrawal > 0
            ? rawSettings.minWithdrawal
            : DEFAULT_CASHIER_SETTINGS.minWithdrawal,
        updatedAt: rawSettings?.updatedAt,
        updatedBy: rawSettings?.updatedBy,
      };
      return {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        deposits: Array.isArray(parsed.deposits)
          ? parsed.deposits.map((d) => ({ ...d, status: d.status ?? 'completed' }))
          : [],
        commissions: Array.isArray(parsed.commissions) ? parsed.commissions : [],
        payoutAccounts: Array.isArray(parsed.payoutAccounts) ? parsed.payoutAccounts : [],
        matches: Array.isArray(parsed.matches) ? parsed.matches : [],
        boostedSpecials: Array.isArray(parsed.boostedSpecials) ? parsed.boostedSpecials : [],
        bookingCodes: Array.isArray(parsed.bookingCodes) ? parsed.bookingCodes : [],
        tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
        transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
        paymentNotifications: Array.isArray(parsed.paymentNotifications)
          ? parsed.paymentNotifications
          : [],
        cashierSettings,
      };
    }
  } catch {
    // Fallback to clean DB if file is missing or unreadable
  }
  const fresh = createInitialDb();
  saveFileDb(fresh);
  return fresh;
}

export function saveFileDb(db: NexusDb): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2), 'utf-8');
  fs.renameSync(tmpFile, DB_FILE);
}

let fileMutex: Promise<void> = Promise.resolve();

function withFileMutex<T>(task: () => Promise<T> | T): Promise<T> {
  const run = fileMutex.then(() => task());
  fileMutex = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export async function initStore(): Promise<{ engine: 'postgresql' | 'file' }> {
  if (isPostgresConfigured()) {
    await ensurePgSchema(loadFileDb);
    return { engine: 'postgresql' };
  }
  loadFileDb();
  return { engine: 'file' };
}

export async function readStore(): Promise<NexusDb> {
  if (isPostgresConfigured()) {
    return pgReadDb(loadFileDb);
  }
  return withFileMutex(() => loadFileDb());
}

export async function mutateStore<M extends { result: unknown; save?: boolean }>(
  mutator: (db: NexusDb) => Promise<M> | M
): Promise<M['result']> {
  if (isPostgresConfigured()) {
    return pgMutateDb(mutator, loadFileDb);
  }
  return withFileMutex(async () => {
    const db = loadFileDb();
    const { result, save = true } = await mutator(db);
    if (save) {
      saveFileDb(db);
    }
    return result;
  });
}

export function hashPassword(
  password: string,
  existingSalt?: string
): { hash: string; salt: string } {
  const salt = existingSalt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash: derived, salt };
}

export function verifyPassword(password: string, hash: string, salt: string): boolean {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function sanitizeUser(user: StoredUser): AuthUser {
  return {
    id: user.id,
    name: user.name,
    contact: user.contact,
    phone: user.phone,
    email: user.email,
    role: user.role,
    referralCode: user.referralCode,
    referredByCode: user.referredByCode,
    referredByUserId: user.referredByUserId,
    balance: user.balance,
    demoBalance: user.demoBalance,
    currency: user.currency,
    createdAt: user.createdAt,
    isActive: user.isActive,
    withdrawalClearanceStep: user.withdrawalClearanceStep ?? 0,
    firstDepositBonusClaimed: Boolean(user.firstDepositBonusClaimed),
  };
}

export function generateUniqueReferralCode(role: UserRole, existingUsers: StoredUser[]): string {
  const prefix = role === 'admin' ? 'ADM' : role === 'super_admin' ? 'SUP' : 'SUB';
  const usedCodes = new Set<string>(
    existingUsers.flatMap((user) =>
      user.referralCode ? [user.referralCode.trim().toUpperCase()] : []
    )
  );

  // Use cryptographically strong random values and verify every candidate against
  // the current store. The old timestamp fallback could itself collide.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = `${prefix}_${crypto.randomInt(10_000_000, 100_000_000)}`;
    if (!usedCodes.has(candidate)) return candidate;
  }

  // Collision is extraordinarily unlikely, but never return a known duplicate.
  let candidate = '';
  do {
    candidate = `${prefix}_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  } while (usedCodes.has(candidate));
  return candidate;
}

export function isValidReferralCodeFormat(code: string): boolean {
  return /^[A-Z0-9_-]{3,24}$/i.test(code.trim());
}

export function normalizeCurrency(input: unknown): CurrencyCode {
  if (input === 'GHS' || input === 'NGN' || input === 'KES' || input === 'USD') {
    return input;
  }
  return 'GHS';
}
