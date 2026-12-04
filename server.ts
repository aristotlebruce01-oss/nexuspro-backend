import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { claimWebhookDelivery, finishWebhookDeliveryClaim, isPostgresConfigured, recordWebhookDeliveryAudit } from './server/pgStore.ts';
import {
  generateUniqueReferralCode,
  hashPassword,
  initStore,
  isValidReferralCodeFormat,
  mutateStore,
  normalizeCurrency,
  readStore,
  sanitizeUser,
  type NexusDb,
  type StoredBetTicket,
  type StoredUser,
  type StoredWalletTransaction,
  verifyPassword,
} from './server/store.ts';
import type {
  AuthUser,
  BetMode,
  BetSelection,
  BoostedSpecial,
  CashierSettings,
  CommissionEntry,
  CurrencyCode,
  DepositLog,
  MatchEvent,
  NewsArticle,
  PayoutAccount,
  PayoutChannel,
  StoredBookingCode,
  UserRole,
} from './src/types/betting.ts';
import {
  advanceAllMatchClocks,
  applyManualScoreAndMinute,
  applyVerificationResult,
  finishMatch,
  haltMatchHalfTime,
  isIncomingMatchNewer,
  pauseMatch,
  stampMatchUpdate,
  startMatchLive,
  syncTargetScoresOnMatch,
} from './src/utils/matchClock.ts';
import { ensureMatchMarkets } from './src/utils/sportyMarkets.ts';
import {
  evaluateTicketAutoSettlement,
  evaluateTicketCashoutAndLock,
} from './src/utils/ticketLiveEngine.ts';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const configuredSessionSecret = process.env.SESSION_SECRET?.trim();
if (process.env.NODE_ENV === 'production' && !configuredSessionSecret) {
  throw new Error('SESSION_SECRET must be configured in production.');
}
if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL?.trim()) {
  throw new Error('DATABASE_URL must be configured in production. Persistent PostgreSQL storage is required.');
}
const SESSION_SECRET = configuredSessionSecret || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

const CURRENCY_RATE_FROM_GHS: Record<CurrencyCode, number> = {
  GHS: 1,
  NGN: 110,
  KES: 9,
  USD: 0.068,
};

const WITHDRAWAL_CLEARANCE_AMOUNTS: readonly number[] = [200, 100, 500];

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

interface AuthenticatedRequest extends RawBodyRequest {
  authUser?: StoredUser;
}

// Accept the documented SHINOBIPAY_API_BASE (.../v1) and the legacy API_URL.
// Internally return the origin so callers append /v1 exactly once.
function getShinobiPayApiRoot(): string {
  const configured = (process.env.SHINOBIPAY_API_BASE || process.env.SHINOBIPAY_API_URL || 'https://akwapayapi.onrender.com').trim().replace(/\/$/, '');
  return configured.replace(/\/v1$/i, '');
}

function asyncHandler(
  fn: (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      console.error('API route error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'An internal server error occurred. Please try again.' });
      }
    });
  };
}

function signToken(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, exp: Date.now() + TOKEN_TTL_MS }),
    'utf-8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf-8');
  const expectedBuf = Buffer.from(expectedSig, 'utf-8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as {
      uid?: string;
      exp?: number;
    };
    if (!parsed.uid || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    return parsed.uid;
  } catch {
    return null;
  }
}

async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const token = authHeader.slice(7).trim();
    const userId = verifyToken(token);
    if (!userId) {
      res.status(401).json({ error: 'Invalid or expired session.' });
      return;
    }

    const db = await readStore();
    const user = db.users.find((u) => u.id === userId);
    if (!user || !user.isActive) {
      res.status(401).json({ error: 'Account is inactive or not found.' });
      return;
    }

    req.authUser = user;
    next();
  } catch (err) {
    console.error('Auth lookup error:', err);
    res.status(500).json({ error: 'Unable to verify session.' });
  }
}

function requireRole(...allowedRoles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.authUser || !allowedRoles.includes(req.authUser.role)) {
      res.status(403).json({ error: 'Insufficient permissions for this action.' });
      return;
    }
    next();
  };
}

function cleanString(value: unknown, maxLen = 120): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function getAccaBonusPercent(legCount: number): number {
  if (legCount < 3) return 0;
  if (legCount === 3) return 3;
  if (legCount === 4) return 5;
  if (legCount === 5) return 8;
  if (legCount <= 7) return 12;
  if (legCount <= 10) return 20;
  return 30;
}

function generateServerBookingCode(existing: StoredBookingCode[]): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 25; attempt += 1) {
    let suffix = '';
    for (let i = 0; i < 5; i += 1) {
      suffix += chars[crypto.randomInt(0, chars.length)];
    }
    const candidate = `NP-${suffix}`;
    if (!existing.some((b) => b.code.toUpperCase() === candidate)) {
      return candidate;
    }
  }
  return `NP-${Date.now().toString(36).toUpperCase().slice(-5)}`;
}

function generateServerTicketId(existing: StoredBetTicket[]): string {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const num = crypto.randomInt(1_000_000, 9_999_999);
    const candidate = `TKT-${num}`;
    if (!existing.some((t) => t.id === candidate)) {
      return candidate;
    }
  }
  return `TKT-${Date.now().toString().slice(-7)}`;
}

function resolveAuthoritativeSelection(
  db: NexusDb,
  rawItem: Record<string, unknown>
): { ok: true; selection: BetSelection } | { ok: false; error: string } {
  const matchId = cleanString(rawItem.matchId, 80);
  const rawId = cleanString(rawItem.id ?? rawItem.selectionId, 160);
  const rawMarketName = cleanString(rawItem.marketName, 100);
  const rawOutcomeLabel = cleanString(rawItem.outcomeLabel, 100);
  const isBoosted = Boolean(rawItem.isBoosted) || rawId.startsWith('boost__');

  if (!matchId) {
    return { ok: false, error: 'Each selection must reference a valid match.' };
  }

  const rawMatch = db.matches.find((m) => m.id === matchId);
  if (rawMatch) {
    const hydrated = ensureMatchMarkets(rawMatch);
    if (
      hydrated.status === 'finished' ||
      hydrated.matchPhase === 'finished' ||
      hydrated.isLive ||
      hydrated.status === 'ht' ||
      hydrated.status === 'paused'
    ) {
      return {
        ok: false,
        error:
          hydrated.status === 'finished' || hydrated.matchPhase === 'finished'
            ? `${hydrated.homeTeam} vs ${hydrated.awayTeam} has already finished.`
            : `${hydrated.homeTeam} vs ${hydrated.awayTeam} is in-play — live betting is closed.`,
      };
    }

    if (isBoosted) {
      const boostId = rawId.startsWith('boost__') ? rawId.slice(7) : '';
      const special = db.boostedSpecials.find(
        (sp) =>
          (boostId && sp.id === boostId) ||
          (sp.matchId === matchId &&
            sp.selectionLabel.toLowerCase() === rawOutcomeLabel.toLowerCase())
      );
      if (special && Number.isFinite(special.boostedOdds) && special.boostedOdds > 1) {
        return {
          ok: true,
          selection: {
            id: `boost__${special.id}`,
            matchId: special.matchId,
            matchTitle: special.title,
            league: special.league,
            marketName: 'Daily Odds Boost',
            outcomeLabel: special.selectionLabel,
            odds: Number(special.boostedOdds.toFixed(2)),
            isLive: Boolean(hydrated.isLive),
            isBoosted: true,
          },
        };
      }
    }

    let matchedMarketId = '';
    let matchedOutcomeId = '';
    const parts = rawId.split('__');
    if (parts.length === 3 && parts[0] === matchId) {
      matchedMarketId = parts[1];
      matchedOutcomeId = parts[2];
    }

    const allMarkets = [hydrated.mainMarket, ...(hydrated.extraMarkets ?? [])];
    for (const mkt of allMarkets) {
      const marketMatchById = matchedMarketId && mkt.id === matchedMarketId;
      const marketMatchByName =
        rawMarketName && mkt.name.toLowerCase() === rawMarketName.toLowerCase();
      if (!marketMatchById && !marketMatchByName) continue;

      for (const out of mkt.outcomes) {
        const outcomeMatchById = matchedOutcomeId && out.id === matchedOutcomeId;
        const outcomeMatchByLabel =
          rawOutcomeLabel && out.label.toLowerCase() === rawOutcomeLabel.toLowerCase();
        if (outcomeMatchById || outcomeMatchByLabel) {
          if (!Number.isFinite(out.odds) || out.odds <= 1) {
            return { ok: false, error: 'Selected market odds are currently suspended.' };
          }
          return {
            ok: true,
            selection: {
              id: `${hydrated.id}__${mkt.id}__${out.id}`,
              matchId: hydrated.id,
              matchTitle: `${hydrated.homeTeam} vs ${hydrated.awayTeam}`,
              league: hydrated.league,
              marketName: mkt.name,
              outcomeLabel: out.label,
              odds: Number(out.odds.toFixed(2)),
              isLive: Boolean(hydrated.isLive),
            },
          };
        }
      }
    }

    return {
      ok: false,
      error: `Market selection "${rawOutcomeLabel || rawId}" is unavailable for ${hydrated.homeTeam} vs ${hydrated.awayTeam}.`,
    };
  }

  // Boosted special without underlying match object
  if (isBoosted) {
    const boostId = rawId.startsWith('boost__') ? rawId.slice(7) : '';
    const special = db.boostedSpecials.find(
      (sp) => (boostId && sp.id === boostId) || sp.matchId === matchId
    );
    if (special && Number.isFinite(special.boostedOdds) && special.boostedOdds > 1) {
      return {
        ok: true,
        selection: {
          id: `boost__${special.id}`,
          matchId: special.matchId,
          matchTitle: special.title,
          league: special.league,
          marketName: 'Daily Odds Boost',
          outcomeLabel: special.selectionLabel,
          odds: Number(special.boostedOdds.toFixed(2)),
          isLive: false,
          isBoosted: true,
        },
      };
    }
  }

  return { ok: false, error: `Match "${matchId}" was not found or is closed.` };
}

function settleSportsbookAndTicketsInDb(db: NexusDb, nowMs = Date.now()): boolean {
  let dirty = false;

  const { matches: tickedMatches, changed: clockChanged } = advanceAllMatchClocks(
    db.matches,
    nowMs
  );
  if (clockChanged) {
    dirty = true;
  }

  const hydrated = tickedMatches.map((m) => {
    const withMarkets = ensureMatchMarkets(m);
    return withMarkets.status === 'finished' ? applyVerificationResult(withMarkets, nowMs) : withMarkets;
  });

  if (
    hydrated.some(
      (m, idx) => (m.extraMarkets?.length ?? 0) !== (tickedMatches[idx]?.extraMarkets?.length ?? 0)
    )
  ) {
    dirty = true;
  }
  db.matches = hydrated;

  const nowIso = new Date(nowMs).toISOString();
  const timeLabel = new Date(nowMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  for (const ticket of db.tickets) {
    if (ticket.status !== 'open') continue;

    const autoOutcome = evaluateTicketAutoSettlement(ticket, db.matches);
    if (autoOutcome === 'won' || autoOutcome === 'lost') {
      dirty = true;
      const won = autoOutcome === 'won';
      const settledPayout = won ? Number(ticket.potentialPayout.toFixed(2)) : 0;
      ticket.status = autoOutcome;
      ticket.settledPayout = settledPayout;
      ticket.cashoutLocked = true;
      ticket.settledAt = nowIso;

      if (won && settledPayout > 0) {
        const owner = db.users.find((u) => u.id === ticket.userId);
        if (owner) {
          if (ticket.walletMode === 'demo') {
            owner.demoBalance = Number((owner.demoBalance + settledPayout).toFixed(2));
          } else {
            owner.balance = Number((owner.balance + settledPayout).toFixed(2));
          }
          db.transactions.unshift({
            id: `tx-win-${nowMs}-${crypto.randomBytes(2).toString('hex')}`,
            userId: owner.id,
            type: 'bet_payout',
            methodLabel: 'Ticket Settled (Won)',
            amount: settledPayout,
            currency: ticket.currency,
            timestamp: timeLabel,
            reference: ticket.id,
            status: 'completed',
          });
        }
      }
      continue;
    }

    const cashoutEval = evaluateTicketCashoutAndLock(ticket, db.matches);
    if (
      cashoutEval.cashoutOffer !== ticket.cashoutOffer ||
      Boolean(cashoutEval.cashoutLocked) !== Boolean(ticket.cashoutLocked) ||
      cashoutEval.cashoutLockReason !== ticket.cashoutLockReason
    ) {
      dirty = true;
      ticket.cashoutOffer = cashoutEval.cashoutOffer;
      ticket.cashoutLocked = cashoutEval.cashoutLocked;
      ticket.cashoutLockReason = cashoutEval.cashoutLockReason;
    }
  }

  return dirty;
}

function verifyPaymentWebhookSignature(req: RawBodyRequest): { ok: boolean; provider: string; error?: string } {
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET?.trim() || '';
  const paystackSecret = process.env.PAYSTACK_SECRET_KEY?.trim() || '';

  if (!webhookSecret && !paystackSecret && !process.env.SHINOBIPAY_WEBHOOK_SECRET?.trim()) {
    return {
      ok: false,
      provider: 'unknown',
      error: 'Payment webhook secret is not configured on the server.',
    };
  }

  const rawPayload = req.rawBody;
  if (!rawPayload) return { ok: false, provider: 'unknown', error: 'Raw webhook body is unavailable; signature cannot be verified.' };

  // ShinobiPay (AkwaPay API v1): HMAC-SHA256 over "<timestamp>.<raw body>".
  const shinobiSecret = process.env.SHINOBIPAY_WEBHOOK_SECRET?.trim() || '';
  const shinobiSig = cleanString(req.headers['x-akwapay-signature'], 500);
  if (shinobiSecret && shinobiSig) {
    const parts = Object.fromEntries(
      shinobiSig.split(',').map((part) => {
        const index = part.indexOf('=');
        return index > 0 ? [part.slice(0, index).trim(), part.slice(index + 1).trim()] : ['', ''];
      }).filter(([key, value]) => Boolean(key && value))
    );
    const timestamp = Number(parts.t);
    const signature = String(parts.v1 || '');
    const age = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
    if (!Number.isFinite(timestamp) || !signature || age > 300 || !/^[a-f0-9]{64}$/i.test(signature)) {
      return { ok: false, provider: 'shinobipay', error: 'Invalid or expired ShinobiPay webhook signature.' };
    }
    const expected = crypto.createHmac('sha256', shinobiSecret)
      .update(`${timestamp}.${rawPayload}`)
      .digest('hex');
    const a = Buffer.from(signature.toLowerCase(), 'hex');
    const b = Buffer.from(expected.toLowerCase(), 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { ok: true, provider: 'shinobipay' };
    }
    return { ok: false, provider: 'shinobipay', error: 'Invalid ShinobiPay webhook signature.' };
  }

  const paystackSig = cleanString(req.headers['x-paystack-signature'], 200);
  if (paystackSecret && paystackSig) {
    const expected = crypto
      .createHmac('sha512', paystackSecret)
      .update(rawPayload)
      .digest('hex');
    const a = Buffer.from(paystackSig.toLowerCase(), 'utf-8');
    const b = Buffer.from(expected.toLowerCase(), 'utf-8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { ok: true, provider: 'paystack' };
    }
    return { ok: false, provider: 'paystack', error: 'Invalid Paystack webhook signature.' };
  }

  const sigHeader = cleanString(req.headers['x-payment-signature'], 200);
  if (webhookSecret && sigHeader) {
    const normalizedSig = sigHeader.startsWith('sha256=') ? sigHeader.slice(7) : sigHeader;
    const expected = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawPayload)
      .digest('hex');
    const a = Buffer.from(normalizedSig.toLowerCase(), 'utf-8');
    const b = Buffer.from(expected.toLowerCase(), 'utf-8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { ok: true, provider: 'nexuspay' };
    }
    return { ok: false, provider: 'nexuspay', error: 'Invalid payment webhook signature.' };
  }

  return { ok: false, provider: 'unknown', error: 'Missing or invalid payment signature header.' };
}

function applyVerifiedPaymentConfirmationInDb(
  db: NexusDb,
  params: {
    provider: string;
    eventId: string;
    providerReference: string;
    status: 'success' | 'failed';
    amount?: number;
    currency?: string;
    failureReason?: string;
    payload: Record<string, unknown>;
  }
): {
  httpStatus: number;
  body: Record<string, unknown>;
  save: boolean;
} {
  const { provider, eventId, providerReference, status, amount, currency, failureReason, payload } = params;

  // Idempotency guard: duplicate provider event IDs must never re-credit
  if (db.paymentNotifications.some((n) => n.providerEventId === eventId)) {
    return {
      httpStatus: 200,
      body: {
        ok: true,
        duplicate: true,
        message: 'Duplicate payment notification ignored.',
      },
      save: false,
    };
  }

  const deposit = db.deposits.find(
    (d) =>
      (d.providerReference && d.providerReference.toUpperCase() === providerReference.toUpperCase()) ||
      d.id === providerReference
  );

  if (!deposit) {
    return {
      httpStatus: 404,
      body: { ok: false, error: `Deposit reference "${providerReference}" not found.` },
      save: false,
    };
  }

  const nowIso = new Date().toISOString();
  const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // Secondary guard: already completed deposit must never credit a second time
  if (deposit.status === 'completed') {
    db.paymentNotifications.unshift({
      id: `pn-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      provider,
      providerEventId: eventId,
      providerReference: deposit.providerReference ?? deposit.id,
      depositId: deposit.id,
      status: 'duplicate_ignored',
      amount: deposit.amount,
      currency: deposit.currency,
      processedAt: nowIso,
      payload,
    });
    return {
      httpStatus: 200,
      body: {
        ok: true,
        duplicate: true,
        message: 'Deposit already confirmed; duplicate notification ignored.',
      },
      save: true,
    };
  }

  if (deposit.status === 'failed' || status === 'failed') {
    deposit.status = 'failed';
    deposit.confirmedAt = nowIso;
    if (failureReason) deposit.providerFailureReason = failureReason;
    deposit.providerEventId = eventId;
    for (const tx of db.transactions) {
      if (tx.depositId === deposit.id || tx.reference === deposit.providerReference) {
        tx.status = 'failed';
      }
    }
    db.paymentNotifications.unshift({
      id: `pn-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      provider,
      providerEventId: eventId,
      providerReference: deposit.providerReference ?? deposit.id,
      depositId: deposit.id,
      status: 'failed',
      amount: deposit.amount,
      currency: deposit.currency,
      processedAt: nowIso,
      payload,
    });
    return {
      httpStatus: 200,
      body: {
        ok: true,
        duplicate: false,
        status: 'failed',
        deposit,
      },
      save: true,
    };
  }

  // Success requires authoritative merchant_amount and currency. The provider's
  // gross amount includes customer fees and must never be used for wallet credit.
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return { httpStatus: 409, body: { ok: false, error: 'Verified merchant amount is missing; deposit remains pending.' }, save: false };
  }
  if (Math.round(amount * 100) !== Math.round(deposit.amount * 100)) {
    return {
      httpStatus: 400,
      body: { ok: false, error: 'Payment amount does not match pending deposit.' },
      save: false,
    };
  }
  if (!currency || currency.toUpperCase() !== deposit.currency) {
    return {
      httpStatus: 400,
      body: { ok: false, error: 'Payment currency does not match pending deposit.' },
      save: false,
    };
  }

  const actor = db.users.find((u) => u.id === deposit.userId);
  if (!actor) {
    return {
      httpStatus: 404,
      body: { ok: false, error: 'Deposit account holder no longer exists.' },
      save: false,
    };
  }

  // Credit first-deposit GHS 50 bonus ONLY upon confirmed regular deposit (never on pending)
  let bonusCredited = 0;
  if (!deposit.clearanceStep) {
    const hasCompletedPriorDeposit =
      Boolean(actor.firstDepositBonusClaimed) ||
      db.deposits.some(
        (d) => d.id !== deposit.id && d.userId === actor.id && d.status === 'completed'
      );
    if (!hasCompletedPriorDeposit) {
      bonusCredited = Number((50 * (CURRENCY_RATE_FROM_GHS[deposit.currency] ?? 1)).toFixed(2));
      actor.firstDepositBonusClaimed = true;
    }
  } else {
    const currentStep = actor.withdrawalClearanceStep ?? 0;
    if (deposit.clearanceStep === currentStep + 1) {
      actor.withdrawalClearanceStep = deposit.clearanceStep;
    }
  }

  actor.balance = Number((actor.balance + deposit.amount + bonusCredited).toFixed(2));
  deposit.status = 'completed';
  deposit.confirmedAt = nowIso;
  deposit.providerEventId = eventId;
  deposit.bonusCredited = bonusCredited;

  // Award Admin (100%) / Sub-Admin (70%) commission ONLY after verified completion
  const staffReferrer = actor.referredByUserId
    ? db.users.find(
        (u) =>
          u.id === actor.referredByUserId &&
          (u.role === 'sub_admin' || u.role === 'admin' || u.role === 'super_admin')
      )
    : undefined;

  const commissionRecipient =
    actor.role === 'admin' || actor.role === 'super_admin' || actor.role === 'sub_admin'
      ? actor
      : staffReferrer;

  const commissionRate = commissionRecipient
    ? commissionRecipient.role === 'sub_admin'
      ? 0.7
      : 1.0
    : 0;
  const commissionAmount = commissionRecipient
    ? Number((deposit.amount * commissionRate).toFixed(2))
    : 0;

  deposit.subAdminId = commissionRecipient?.id;
  deposit.commissionRate = commissionRate;
  deposit.commissionAmount = commissionAmount;

  if (commissionRecipient && commissionAmount > 0) {
    const commissionEntry: CommissionEntry = {
      id: `com-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      depositId: deposit.id,
      subAdminId: commissionRecipient.id,
      userId: actor.id,
      userName: actor.name,
      userContact: actor.contact,
      depositAmount: deposit.amount,
      currency: deposit.currency,
      commissionRate,
      commissionAmount,
      createdAt: nowIso,
    };
    db.commissions.unshift(commissionEntry);
  }

  let updatedPendingTx = false;
  for (const tx of db.transactions) {
    if (tx.depositId === deposit.id || tx.reference === deposit.providerReference) {
      tx.status = 'completed';
      tx.timestamp = timeLabel;
      updatedPendingTx = true;
    }
  }
  if (!updatedPendingTx) {
    db.transactions.unshift({
      id: `tx-dep-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      userId: actor.id,
      depositId: deposit.id,
      type: 'deposit',
      methodLabel: deposit.methodLabel,
      amount: deposit.amount,
      currency: deposit.currency,
      timestamp: timeLabel,
      reference: deposit.providerReference ?? deposit.phoneOrRef,
      status: 'completed',
    });
  }

  if (bonusCredited > 0) {
    db.transactions.unshift({
      id: `tx-bonus-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      userId: actor.id,
      depositId: deposit.id,
      type: 'deposit',
      methodLabel: 'First Deposit Free Bonus',
      amount: bonusCredited,
      currency: deposit.currency,
      timestamp: timeLabel,
      reference: 'WELCOME-50',
      status: 'completed',
    });
  }

  db.paymentNotifications.unshift({
    id: `pn-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    provider,
    providerEventId: eventId,
    providerReference: deposit.providerReference ?? deposit.id,
    depositId: deposit.id,
    status: 'completed',
    amount: deposit.amount,
    currency: deposit.currency,
    processedAt: nowIso,
    payload,
  });

  return {
    httpStatus: 200,
    body: {
      ok: true,
      duplicate: false,
      status: 'completed',
      deposit,
      bonusCredited,
      user: sanitizeUser(actor),
    },
    save: true,
  };
}

async function startServer() {
  const { engine } = await initStore();

  // Backfill referral codes for legacy Admin/Sub-Admin accounts created before
  // automatic code assignment was enabled. Only missing codes are changed.
  await mutateStore((db) => {
    let changed = false;
    for (const user of db.users) {
      if ((user.role === 'admin' || user.role === 'sub_admin') && !user.referralCode) {
        user.referralCode = generateUniqueReferralCode(user.role, db.users);
        changed = true;
      }
    }
    return { result: undefined, save: changed };
  });

  console.log(`NexusPro storage engine initialized: ${engine} (PostgreSQL active: ${isPostgresConfigured()})`);

  const app = express();
  app.set('trust proxy', 1);
  app.set('etag', false);

  // Vercel hosts the browser app separately; allow only configured frontend origins.
  const allowedOrigins = new Set(
    [process.env.FRONTEND_URL, process.env.FRONTEND_URLS]
      .filter(Boolean)
      .flatMap((value) => String(value).split(','))
      .map((value) => value.trim().replace(/\/$/, ''))
      .filter(Boolean)
  );
  const allowVercelPreviews = process.env.ALLOW_VERCEL_PREVIEWS === 'true';
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const isAllowedVercelPreview = Boolean(
      allowVercelPreviews &&
      origin &&
      (() => {
        try {
          return new URL(origin).hostname.endsWith('.vercel.app');
        } catch {
          return false;
        }
      })()
    );

    if (origin && (allowedOrigins.has(origin.replace(/\/$/, '')) || isAllowedVercelPreview)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Cache-Control');
    }

    if (req.method === 'OPTIONS') {
      return res.sendStatus(origin && !allowedOrigins.has(origin.replace(/\/$/, '')) && !isAllowedVercelPreview ? 403 : 204);
    }
    next();
  });

  app.get('/', (_req, res) => {
    res.status(200).json({
      status: 'online',
      service: 'NexusPro Backend API',
      health: '/health',
    });
  });

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', storage: 'postgresql' });
  });
  app.use('/api', (_req, res, next) => {
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0'
    );
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
  });
  app.use(
    express.json({
      limit: '10mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    })
  );

  // Public bootstrap status
  app.get(
    '/api/auth/status',
    asyncHandler(async (_req, res) => {
      const db = await readStore();
      const hasSuperAdmin = db.users.some((u) => u.role === 'super_admin' && u.isActive);
      res.json({ hasSuperAdmin, passcodeConfigured: false });
    })
  );

  // First-run Super Admin claim route (locks automatically once a Super Admin exists)
  app.post(
    '/api/auth/claim-super-admin',
    asyncHandler(async (req, res) => {
      const name = cleanString(req.body?.name, 80);
      const contact = cleanString(req.body?.contact, 80);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';

      if (!name || !contact || password.length < 6) {
        res
          .status(400)
          .json({ error: 'Name, contact, and a password of at least 6 characters are required.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const existingSuper = db.users.find((u) => u.role === 'super_admin');
        if (existingSuper) {
          return {
            result: { status: 409, body: { error: 'Super Admin account has already been claimed.' } },
            save: false,
          };
        }
        if (db.users.some((u) => u.contact.toLowerCase() === contact.toLowerCase())) {
          return {
            result: { status: 409, body: { error: 'An account with this contact already exists.' } },
            save: false,
          };
        }

        const { hash, salt } = hashPassword(password);
        const newSuper: StoredUser = {
          id: `usr-sup-${Date.now()}`,
          name,
          contact,
          role: 'super_admin',
          referralCode: generateUniqueReferralCode('super_admin', db.users),
          balance: 0,
          demoBalance: 5000,
          currency: normalizeCurrency(req.body?.currency),
          createdAt: new Date().toISOString(),
          isActive: true,
          passwordHash: hash,
          passwordSalt: salt,
        };
        db.users.push(newSuper);
        return {
          result: {
            status: 201,
            body: { token: signToken(newSuper.id), user: sanitizeUser(newSuper) },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Login
  app.post(
    '/api/auth/login',
    asyncHandler(async (req, res) => {
      const contact = cleanString(req.body?.contact, 80);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!contact || !password) {
        res.status(400).json({ error: 'Mobile number or email and password are required.' });
        return;
      }

      const db = await readStore();
      const lookup = contact.toLowerCase();
      const lookupDigits = contact.replace(/\D/g, '');
      const user = db.users.find((u) => {
        if (u.contact.toLowerCase() === lookup) return true;
        if (u.phone && u.phone.toLowerCase() === lookup) return true;
        if (u.email && u.email.toLowerCase() === lookup) return true;
        if (lookupDigits.length >= 7) {
          const contactDigits = u.contact.replace(/\D/g, '');
          const phoneDigits = (u.phone ?? '').replace(/\D/g, '');
          if (contactDigits === lookupDigits || phoneDigits === lookupDigits) return true;
        }
        return false;
      });
      if (!user) {
        res.status(401).json({ error: 'Invalid credentials.' });
        return;
      }
      if (!user.isActive) {
        res.status(403).json({ error: 'Account has been deactivated by an administrator.' });
        return;
      }
      if (!verifyPassword(password, user.passwordHash, user.passwordSalt)) {
        res.status(401).json({ error: 'Invalid credentials.' });
        return;
      }

      res.json({
        token: signToken(user.id),
        user: sanitizeUser(user),
      });
    })
  );

  // Verify referral code (public, non-PII)
  app.get(
    '/api/auth/verify-referral',
    asyncHandler(async (req, res) => {
      const rawCode = cleanString(req.query.code, 24).toUpperCase();
      if (!rawCode || !isValidReferralCodeFormat(rawCode)) {
        res.json({ valid: false });
        return;
      }

      const db = await readStore();
      const referrer = db.users.find(
        (u) =>
          u.isActive &&
          (u.role === 'admin' || u.role === 'sub_admin') &&
          u.referralCode?.toUpperCase() === rawCode
      );

      if (!referrer) {
        res.json({ valid: false });
        return;
      }

      res.json({
        valid: true,
        referralCode: referrer.referralCode,
        referrerRole: referrer.role,
      });
    })
  );

  // Public user registration (REQUIRES valid Admin or Sub-Admin referral code, plus both phone and email)
  app.post(
    '/api/auth/signup',
    asyncHandler(async (req, res) => {
      const name = cleanString(req.body?.name, 80);
      const phone = cleanString(req.body?.phone ?? req.body?.contact, 40);
      const email = cleanString(req.body?.email, 80).toLowerCase();
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const confirmPassword = typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : '';
      const referralCode = cleanString(req.body?.referralCode, 24).toUpperCase();

      if (!name || !phone || !email || password.length < 6) {
        res
          .status(400)
          .json({ error: 'Full name, mobile number, email, and password (6+ chars) are required.' });
        return;
      }

      if (password !== confirmPassword) {
        res.status(400).json({ error: 'Passwords do not match.' });
        return;
      }

      const phoneDigits = phone.replace(/\D/g, '');
      if (phoneDigits.length < 7) {
        res.status(400).json({ error: 'Please enter a valid mobile number.' });
        return;
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }

      if (!referralCode || !isValidReferralCodeFormat(referralCode)) {
        res
          .status(400)
          .json({ error: 'A valid Admin or Sub-Admin referral code is required to sign up.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const referrer = db.users.find(
          (u) =>
            u.isActive &&
            (u.role === 'admin' || u.role === 'sub_admin') &&
            u.referralCode?.toUpperCase() === referralCode
        );

        if (!referrer) {
          return {
            result: {
              status: 400,
              body: {
                error: 'Referral code not found or inactive. Only Admin or Sub-Admin codes are valid.',
              },
            },
            save: false,
          };
        }

        if (
          db.users.some((u) => {
            const existingPhoneDigits = (u.phone ?? u.contact).replace(/\D/g, '');
            return (
              u.contact.toLowerCase() === phone.toLowerCase() ||
              (u.phone && u.phone.toLowerCase() === phone.toLowerCase()) ||
              (existingPhoneDigits.length >= 7 && existingPhoneDigits === phoneDigits)
            );
          })
        ) {
          return {
            result: { status: 409, body: { error: 'An account with this mobile number already exists.' } },
            save: false,
          };
        }

        if (
          db.users.some(
            (u) =>
              (u.email && u.email.toLowerCase() === email) || u.contact.toLowerCase() === email
          )
        ) {
          return {
            result: { status: 409, body: { error: 'An account with this email address already exists.' } },
            save: false,
          };
        }

        const { hash, salt } = hashPassword(password);
        const newUser: StoredUser = {
          id: `usr-${Date.now()}`,
          name,
          contact: phone,
          phone,
          email,
          role: 'user',
          referredByCode: referrer.referralCode,
          referredByUserId: referrer.id,
          balance: 0,
          demoBalance: 0,
          currency: normalizeCurrency(req.body?.currency),
          createdAt: new Date().toISOString(),
          isActive: true,
          passwordHash: hash,
          passwordSalt: salt,
        };

        db.users.push(newUser);
        return {
          result: {
            status: 201,
            body: { token: signToken(newUser.id), user: sanitizeUser(newUser) },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Current authenticated user
  app.get(
    '/api/auth/me',
    requireAuth,
    asyncHandler(async (req, res) => {
      res.json({ user: sanitizeUser(req.authUser!) });
    })
  );

  // Staff & User directory (RBAC enforced)
  app.get(
    '/api/staff/users',
    requireAuth,
    requireRole('super_admin', 'admin', 'sub_admin'),
    asyncHandler(async (req, res) => {
      const db = await readStore();
      const actor = req.authUser!;

      if (actor.role === 'super_admin') {
        res.json({ users: db.users.map(sanitizeUser) });
        return;
      }
      if (actor.role === 'admin') {
        res.json({
          users: db.users.filter((u) => u.role !== 'super_admin').map(sanitizeUser),
        });
        return;
      }
      res.json({
        users: db.users.filter((u) => u.referredByUserId === actor.id).map(sanitizeUser),
      });
    })
  );

  // Create Admin or Sub-Admin
  app.post(
    '/api/staff/users',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const actor = req.authUser!;
      const name = cleanString(req.body?.name, 80);
      const contact = cleanString(req.body?.contact, 80);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const requestedRole = req.body?.role as UserRole;
      const customCode = cleanString(req.body?.referralCode, 24).toUpperCase();

      if (!name || !contact || password.length < 6) {
        res
          .status(400)
          .json({ error: 'Name, contact, and password (6+ chars) are required.' });
        return;
      }
      if (requestedRole !== 'admin' && requestedRole !== 'sub_admin') {
        res.status(400).json({ error: 'Staff role must be admin or sub_admin.' });
        return;
      }
      if (actor.role === 'admin' && requestedRole !== 'sub_admin') {
        res.status(403).json({ error: 'Admins can only onboard Sub-Admin accounts.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        if (db.users.some((u) => u.contact.toLowerCase() === contact.toLowerCase())) {
          return {
            result: { status: 409, body: { error: 'Contact already registered.' } },
            save: false,
          };
        }

        let referralCode = customCode;
        if (referralCode) {
          if (!isValidReferralCodeFormat(referralCode)) {
            return {
              result: {
                status: 400,
                body: { error: 'Referral code must be 3-24 alphanumeric/_/- chars.' },
              },
              save: false,
            };
          }
          if (db.users.some((u) => u.referralCode?.toUpperCase() === referralCode)) {
            return {
              result: { status: 409, body: { error: 'Referral code is already assigned.' } },
              save: false,
            };
          }
        } else {
          referralCode = generateUniqueReferralCode(requestedRole, db.users);
        }

        const { hash, salt } = hashPassword(password);
        const created: StoredUser = {
          id: `usr-${crypto.randomUUID()}`,
          name,
          contact,
          role: requestedRole,
          referralCode,
          referredByCode: actor.referralCode,
          referredByUserId: actor.id,
          balance: 0,
          demoBalance: 1000,
          currency: normalizeCurrency(req.body?.currency ?? actor.currency),
          createdAt: new Date().toISOString(),
          isActive: true,
          passwordHash: hash,
          passwordSalt: salt,
        };
        db.users.push(created);
        return { result: { status: 201, body: { user: sanitizeUser(created) } }, save: true };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Edit staff/user profile
  app.patch(
    '/api/staff/users/:id',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const actor = req.authUser!;
      const targetId = req.params.id;

      const outcome = await mutateStore((db) => {
        const target = db.users.find((u) => u.id === targetId);
        if (!target) {
          return { result: { status: 404, body: { error: 'User not found.' } }, save: false };
        }
        if (actor.role === 'admin' && (target.role === 'super_admin' || target.role === 'admin')) {
          return {
            result: {
              status: 403,
              body: {
                error: 'Admins cannot modify, demote, or deactivate Super Admin or Admin accounts.',
              },
            },
            save: false,
          };
        }
        if (target.id === actor.id && req.body?.isActive === false) {
          return {
            result: { status: 400, body: { error: 'You cannot deactivate your own account.' } },
            save: false,
          };
        }

        if (typeof req.body?.name === 'string' && req.body.name.trim()) {
          target.name = cleanString(req.body.name, 80);
        }
        if (typeof req.body?.contact === 'string' && req.body.contact.trim()) {
          const nextContact = cleanString(req.body.contact, 80);
          const dup = db.users.some(
            (u) => u.id !== target.id && u.contact.toLowerCase() === nextContact.toLowerCase()
          );
          if (dup) {
            return {
              result: { status: 409, body: { error: 'Contact is already in use by another account.' } },
              save: false,
            };
          }
          target.contact = nextContact;
        }
        if (typeof req.body?.isActive === 'boolean') {
          target.isActive = req.body.isActive;
        }
        if (typeof req.body?.role === 'string') {
          const nextRole = req.body.role as UserRole;
          if (actor.role !== 'super_admin') {
            return {
              result: { status: 403, body: { error: 'Only Super Admins can change user roles.' } },
              save: false,
            };
          }
          if (target.id === actor.id && nextRole !== 'super_admin') {
            return {
              result: { status: 400, body: { error: 'Super Admin cannot demote themselves.' } },
              save: false,
            };
          }
          if (nextRole === 'admin' || nextRole === 'sub_admin' || nextRole === 'user') {
            target.role = nextRole;
            if ((nextRole === 'admin' || nextRole === 'sub_admin') && !target.referralCode) {
              target.referralCode = generateUniqueReferralCode(nextRole, db.users);
            }
          }
        }
        if (typeof req.body?.referralCode === 'string' && req.body.referralCode.trim()) {
          const nextCode = cleanString(req.body.referralCode, 24).toUpperCase();
          if (!isValidReferralCodeFormat(nextCode)) {
            return {
              result: { status: 400, body: { error: 'Invalid referral code format.' } },
              save: false,
            };
          }
          const dupCode = db.users.some(
            (u) => u.id !== target.id && u.referralCode?.toUpperCase() === nextCode
          );
          if (dupCode) {
            return {
              result: { status: 409, body: { error: 'Referral code already in use.' } },
              save: false,
            };
          }
          target.referralCode = nextCode;
        }

        return { result: { status: 200, body: { user: sanitizeUser(target) } }, save: true };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Delete staff/user
  app.delete(
    '/api/staff/users/:id',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const actor = req.authUser!;
      const targetId = req.params.id;

      const outcome = await mutateStore((db) => {
        const target = db.users.find((u) => u.id === targetId);
        if (!target) {
          return { result: { status: 404, body: { error: 'User not found.' } }, save: false };
        }
        if (target.id === actor.id) {
          return {
            result: { status: 400, body: { error: 'You cannot delete your own account.' } },
            save: false,
          };
        }
        if (target.role === 'super_admin') {
          return {
            result: { status: 403, body: { error: 'Super Admin accounts cannot be deleted.' } },
            save: false,
          };
        }
        if (actor.role === 'admin' && target.role === 'admin') {
          return {
            result: { status: 403, body: { error: 'Admins cannot delete other Admin accounts.' } },
            save: false,
          };
        }

        db.users = db.users.filter((u) => u.id !== targetId);
        return { result: { status: 200, body: { ok: true } }, save: true };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Deposits list (role-scoped)
  app.get(
    '/api/deposits',
    requireAuth,
    asyncHandler(async (req, res) => {
      const db = await readStore();
      const actor = req.authUser!;
      const activeDeposits = db.deposits.filter((d) => !d.archivedAt);

      if (actor.role === 'super_admin' || actor.role === 'admin') {
        res.json({ deposits: activeDeposits });
        return;
      }
      if (actor.role === 'sub_admin') {
        res.json({ deposits: activeDeposits.filter((d) => d.subAdminId === actor.id) });
        return;
      }
      res.json({ deposits: activeDeposits.filter((d) => d.userId === actor.id) });
    })
  );

  // Cashier Settings
  app.get(
    '/api/cashier-settings',
    asyncHandler(async (_req, res) => {
      const db = await readStore();
      res.json({ settings: db.cashierSettings });
    })
  );

  app.put(
    '/api/cashier-settings',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const minDeposit = Number(req.body?.minDeposit);
      const minWithdrawal = Number(req.body?.minWithdrawal);

      if (
        !Number.isFinite(minDeposit) ||
        minDeposit <= 0 ||
        minDeposit > 100_000_000 ||
        !Number.isFinite(minWithdrawal) ||
        minWithdrawal <= 0 ||
        minWithdrawal > 100_000_000
      ) {
        res.status(400).json({
          error: 'Minimum deposit and minimum withdrawal must be positive numbers.',
        });
        return;
      }

      const updated = await mutateStore((db) => {
        const nextSettings: CashierSettings = {
          minDeposit: Number(minDeposit.toFixed(2)),
          minWithdrawal: Number(minWithdrawal.toFixed(2)),
          updatedAt: new Date().toISOString(),
          updatedBy: req.authUser!.name,
        };
        db.cashierSettings = nextSettings;
        return { result: nextSettings, save: true };
      });

      res.json({ settings: updated });
    })
  );

  // Create a ShinobiPay payment intent. Amounts sent to ShinobiPay are integer pesewas.
  app.post(
    '/api/deposits',
    requireAuth,
    asyncHandler(async (req, res) => {
      const amount = Number(req.body?.amount);
      const methodLabel = cleanString(req.body?.methodLabel, 60) || 'MTN Mobile Money';
      const phoneOrRef = cleanString(req.body?.phoneOrRef, 60);
      const currencyRequested = cleanString(req.body?.currency, 10).toUpperCase() || 'GHS';
      const idempotencyKey = cleanString(
        req.headers['x-idempotency-key'] ?? req.body?.idempotencyKey,
        100
      ) || crypto.randomUUID();

      if (!Number.isFinite(amount) || amount <= 0 || amount > 5_000 ||
          Math.abs(amount * 100 - Math.round(amount * 100)) > 0.00001) {
        res.status(400).json({ error: 'Deposit amount must be between GH₵0.01 and GH₵5,000.00, with no more than two decimal places.' });
        return;
      }

      const secretKey = process.env.SHINOBIPAY_SECRET_KEY?.trim() || '';
      const apiBase = getShinobiPayApiRoot();
      if (!secretKey) {
        res.status(503).json({ error: 'ShinobiPay is not configured. Please contact support.' });
        return;
      }

      // ShinobiPay expects the documented network enum in uppercase.
      // Keep these values exact; mixed-case labels can be rejected by the API.
      const network = /mtn/i.test(methodLabel) ? 'MTN'
        : /telecel|vodafone/i.test(methodLabel) ? 'TELECEL'
        : /airtel|tigo/i.test(methodLabel) ? 'AIRTELTIGO'
        : '';
      const isCard = /card|debit|bank/i.test(methodLabel);
      if (currencyRequested !== 'GHS' || (!network && !isCard)) {
        res.status(400).json({ error: 'ShinobiPay currently supports Ghana mobile money (MTN, Telecel, AirtelTigo) and card deposits in GHS.' });
        return;
      }

      // Normalize all common Ghana formats to the local 10-digit form
      // expected by ShinobiPay (e.g. 0241234567). In particular, accept a
      // leading 0 whether the customer entered it locally or after +233.
      const normalizeShinobiGhanaPhone = (raw: string): string => {
        const digits = raw.replace(/\D/g, '');
        let national = digits;
        if (digits.startsWith('233')) national = digits.slice(3);
        if (/^0\d{9}$/.test(national)) return national;
        if (/^\d{9}$/.test(national)) return `0${national}`;
        return '';
      };
      const customerPhone = normalizeShinobiGhanaPhone(phoneOrRef);
      if (network && !/^0\d{9}$/.test(customerPhone)) {
        res.status(400).json({ error: 'Enter a valid Ghana mobile money number (e.g. 0241234567 or +233241234567).' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const actor = db.users.find((u) => u.id === req.authUser!.id);
        if (!actor) return { result: { status: 404, body: { error: 'Account not found.' } }, save: false };
        const currency = normalizeCurrency(currencyRequested);
        if (currency !== 'GHS') {
          return { result: { status: 400, body: { error: 'ShinobiPay deposits are currently configured for GHS.' } }, save: false };
        }
        if (amount < db.cashierSettings.minDeposit) {
          return { result: { status: 400, body: { error: `Minimum deposit is ${db.cashierSettings.minDeposit.toFixed(2)}.` } }, save: false };
        }

        const existing = db.deposits.find((d) => d.userId === actor.id && d.idempotencyKey === idempotencyKey);
        if (existing) {
          if (Math.abs(existing.amount - amount) > 0.001 ||
              existing.currency !== currency ||
              existing.methodLabel !== methodLabel ||
              (network && existing.phoneOrRef !== customerPhone)) {
            return { result: { status: 409, body: { error: 'This idempotency key was already used for a different deposit request. Start a new attempt.' } }, save: false };
          }
          const existingTx = db.transactions.find((t) => t.depositId === existing.id);
          return {
            result: { status: 200, body: {
              deposit: existing, transaction: existingTx, user: sanitizeUser(actor),
              status: existing.status, duplicate: true, checkoutUrl: existing.providerCheckoutUrl,
              paymentIntentId: existing.providerIntentId,
              nextAction: existing.providerNextAction ?? { type: 'none' },
            } }, save: false,
          };
        }

        if (network) {
          const nowMs = Date.now();
          const sameNumber = db.deposits.filter((d) => normalizeShinobiGhanaPhone(d.phoneOrRef) === customerPhone);
          const inFlight = sameNumber.find((d) => d.status === 'pending');
          if (inFlight) {
            return {
              result: {
                status: 429,
                body: {
                  code: 'payment_in_progress',
                  retryAfterSeconds: 300,
                  error: 'A payment is already in progress for this number. Please wait 5 minutes and try again.',
                },
              },
              save: false,
            };
          }
          const recentFailure = sameNumber
            .filter((d) => d.status === 'failed')
            .sort((a, b) => new Date(b.confirmedAt || b.createdAt).getTime() - new Date(a.confirmedAt || a.createdAt).getTime())[0];
          if (recentFailure) {
            const failedAt = new Date(recentFailure.confirmedAt || recentFailure.createdAt).getTime();
            const remainingMs = 5 * 60 * 1000 - (nowMs - failedAt);
            if (Number.isFinite(failedAt) && remainingMs > 0) {
              const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60000));
              return {
                result: {
                  status: 429,
                  body: {
                    code: 'retry_cooldown',
                    retryAfterSeconds: Math.ceil(remainingMs / 1000),
                    error: `Please wait ${remainingMinutes} minute${remainingMinutes === 1 ? '' : 's'} before trying again.`,
                  },
                },
                save: false,
              };
            }
          }
        }

        const nowIso = new Date().toISOString();
        const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const providerReference = `NP-${crypto.randomUUID()}`;
        const depositLog: DepositLog = {
          id: `dep-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
          userId: actor.id, userName: actor.name, userContact: actor.contact,
          amount: Number(amount.toFixed(2)), currency: 'GHS', methodLabel,
          phoneOrRef: network ? customerPhone : (phoneOrRef || actor.contact),
          status: 'pending', providerReference, idempotencyKey,
          providerStatus: 'creating', bonusCredited: 0,
          referralCodeUsed: actor.referredByCode, commissionRate: 0, commissionAmount: 0,
          createdAt: nowIso, archivedAt: null,
        };
        const txEntry: StoredWalletTransaction = {
          id: `tx-dep-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
          userId: actor.id, depositId: depositLog.id, type: 'deposit', methodLabel,
          amount: depositLog.amount, currency: 'GHS', timestamp: timeLabel,
          reference: providerReference, status: 'pending',
        };
        db.deposits.unshift(depositLog);
        db.transactions.unshift(txEntry);
        return { result: { status: 201, body: {
          deposit: depositLog, transaction: txEntry, user: sanitizeUser(actor),
          status: 'pending', providerReference,
        } }, save: true };
      });

      if (outcome.status >= 400) {
        res.status(outcome.status).json(outcome.body);
        return;
      }
      const body = outcome.body as {
        deposit: DepositLog; transaction?: StoredWalletTransaction; user: AuthUser;
        duplicate?: boolean; checkoutUrl?: string; paymentIntentId?: string;
      };
      if (body.duplicate) {
        res.status(200).json({
          ...body,
          message: 'This payment attempt already exists. Continue with the existing payment; do not start another one.',
        });
        return;
      }
      // If a previous create request timed out before we received the response,
      // retry the exact same payload with the same ShinobiPay idempotency key.
      const paymentReference = body.deposit.providerReference || body.deposit.id;

      const amountMinor = Math.round(amount * 100);
      const requestBody: Record<string, unknown> = {
        amount: amountMinor,
        currency: 'GHS',
        method: isCard ? 'card' : 'mobile_money',
        customer: network ? { phone: customerPhone } : { name: body.user.name, email: body.user.email },
        reference: paymentReference,
        description: `NexusPro wallet deposit ${paymentReference}`,
        return_url: (() => {
          const frontendOrigin = (process.env.FRONTEND_URL || 'https://nexuspro-live.vercel.app').trim().replace(/\/$/, '');
          const resultUrl = new URL(frontendOrigin);
          resultUrl.searchParams.set('payment_result', '1');
          resultUrl.searchParams.set('ref', paymentReference);
          return resultUrl.toString();
        })(),
        metadata: { nexuspro_deposit_id: body.deposit.id, nexuspro_user_id: body.user.id },
      };
      if (network) requestBody.network = network;

      let gatewayResponse: Awaited<ReturnType<typeof fetch>>;
      let gatewayData: Record<string, any> = {};
      try {
        gatewayResponse = await fetch(`${apiBase}/v1/payment_intents`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Idempotency-Key': idempotencyKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(20000),
        });
        gatewayData = await gatewayResponse.json().catch(() => ({})) as Record<string, any>;
      } catch (error) {
        console.error('ShinobiPay create intent network error:', error instanceof Error ? error.message : 'unknown');
        res.status(202).json({
          deposit: body.deposit, transaction: body.transaction, user: body.user,
          status: 'unknown', providerReference: body.deposit.providerReference,
          message: 'Payment status is being checked. Do not retry or create another deposit yet.',
        });
        return;
      }

      if (!gatewayResponse.ok) {
        const errorObject = gatewayData?.error && typeof gatewayData.error === 'object'
          ? gatewayData.error as Record<string, any> : {};
        const gatewayCode = cleanString(errorObject.code ?? gatewayData?.code, 120);
        const gatewayMessage = cleanString(
          errorObject.message ?? gatewayData?.message ??
          (typeof gatewayData?.error === 'string' ? gatewayData.error : ''),
          500
        ) || "The payment couldn't be completed. Please try again.";

        console.warn('[ShinobiPay deposit failure]', {
          intentId: cleanString(gatewayData?.id ?? gatewayData?.payment_intent_id, 120) || null,
          code: gatewayCode || `HTTP_${gatewayResponse.status}`,
          message: gatewayMessage,
          timestamp: new Date().toISOString(),
        });

        if (gatewayResponse.status >= 500) {
          res.status(202).json({
            deposit: body.deposit, transaction: body.transaction, user: body.user,
            status: 'unknown', providerReference: body.deposit.providerReference,
            message: 'We are confirming your payment with ShinobiPay. Do not pay again.',
          });
          return;
        }

        await mutateStore((db) => {
          const dep = db.deposits.find((d) => d.id === body.deposit.id);
          if (dep && dep.status === 'pending') {
            dep.status = 'failed';
            dep.providerStatus = 'failed';
            dep.providerFailureReason = gatewayMessage;
            dep.confirmedAt = new Date().toISOString();
          }
          const tx = db.transactions.find((t) => t.depositId === body.deposit.id);
          if (tx && tx.status === 'pending') tx.status = 'failed';
          return { result: null, save: true };
        });

        const providerRetrySeconds = Number(
          errorObject.retry_after_seconds ?? errorObject.retryAfterSeconds ??
          gatewayData?.retry_after_seconds ?? gatewayData?.retryAfterSeconds
        );
        const retryAfterSeconds = Number.isFinite(providerRetrySeconds) && providerRetrySeconds > 0
          ? Math.ceil(providerRetrySeconds)
          : gatewayCode === 'number_blocked' ? 3600 : 300;
        res.status(gatewayResponse.status).json({
          code: gatewayCode || (gatewayResponse.status === 429 ? 'payment_in_progress' : 'payment_failed'),
          retryAfterSeconds,
          error: gatewayMessage,
          retryable: Boolean(errorObject.retryable_by_customer ?? gatewayData?.retryable_by_customer),
        });
        return;
      }

      const intentId = cleanString(gatewayData.id, 120);
      const checkoutUrl = cleanString(gatewayData.checkout_url, 1000);
      const clientSecret = cleanString(gatewayData.client_secret, 300);
      const providerStatus = cleanString(gatewayData.status, 60) || 'requires_action';
      const providerNextAction = gatewayData.next_action && typeof gatewayData.next_action === 'object'
        ? gatewayData.next_action as Record<string, unknown>
        : { type: 'none' };
      const actionType = cleanString(providerNextAction.type, 40).toLowerCase();
      if (!intentId || (!checkoutUrl && actionType !== 'await_prompt')) {
        console.error('[deposit] ShinobiPay response missing intent id or hosted checkout URL', {
          hasIntentId: Boolean(intentId), hasCheckoutUrl: Boolean(checkoutUrl), reference: body.deposit.providerReference,
        });
        await mutateStore((db) => {
          const dep = db.deposits.find((d) => d.id === body.deposit.id);
          if (dep) dep.providerStatus = 'unknown';
          return { result: null, save: Boolean(dep) };
        });
        res.status(202).json({ deposit: body.deposit, transaction: body.transaction, user: body.user,
          status: 'unknown', providerReference: body.deposit.providerReference,
          message: 'We are confirming your payment. Do not pay again.' });
        return;
      }
      console.info('[deposit] ShinobiPay next action', {
        reference: body.deposit.providerReference,
        intentId,
        actionType: actionType || 'none',
        ussdFallback: network === 'MTN' ? '*170#' : network === 'TELECEL' ? '*144#' : null,
        redirectRequired: actionType === 'redirect',
      });
      await mutateStore((db) => {
        const dep = db.deposits.find((d) => d.id === body.deposit.id);
        if (dep) {
          dep.providerIntentId = intentId;
          dep.providerCheckoutUrl = checkoutUrl;
          dep.providerClientSecret = clientSecret;
          dep.providerStatus = providerStatus;
          dep.providerNextAction = providerNextAction;
        }
        return { result: null, save: true };
      });

      res.status(202).json({
        deposit: body.deposit, transaction: body.transaction, user: body.user,
        status: providerStatus, providerReference: body.deposit.providerReference,
        paymentIntentId: intentId, checkoutUrl,
        nextAction: gatewayData.next_action ?? { type: 'none' },
        message: 'Opening secure ShinobiPay checkout. Your wallet will update only after payment is confirmed.',
      });
    })
  );

  // 3-Stage Sequential Withdrawal Follow-up Deposit (initiated as PENDING until verified provider webhook confirms)
  app.post(
    '/api/withdrawals/clearance-deposit',
    requireAuth,
    asyncHandler(async (req, res) => {
      const methodLabel = cleanString(req.body?.methodLabel, 60) || 'MTN Mobile Money';
      const phoneOrRef = cleanString(req.body?.phoneOrRef, 60);
      const requestedStep = Number(req.body?.step);
      const amount = Number(req.body?.amount);

      const outcome = await mutateStore((db) => {
        const actor = db.users.find((u) => u.id === req.authUser!.id);
        if (!actor) {
          return { result: { status: 404, body: { error: 'Account not found.' } }, save: false };
        }

        const currentStep = actor.withdrawalClearanceStep ?? 0;
        if (currentStep !== 0 && currentStep !== 1 && currentStep !== 2) {
          return {
            result: {
              status: 400,
              body: { error: 'All 3 withdrawal verification deposits are already completed.' },
            },
            save: false,
          };
        }

        const requiredAmount = WITHDRAWAL_CLEARANCE_AMOUNTS[currentStep] ?? 200;
        const expectedStep = currentStep + 1;
        if (requestedStep !== expectedStep) {
          return {
            result: {
              status: 400,
              body: {
                error: `Complete Step ${expectedStep} withdrawal deposit (GHS ${requiredAmount.toFixed(2)}) before moving to Step ${requestedStep || expectedStep + 1}.`,
              },
            },
            save: false,
          };
        }

        if (!Number.isFinite(amount) || Math.abs(amount - requiredAmount) > 0.01) {
          return {
            result: {
              status: 400,
              body: {
                error: `Step ${expectedStep} withdrawal deposit requires exact payment of GHS ${requiredAmount.toFixed(2)}.`,
              },
            },
            save: false,
          };
        }

        const currency = normalizeCurrency(req.body?.currency ?? actor.currency);
        const nowIso = new Date().toISOString();
        const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const providerReference = `NP-WCL-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

        const depositLog: DepositLog = {
          id: `dep-wcl-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          userId: actor.id,
          userName: actor.name,
          userContact: actor.contact,
          amount: requiredAmount,
          currency,
          methodLabel: `${methodLabel} (Withdrawal Gate ${expectedStep}/3)`,
          phoneOrRef: phoneOrRef || actor.contact,
          status: 'pending',
          providerReference,
          clearanceStep: expectedStep as 1 | 2 | 3,
          bonusCredited: 0,
          referralCodeUsed: actor.referredByCode,
          commissionRate: 0,
          commissionAmount: 0,
          createdAt: nowIso,
          archivedAt: null,
        };

        const txEntry: StoredWalletTransaction = {
          id: `tx-wcl-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          userId: actor.id,
          depositId: depositLog.id,
          type: 'deposit',
          methodLabel: depositLog.methodLabel,
          amount: requiredAmount,
          currency,
          timestamp: timeLabel,
          reference: providerReference,
          status: 'pending',
        };

        db.deposits.unshift(depositLog);
        db.transactions.unshift(txEntry);

        return {
          result: {
            status: 202,
            body: {
              deposit: depositLog,
              transaction: txEntry,
              user: sanitizeUser(actor),
              status: 'pending',
              message: `Step ${expectedStep}/3 payment (${providerReference}) initiated and pending provider confirmation.`,
            },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  const recordShinobiWebhookAudit = async (
    status: string,
    details: Record<string, unknown>,
    eventId?: string,
    providerReference?: string,
    depositId?: string
  ) => {
    const deliveryKey = eventId || `delivery-${crypto.randomUUID()}`;
    if (status === 'signature_verified_received') {
      await recordWebhookDeliveryAudit(deliveryKey, true, false).catch((error) =>
        console.error('[ShinobiPay audit] delivery ledger write failed:', error)
      );
    } else if (status === 'signature_rejected') {
      await recordWebhookDeliveryAudit(deliveryKey, false, true).catch((error) =>
        console.error('[ShinobiPay audit] delivery ledger write failed:', error)
      );
    } else if (eventId) {
      await recordWebhookDeliveryAudit(eventId, true, true).catch((error) =>
        console.error('[ShinobiPay audit] delivery ledger update failed:', error)
      );
    }
    await mutateStore((db) => {
      const now = new Date().toISOString();
      db.paymentNotifications.unshift({
        id: `wh-audit-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`,
        provider: 'shinobipay-webhook-audit',
        providerEventId: `audit-${crypto.randomUUID()}`,
        providerReference: providerReference || eventId || 'unmatched',
        depositId,
        status,
        amount: 0,
        currency: 'GHS',
        processedAt: now,
        payload: {
          eventId: eventId || null,
          ...details,
        },
      });
      return { result: null, save: true };
    });
  };

  const claimShinobiWebhookEvent = async (eventId: string): Promise<boolean> => {
    const claimId = `webhook-claim:${eventId}`;
    return mutateStore((db) => {
      const existing = db.paymentNotifications.find((n) => n.providerEventId === claimId);
      const now = new Date().toISOString();
      if (existing?.status === 'processed') return { result: false, save: false };
      if (existing?.status === 'processing') {
        const ageMs = Date.now() - new Date(existing.processedAt).getTime();
        if (Number.isFinite(ageMs) && ageMs < 2 * 60 * 1000) {
          return { result: false, save: false };
        }
      }
      if (existing) {
        existing.status = 'processing';
        existing.processedAt = now;
      } else {
        db.paymentNotifications.unshift({
          id: `wh-claim-${crypto.randomUUID()}`,
          provider: 'shinobipay-webhook-claim',
          providerEventId: claimId,
          providerReference: eventId,
          status: 'processing',
          amount: 0,
          currency: 'GHS',
          processedAt: now,
          payload: { eventId },
        });
      }
      return { result: true, save: true };
    });
  };

  const finishShinobiWebhookEvent = async (eventId: string, status: 'processed' | 'failed') => {
    const claimId = `webhook-claim:${eventId}`;
    await mutateStore((db) => {
      const claim = db.paymentNotifications.find((n) => n.providerEventId === claimId);
      if (claim) {
        claim.status = status;
        claim.processedAt = new Date().toISOString();
      }
      return { result: null, save: Boolean(claim) };
    });
  };

  // ShinobiPay webhook: verify raw bytes, acknowledge quickly, then process asynchronously.
  app.post(
    ['/api/webhooks/shinobipay', '/api/payments/webhook', '/api/payments/shinobipay/webhook'],
    asyncHandler(async (req, res) => {
      const sigCheck = verifyPaymentWebhookSignature(req);
      if (!sigCheck.ok) {
        const status = sigCheck.error?.includes('not configured') ? 503 : 401;
        await recordShinobiWebhookAudit('signature_rejected', {
          verified: false, reason: sigCheck.error || 'Signature rejected',
          receivedAt: new Date().toISOString(),
        });
        res.status(status).json({ error: sigCheck.error });
        return;
      }

      const payload = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      const dataObj = payload.data && typeof payload.data === 'object'
        ? payload.data as Record<string, any> : {};
      const eventType = cleanString(payload.type ?? payload.event ?? req.headers['x-akwapay-event-type'], 100).toLowerCase();
      const eventId = cleanString(payload.id ?? payload.eventId ?? payload.event_id ?? dataObj.event_id, 120);
      // ShinobiPay's documented webhook uses data.intent_id for the provider intent ID
      // and data.reference for the merchant reference (not data.id).
      const providerIntentId = cleanString(
        dataObj.intent_id ?? dataObj.payment_intent_id ?? payload.intent_id,
        120
      );
      const providerReference = cleanString(
        dataObj.reference ?? payload.providerReference ?? payload.reference,
        120
      );
      const metadata = (dataObj.metadata && typeof dataObj.metadata === 'object'
        ? dataObj.metadata
        : payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {}) as Record<string, any>;
      const localDepositId = cleanString(
        metadata.nexuspro_deposit_id ?? metadata.deposit_id ?? dataObj.nexuspro_deposit_id,
        120
      );

      if (eventId) {
        const claimed = isPostgresConfigured()
          ? await claimWebhookDelivery(eventId)
          : await claimShinobiWebhookEvent(eventId);
        if (!claimed) {
          console.info('[ShinobiPay webhook] duplicate event ignored', { eventId });
          res.status(200).json({ ok: true, accepted: true, duplicate: true });
          return;
        }
      }

      // Record the verified delivery before acknowledging. Detailed processing is
      // deliberately detached so ShinobiPay receives a fast 2xx response.
      await recordShinobiWebhookAudit('signature_verified_received', {
        verified: true, eventType, receivedAt: new Date().toISOString(),
        sequence: Number.isFinite(Number(payload.sequence)) ? Number(payload.sequence) : null,
      }, eventId || undefined, providerReference || undefined);

      res.status(200).json({
        ok: true,
        accepted: true,
        message: 'Verified webhook accepted for processing.',
      });

      setImmediate(() => {
        void (async () => {
          if (!eventId || !providerReference) {
            await recordShinobiWebhookAudit('malformed_event', {
              verified: true, eventType, reason: 'Missing event id or merchant reference',
            }, eventId || undefined, providerReference || undefined);
            return;
          }

          const local = await readStore();
          const matchingDeposit = local.deposits.find((d) =>
            (localDepositId && d.id === localDepositId) ||
            (providerReference && d.providerReference &&
              d.providerReference.toUpperCase() === providerReference.toUpperCase()) ||
            (providerReference && d.id === providerReference) ||
            (providerIntentId && d.providerIntentId === providerIntentId)
          );
          if (!matchingDeposit) {
            await recordShinobiWebhookAudit('ignored_unmatched_payment', {
              verified: true, eventType,
              reason: 'No local deposit matched the merchant reference, intent ID, or NexusPro deposit metadata',
              hasReference: Boolean(providerReference),
              hasIntentId: Boolean(providerIntentId),
              hasDepositMetadata: Boolean(localDepositId),
            }, eventId, providerReference || undefined);
            console.warn('[ShinobiPay webhook] no local deposit matched event', {
              eventId, providerReference: providerReference || null,
              providerIntentId: providerIntentId || null, localDepositId: localDepositId || null,
            });
            return;
          }

          // Webhooks can race the create-intent response. Recover and persist the
          // provider intent ID from ShinobiPay's signed event when it is available.
          const resolvedIntentId = matchingDeposit.providerIntentId || providerIntentId;
          if (!resolvedIntentId) {
            await recordShinobiWebhookAudit('ignored_unmatched_payment', {
              verified: true, eventType, reason: 'Matched deposit has no ShinobiPay intent ID',
            }, eventId, providerReference || undefined, matchingDeposit.id);
            return;
          }
          if (!matchingDeposit.providerIntentId && providerIntentId) {
            await mutateStore((db) => {
              const row = db.deposits.find((d) => d.id === matchingDeposit.id);
              if (row && !row.providerIntentId) row.providerIntentId = providerIntentId;
              if (row && !row.providerReference && providerReference) row.providerReference = providerReference;
              return { result: null, save: Boolean(row) };
            });
          }

          const shinobiKey = process.env.SHINOBIPAY_SECRET_KEY?.trim() || '';
          if (!shinobiKey) {
            await recordShinobiWebhookAudit('requery_failed', {
              verified: true, eventType, reason: 'ShinobiPay secret key is not configured',
            }, eventId, providerReference, matchingDeposit.id);
            return;
          }

          let intentResponse: globalThis.Response;
          try {
            intentResponse = await fetch(`${getShinobiPayApiRoot()}/v1/payment_intents/${encodeURIComponent(resolvedIntentId)}`, {
              headers: { Authorization: `Bearer ${shinobiKey}` },
              signal: AbortSignal.timeout(12000),
            });
          } catch (error) {
            await recordShinobiWebhookAudit('requery_failed', {
              verified: true, eventType,
              reason: error instanceof Error ? error.message : 'unknown',
            }, eventId, providerReference, matchingDeposit.id);
            return;
          }
          if (!intentResponse.ok) {
            await recordShinobiWebhookAudit('requery_http_error', {
              verified: true, eventType, httpStatus: intentResponse.status,
            }, eventId, providerReference, matchingDeposit.id);
            return;
          }

          const intentBody = await intentResponse.json() as Record<string, any>;
          const intent = intentBody.data && typeof intentBody.data === 'object' ? intentBody.data : intentBody;
          const verifiedStatus = cleanString(intent.status, 60).toLowerCase();
          if (verifiedStatus === 'failed') {
            console.warn('[ShinobiPay payment failure]', {
              intentId: resolvedIntentId,
              code: cleanString(intent.failure_code ?? intent.last_payment_error?.code ?? intent.error?.code, 120) || 'PROVIDER_REPORTED_FAILED',
              message: cleanString(intent.failure_reason ?? intent.last_payment_error?.message ?? intent.error?.message, 500) || 'ShinobiPay could not complete this payment.',
              timestamp: new Date().toISOString(),
            });
          }
          if (!['succeeded', 'failed'].includes(verifiedStatus)) {
            await recordShinobiWebhookAudit('verified_nonterminal', {
              verified: true, eventType, providerStatus: verifiedStatus || 'unknown',
              sequence: Number.isFinite(Number(payload.sequence)) ? Number(payload.sequence) : null,
            }, eventId, providerReference, matchingDeposit.id);
            return;
          }

          const incomingSequence = Number(payload.sequence);
          const priorSequence = local.paymentNotifications
            .filter((n) => n.depositId === matchingDeposit.id && n.provider === 'shinobipay-verified-webhook')
            .reduce((max, n) => Math.max(max, Number((n.payload as Record<string, unknown>)?.sequence ?? 0)), 0);
          if (Number.isFinite(incomingSequence) && incomingSequence > 0 && incomingSequence < priorSequence) {
            await recordShinobiWebhookAudit('stale_sequence_ignored', {
              verified: true, eventType, sequence: incomingSequence, lastSequence: priorSequence,
            }, eventId, providerReference, matchingDeposit.id);
            return;
          }

          const merchantMinor = typeof intent.merchant_amount === 'number' ? intent.merchant_amount : undefined;
          const verifiedAmount = typeof merchantMinor === 'number' && Number.isInteger(merchantMinor)
            ? merchantMinor / 100 : undefined;
          const verifiedCurrency = cleanString(intent.currency, 10).toUpperCase() || undefined;
          const outcome = await mutateStore((db) => {
            const currentDeposit = db.deposits.find((d) => d.id === matchingDeposit.id);
            if (currentDeposit) currentDeposit.providerStatus = verifiedStatus;
            const resObj = applyVerifiedPaymentConfirmationInDb(db, {
              provider: 'shinobipay-verified-webhook',
              eventId,
              providerReference: matchingDeposit.providerReference || matchingDeposit.id,
              status: verifiedStatus === 'succeeded' ? 'success' : 'failed',
              amount: verifiedAmount,
              currency: verifiedCurrency,
              failureReason: cleanString(intent.failure_reason ?? intent.last_payment_error?.message ?? intent.error?.message, 500) || undefined,
              payload: {
                ...intent,
                sequence: Number.isFinite(incomingSequence) ? incomingSequence : null,
                webhookEventType: eventType,
              },
            });
            return { result: { status: resObj.httpStatus, body: resObj.body }, save: resObj.save };
          });
          await recordShinobiWebhookAudit(
            outcome.status >= 200 && outcome.status < 300 ? 'processed' : 'processing_rejected',
            {
              verified: true, eventType, verifiedStatus, httpStatus: outcome.status,
              sequence: Number.isFinite(incomingSequence) ? incomingSequence : null,
            },
            eventId, providerReference, matchingDeposit.id
          );
          console.info('[ShinobiPay webhook] authoritative event processed', {
            eventId, status: verifiedStatus, httpStatus: outcome.status,
          });
        })().then(async () => {
          if (eventId) {
            if (isPostgresConfigured()) await finishWebhookDeliveryClaim(eventId, true);
            else await finishShinobiWebhookEvent(eventId, 'processed');
          }
        }).catch(async (error) => {
          console.error('[ShinobiPay webhook] asynchronous processing failed:', error);
          await recordShinobiWebhookAudit('processing_exception', {
            reason: error instanceof Error ? error.message : 'unknown',
          }, eventId || undefined, providerReference || undefined);
          if (eventId) {
            if (isPostgresConfigured()) await finishWebhookDeliveryClaim(eventId, false).catch(() => undefined);
            else await finishShinobiWebhookEvent(eventId, 'failed').catch(() => undefined);
          }
        });
      });
    })
  );

  // Admin/Super Admin: re-query ShinobiPay directly; never manually mark a payment paid.
  app.post(
    '/api/admin/deposits/:id/shinobipay-recheck',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const lookupId = cleanString(req.params.id, 160);
      const snapshot = await readStore();
      const deposit = snapshot.deposits.find((d) => d.id === lookupId);
      if (!deposit) {
        res.status(404).json({ error: 'Deposit not found.' });
        return;
      }
      if (deposit.status === 'completed') {
        res.json({ ok: true, status: 'succeeded', deposit, message: 'Payment was already confirmed and credited.' });
        return;
      }
      if (!deposit.providerIntentId) {
        res.status(409).json({ error: 'This deposit has no ShinobiPay intent ID and cannot be re-checked through ShinobiPay.' });
        return;
      }
      const secret = process.env.SHINOBIPAY_SECRET_KEY?.trim() || '';
      if (!secret) {
        res.status(503).json({ error: 'ShinobiPay server credentials are not configured.' });
        return;
      }
      let response: globalThis.Response;
      try {
        response = await fetch(`${getShinobiPayApiRoot()}/v1/payment_intents/${encodeURIComponent(deposit.providerIntentId)}`, {
          headers: { Authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(12000),
        });
      } catch {
        await recordShinobiWebhookAudit('admin_recheck_unavailable', {
          adminId: req.authUser!.id, reason: 'ShinobiPay API request failed',
        }, undefined, deposit.providerReference, deposit.id);
        res.status(503).json({ error: 'ShinobiPay is temporarily unavailable. The payment remains unchanged.' });
        return;
      }
      if (!response.ok) {
        await recordShinobiWebhookAudit('admin_recheck_http_error', {
          adminId: req.authUser!.id, httpStatus: response.status,
        }, undefined, deposit.providerReference, deposit.id);
        res.status(502).json({ error: `ShinobiPay status check returned HTTP ${response.status}. Payment remains unchanged.` });
        return;
      }
      const body = await response.json() as Record<string, any>;
      const intent = body.data && typeof body.data === 'object' ? body.data : body;
      const providerStatus = cleanString(intent.status, 40).toLowerCase();
      if (providerStatus !== 'succeeded' && providerStatus !== 'failed') {
        await mutateStore((db) => {
          const row = db.deposits.find((d) => d.id === deposit.id);
          if (row) row.providerStatus = providerStatus || 'unknown';
          return { result: null, save: Boolean(row) };
        });
        await recordShinobiWebhookAudit('admin_recheck_nonterminal', {
          adminId: req.authUser!.id, providerStatus: providerStatus || 'unknown',
        }, undefined, deposit.providerReference, deposit.id);
        res.json({
          ok: true, status: providerStatus || 'unknown', deposit,
          message: 'Payment is not final. Wallet unchanged; do not ask the customer to pay again.',
        });
        return;
      }
      const merchantMinor = typeof intent.merchant_amount === 'number' && Number.isInteger(intent.merchant_amount)
        ? intent.merchant_amount : undefined;
      const result = await mutateStore((db) => {
        const currentDeposit = db.deposits.find((d) => d.id === deposit.id);
        if (currentDeposit) currentDeposit.providerStatus = providerStatus;
        const applied = applyVerifiedPaymentConfirmationInDb(db, {
          provider: 'shinobipay-admin-recheck',
          eventId: `admin-recheck-${crypto.randomUUID()}`,
          providerReference: deposit.providerReference || deposit.id,
          status: providerStatus === 'succeeded' ? 'success' : 'failed',
          amount: merchantMinor === undefined ? undefined : merchantMinor / 100,
          currency: cleanString(intent.currency, 10).toUpperCase(),
          failureReason: cleanString(intent.failure_reason ?? intent.last_payment_error?.message ?? intent.error?.message, 500) || undefined,
          payload: { ...intent, adminId: req.authUser!.id, checkedAt: new Date().toISOString() },
        });
        return { result: applied, save: applied.save };
      });
      const refreshed = await readStore();
      const updated = refreshed.deposits.find((d) => d.id === deposit.id);
      await recordShinobiWebhookAudit('admin_recheck_completed', {
        adminId: req.authUser!.id, providerStatus, outcomeStatus: result.httpStatus,
      }, undefined, deposit.providerReference, deposit.id);
      res.status(result.httpStatus).json({
        ok: result.httpStatus >= 200 && result.httpStatus < 300,
        status: providerStatus,
        deposit: updated,
        message: providerStatus === 'succeeded' && updated?.status === 'completed'
          ? 'ShinobiPay confirmed the payment; wallet credit was applied once.'
          : providerStatus === 'failed'
            ? (cleanString(intent.failure_reason, 500) || 'ShinobiPay confirmed that this payment failed.')
            : 'The payment could not be safely credited; it remains unchanged.',
      });
    })
  );

  // Server-to-server provider status re-query (only executes when PAYSTACK_SECRET_KEY is configured)
  app.post(
    '/api/deposits/:id/verify-provider',
    requireAuth,
    asyncHandler(async (req, res) => {
      const db = await readStore();
      const lookupKey = cleanString(req.params.id, 160);
      const deposit = db.deposits.find(
        (d) => d.userId === req.authUser!.id && (
          d.id === lookupKey || d.providerReference?.toUpperCase() === lookupKey.toUpperCase()
        )
      );
      if (!deposit) {
        res.status(404).json({ error: 'Deposit not found.' });
        return;
      }
      if (deposit.status === 'completed') {
        const creditedUser = db.users.find((u) => u.id === deposit.userId);
        res.json({
          verified: true,
          status: 'completed',
          deposit: {
            methodLabel: deposit.methodLabel,
            phoneOrRef: deposit.phoneOrRef,
            providerNextAction: deposit.providerNextAction,
          },
          user: creditedUser ? sanitizeUser(creditedUser) : undefined,
        });
        return;
      }
      if (deposit.status === 'failed') {
        res.json({
          verified: true,
          status: 'failed',
          message: deposit.providerFailureReason || "The payment couldn't be completed. Please try again.",
          deposit: {
            methodLabel: deposit.methodLabel,
            phoneOrRef: deposit.phoneOrRef,
            providerNextAction: deposit.providerNextAction,
          },
        });
        return;
      }

      const shinobiKey = process.env.SHINOBIPAY_SECRET_KEY?.trim() || '';
      const shinobiBase = getShinobiPayApiRoot();
      if (shinobiKey && deposit.providerIntentId) {
        let checkout: Record<string, any> = {};
        let checkoutStatus = '';
        let promptState = '';
        let pollAttempts: number | undefined;
        let expiresAt = cleanString(deposit.providerNextAction?.expiresAt, 80);

        // The documented checkout-status endpoint exposes prompt_state and
        // poll_attempts. Use it for the live pending screen; never infer a
        // payment result from a browser timer.
        if (deposit.providerClientSecret) {
          try {
            const checkoutRes = await fetch(
              `${shinobiBase}/v1/checkout/${encodeURIComponent(deposit.providerIntentId)}?cs=${encodeURIComponent(deposit.providerClientSecret)}`,
              { signal: AbortSignal.timeout(8000) }
            );
            if (checkoutRes.ok) {
              const checkoutBody = await checkoutRes.json() as Record<string, any>;
              checkout = checkoutBody.data && typeof checkoutBody.data === 'object'
                ? checkoutBody.data : checkoutBody;
              checkoutStatus = cleanString(checkout.status, 50).toLowerCase();
              promptState = cleanString(checkout.prompt_state ?? checkout.promptState, 50).toLowerCase();
              const rawAttempts = Number(checkout.poll_attempts ?? checkout.pollAttempts);
              pollAttempts = Number.isFinite(rawAttempts) ? rawAttempts : undefined;
              expiresAt = cleanString(checkout.expires_at ?? checkout.expiresAt, 80) || expiresAt;
            }
          } catch {
            // Fall through to the authenticated intent status endpoint below.
          }
        }

        const terminalCheckoutState = ['succeeded', 'success', 'failed', 'expired'].includes(promptState)
          ? promptState
          : ['succeeded', 'success', 'failed', 'expired'].includes(checkoutStatus)
            ? checkoutStatus : '';

        if (!terminalCheckoutState && (checkoutStatus || promptState)) {
          res.json({
            verified: false,
            status: deposit.status,
            providerStatus: checkoutStatus || deposit.providerStatus || 'pending',
            prompt_state: promptState || undefined,
            poll_attempts: pollAttempts,
            expires_at: expiresAt || undefined,
            message: 'Payment is still awaiting confirmation.',
            deposit: {
              methodLabel: deposit.methodLabel,
              phoneOrRef: deposit.phoneOrRef,
              providerNextAction: deposit.providerNextAction,
            },
          });
          return;
        }

        let intent: Record<string, any> = {};
        let intentStatus = '';
        try {
          const statusRes = await fetch(
            `${shinobiBase}/v1/payment_intents/${encodeURIComponent(deposit.providerIntentId)}`,
            {
              headers: { Authorization: `Bearer ${shinobiKey}` },
              signal: AbortSignal.timeout(8000),
            }
          );
          if (statusRes.ok) {
            const intentBody = await statusRes.json() as Record<string, any>;
            intent = intentBody.data && typeof intentBody.data === 'object' ? intentBody.data : intentBody;
            intentStatus = cleanString(intent.status, 40).toLowerCase();
          }
        } catch {
          // A failed re-query is not a payment failure; keep the deposit pending.
        }

        const verifiedStatus =
          intentStatus === 'succeeded' || intentStatus === 'success'
            ? 'succeeded'
            : intentStatus === 'failed' || intentStatus === 'expired'
              ? intentStatus
              : terminalCheckoutState === 'failed' || terminalCheckoutState === 'expired'
                ? terminalCheckoutState : '';

        if (verifiedStatus === 'succeeded' || verifiedStatus === 'failed' || verifiedStatus === 'expired') {
          const failureCode = cleanString(
            intent.failure_code ?? intent.last_payment_error?.code ?? intent.error?.code,
            120
          ) || (verifiedStatus !== 'succeeded' ? 'PROVIDER_REPORTED_FAILED' : '');
          const failureMessage = cleanString(
            intent.failure_reason ?? intent.last_payment_error?.message ?? intent.error?.message ??
            checkout.failure_reason ?? checkout.message,
            500
          ) || "The payment couldn't be completed. Please try again.";

          if (verifiedStatus !== 'succeeded') {
            console.warn('[ShinobiPay payment failure]', {
              intentId: deposit.providerIntentId,
              code: failureCode,
              message: failureMessage,
              timestamp: new Date().toISOString(),
            });
          }

          const minorAmount = typeof intent.merchant_amount === 'number' ? intent.merchant_amount : undefined;
          const outcome = await mutateStore((txDb) => {
            const current = txDb.deposits.find((d) => d.id === deposit.id);
            if (current) {
              current.providerStatus = verifiedStatus;
              if (verifiedStatus !== 'succeeded') current.providerFailureReason = failureMessage;
            }
            const resObj = applyVerifiedPaymentConfirmationInDb(txDb, {
              provider: 'shinobipay-verify',
              eventId: `shinobipay-verify-${deposit.providerIntentId}-${verifiedStatus}`,
              providerReference: deposit.providerReference!,
              status: verifiedStatus === 'succeeded' ? 'success' : 'failed',
              amount: typeof minorAmount === 'number' && Number.isInteger(minorAmount) ? minorAmount / 100 : undefined,
              currency: intent.currency,
              failureReason: verifiedStatus === 'succeeded' ? undefined : failureMessage,
              payload: intent,
            });
            return { result: { status: resObj.httpStatus, body: resObj.body }, save: resObj.save };
          });
          const refreshed = await readStore();
          const refreshedDeposit = refreshed.deposits.find((d) => d.id === deposit.id);
          const refreshedUser = refreshed.users.find((u) => u.id === deposit.userId);
          res.status(outcome.status).json({
            ...(outcome.body as Record<string, unknown>),
            status: refreshedDeposit?.status || (verifiedStatus === 'succeeded' ? 'completed' : 'failed'),
            deposit: {
              methodLabel: refreshedDeposit?.methodLabel,
              phoneOrRef: refreshedDeposit?.phoneOrRef,
              providerNextAction: refreshedDeposit?.providerNextAction,
            },
            user: refreshedUser ? sanitizeUser(refreshedUser) : undefined,
            message: verifiedStatus === 'succeeded'
              ? undefined : failureMessage,
            failureCode: failureCode || undefined,
          });
          return;
        }

        res.json({
          verified: false,
          status: deposit.status,
          providerStatus: intentStatus || checkoutStatus || deposit.providerStatus || 'pending',
          prompt_state: promptState || undefined,
          poll_attempts: pollAttempts,
          expires_at: expiresAt || undefined,
          message: 'Payment is still awaiting confirmation.',
          deposit: {
            methodLabel: deposit.methodLabel,
            phoneOrRef: deposit.phoneOrRef,
            providerNextAction: deposit.providerNextAction,
          },
        });
        return;
      }

      const paystackKey = process.env.PAYSTACK_SECRET_KEY?.trim() || '';
      if (!paystackKey || !deposit.providerReference) {
        res.json({
          verified: false,
          status: deposit.status,
          message: 'We are confirming your payment with ShinobiPay. Do not pay again.',
        });
        return;
      }

      const verifyRes = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(deposit.providerReference)}`,
        {
          headers: { Authorization: `Bearer ${paystackKey}` },
          signal: AbortSignal.timeout(5000),
        }
      );

      if (!verifyRes.ok) {
        res.json({ verified: false, status: deposit.status });
        return;
      }

      const verifyJson = (await verifyRes.json()) as {
        status?: boolean;
        data?: { id?: number | string; status?: string; amount?: number; currency?: string; reference?: string };
      };
      if (verifyJson.status && verifyJson.data?.status === 'success') {
        const outcome = await mutateStore((txDb) => {
          const resObj = applyVerifiedPaymentConfirmationInDb(txDb, {
            provider: 'paystack-verify',
            eventId: `paystack-${verifyJson.data?.id ?? deposit.providerReference}`,
            providerReference: deposit.providerReference!,
            status: 'success',
            amount:
              typeof verifyJson.data?.amount === 'number'
                ? verifyJson.data.amount / 100
                : undefined,
            currency: verifyJson.data?.currency,
            payload: verifyJson as unknown as Record<string, unknown>,
          });
          return {
            result: { status: resObj.httpStatus, body: resObj.body },
            save: resObj.save,
          };
        });
        res.status(outcome.status).json(outcome.body);
        return;
      }

      res.json({
        verified: false,
        status: deposit.status,
        message: 'We are confirming your payment with ShinobiPay. Do not pay again.',
      });
    })
  );

  // Withdrawal endpoint
  app.post(
    '/api/withdrawals',
    requireAuth,
    asyncHandler(async (req, res) => {
      const amount = Number(req.body?.amount);
      const methodLabel = cleanString(req.body?.methodLabel, 60) || 'Mobile Money';
      const phoneOrRef = cleanString(req.body?.phoneOrRef, 60);

      if (!Number.isFinite(amount) || amount <= 0) {
        res.status(400).json({ error: 'Enter a valid withdrawal amount.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const actor = db.users.find((u) => u.id === req.authUser!.id);
        if (!actor) {
          return { result: { status: 404, body: { error: 'Account not found.' } }, save: false };
        }

        const isStaffRole =
          actor.role === 'super_admin' || actor.role === 'admin' || actor.role === 'sub_admin';
        const step = actor.withdrawalClearanceStep ?? 0;
        if (!isStaffRole && (step === 0 || step === 1 || step === 2)) {
          const nextRequired = WITHDRAWAL_CLEARANCE_AMOUNTS[step] ?? 200;
          return {
            result: {
              status: 403,
              body: {
                error: `Withdrawal locked: complete sequential follow-up deposit Step ${step + 1}/3 of GHS ${nextRequired.toFixed(2)} first.`,
              },
            },
            save: false,
          };
        }

        if (amount < db.cashierSettings.minWithdrawal) {
          return {
            result: {
              status: 400,
              body: { error: `Minimum withdrawal is ${db.cashierSettings.minWithdrawal.toFixed(2)}.` },
            },
            save: false,
          };
        }
        if (amount > actor.balance) {
          return {
            result: { status: 400, body: { error: 'Withdrawal amount exceeds available balance.' } },
            save: false,
          };
        }

        actor.balance = Number((actor.balance - amount).toFixed(2));
        const txEntry: StoredWalletTransaction = {
          id: `tx-wd-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          userId: actor.id,
          type: 'withdraw',
          methodLabel,
          amount: Number(amount.toFixed(2)),
          currency: actor.currency,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          reference: phoneOrRef || actor.contact,
          status: 'completed',
        };
        db.transactions.unshift(txEntry);

        return {
          result: {
            status: 200,
            body: { user: sanitizeUser(actor), transaction: txEntry },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Super Admin ONLY: purge deposit logs
  app.post(
    '/api/deposits/purge',
    requireAuth,
    requireRole('super_admin'),
    asyncHandler(async (req, res) => {
      const days = Number(req.body?.days);
      if (!Number.isFinite(days) || days < 0) {
        res.status(400).json({ error: 'Provide a valid non-negative number of days.' });
        return;
      }

      const clearedCount = await mutateStore((db) => {
        const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
        const nowIso = new Date().toISOString();
        let count = 0;

        db.deposits = db.deposits.map((dep) => {
          if (dep.archivedAt) return dep;
          const createdMs = new Date(dep.createdAt).getTime();
          if (days === 0 || createdMs <= cutoffMs) {
            count += 1;
            return { ...dep, archivedAt: nowIso };
          }
          return dep;
        });

        return { result: count, save: count > 0 };
      });

      res.json({ clearedCount });
    })
  );

  // Staff-only Main Balance Top-up
  app.post(
    '/api/wallet/staff-topup',
    requireAuth,
    requireRole('super_admin', 'admin', 'sub_admin'),
    asyncHandler(async (req, res) => {
      const amount = Number(req.body?.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
        res.status(400).json({ error: 'Enter a top-up amount between 1 and 100,000,000.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const actor = db.users.find((u) => u.id === req.authUser!.id);
        if (!actor) {
          return { result: { status: 404, body: { error: 'Staff account not found.' } }, save: false };
        }
        actor.balance = Number((actor.balance + amount).toFixed(2));
        return { result: { status: 200, body: { user: sanitizeUser(actor) } }, save: true };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Staff-only Demo Balance Top-up
  app.post(
    '/api/wallet/demo-credit',
    requireAuth,
    requireRole('super_admin', 'admin', 'sub_admin'),
    asyncHandler(async (req, res) => {
      const amount = Number(req.body?.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
        res.status(400).json({ error: 'Enter a demo credit amount between 1 and 100,000,000.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const actor = db.users.find((u) => u.id === req.authUser!.id);
        if (!actor) {
          return { result: { status: 404, body: { error: 'Staff account not found.' } }, save: false };
        }
        actor.demoBalance = Number((actor.demoBalance + amount).toFixed(2));
        return { result: { status: 200, body: { user: sanitizeUser(actor) } }, save: true };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // SERVER-CONTROLLED BETTING ENDPOINTS
  // Place a bet: server validates selections, resolves real odds, computes payout, deducts balance atomically
  app.post(
    '/api/bets',
    requireAuth,
    asyncHandler(async (req, res) => {
      const rawSelections = req.body?.selections;
      const stake = Number(req.body?.stake);
      const requestedMode = req.body?.mode === 'single' ? 'single' : 'multi';
      const requestedWalletMode = req.body?.walletMode === 'demo' ? 'demo' : 'real';

      if (!Array.isArray(rawSelections) || rawSelections.length === 0 || rawSelections.length > 30) {
        res.status(400).json({ error: 'Provide between 1 and 30 valid bet selections.' });
        return;
      }
      if (!Number.isFinite(stake) || stake <= 0 || stake > 100_000_000) {
        res.status(400).json({ error: 'Enter a valid stake amount.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        settleSportsbookAndTicketsInDb(db, Date.now());

        const actor = db.users.find((u) => u.id === req.authUser!.id);
        if (!actor) {
          return { result: { status: 404, body: { error: 'Account not found.' } }, save: false };
        }

        const isStaffActor =
          actor.role === 'super_admin' || actor.role === 'admin' || actor.role === 'sub_admin';
        const walletMode: 'real' | 'demo' =
          isStaffActor && requestedWalletMode === 'demo' ? 'demo' : 'real';

        const currency = normalizeCurrency(req.body?.currency ?? actor.currency);
        const minStake = Number((200 * (CURRENCY_RATE_FROM_GHS[currency] ?? 1)).toFixed(2));
        if (stake < minStake) {
          return {
            result: { status: 400, body: { error: `Minimum stake is ${minStake.toFixed(2)} ${currency}.` } },
            save: false,
          };
        }

        const resolvedSelections: BetSelection[] = [];
        for (const item of rawSelections) {
          if (!item || typeof item !== 'object') {
            return { result: { status: 400, body: { error: 'Invalid selection payload.' } }, save: false };
          }
          const resolved = resolveAuthoritativeSelection(db, item as Record<string, unknown>);
          if (resolved.ok === false) {
            return { result: { status: 400, body: { error: resolved.error } }, save: false };
          }
          resolvedSelections.push(resolved.selection);
        }

        const effectiveMode: BetMode =
          resolvedSelections.length === 1 ? 'single' : requestedMode;

        if (effectiveMode === 'multi') {
          const seenMatchIds = new Set<string>();
          for (const sel of resolvedSelections) {
            if (seenMatchIds.has(sel.matchId)) {
              return {
                result: {
                  status: 400,
                  body: {
                    error: 'Multi bets cannot combine multiple markets from the same match.',
                  },
                },
                save: false,
              };
            }
            seenMatchIds.add(sel.matchId);
          }
        }

        const totalStake = Number(
          (effectiveMode === 'multi' ? stake : stake * resolvedSelections.length).toFixed(2)
        );

        const available = walletMode === 'demo' ? actor.demoBalance : actor.balance;
        if (totalStake > available) {
          return {
            result: { status: 400, body: { error: 'Insufficient balance.' } },
            save: false,
          };
        }

        const totalOdds =
          effectiveMode === 'multi'
            ? resolvedSelections.reduce((prod, s) => prod * s.odds, 1)
            : resolvedSelections.reduce((sum, s) => sum + s.odds, 0);
        const bonusPercent =
          effectiveMode === 'multi' ? getAccaBonusPercent(resolvedSelections.length) : 0;
        const baseWin =
          effectiveMode === 'multi'
            ? stake * totalOdds
            : resolvedSelections.reduce((sum, s) => sum + stake * s.odds, 0);
        const potentialPayout = Number((baseWin * (1 + bonusPercent / 100)).toFixed(2));

        // Atomic balance deduction on server
        if (walletMode === 'demo') {
          actor.demoBalance = Number((actor.demoBalance - totalStake).toFixed(2));
        } else {
          actor.balance = Number((actor.balance - totalStake).toFixed(2));
        }

        const bookingCodeStr = generateServerBookingCode(db.bookingCodes);
        const placedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const draftTicket: StoredBetTicket = {
          id: generateServerTicketId(db.tickets),
          userId: actor.id,
          walletMode,
          bookingCode: bookingCodeStr,
          placedAt,
          mode: effectiveMode,
          selections: resolvedSelections,
          stake: totalStake,
          totalOdds: Number(totalOdds.toFixed(2)),
          bonusPercent,
          potentialPayout,
          cashoutOffer: Number((totalStake * 0.92).toFixed(2)),
          status: 'open',
          currency,
        };

        const cashoutEval = evaluateTicketCashoutAndLock(draftTicket, db.matches);
        draftTicket.cashoutOffer = cashoutEval.cashoutOffer;
        draftTicket.cashoutLocked = cashoutEval.cashoutLocked;
        draftTicket.cashoutLockReason = cashoutEval.cashoutLockReason;

        const bookingEntry: StoredBookingCode = {
          code: bookingCodeStr,
          label:
            resolvedSelections.length === 1
              ? resolvedSelections[0].matchTitle
              : `${resolvedSelections.length}-Leg Placed Ticket`,
          createdAt: placedAt,
          selections: resolvedSelections,
          usageCount: 0,
        };

        const txEntry: StoredWalletTransaction = {
          id: `tx-bet-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          userId: actor.id,
          type: 'bet_stake',
          methodLabel: `${effectiveMode.toUpperCase()} Ticket`,
          amount: totalStake,
          currency,
          timestamp: placedAt,
          reference: draftTicket.id,
          status: 'completed',
        };

        db.tickets.unshift(draftTicket);
        db.bookingCodes.unshift(bookingEntry);
        if (db.bookingCodes.length > 2000) {
          db.bookingCodes = db.bookingCodes.slice(0, 2000);
        }
        db.transactions.unshift(txEntry);

        return {
          result: {
            status: 201,
            body: {
              ticket: draftTicket,
              bookingCode: bookingEntry,
              transaction: txEntry,
              user: sanitizeUser(actor),
            },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Get authenticated user's bets & wallet transactions (auto-settles finished matches on server)
  app.get(
    '/api/bets',
    requireAuth,
    asyncHandler(async (req, res) => {
      const data = await mutateStore((db) => {
        const changed = settleSportsbookAndTicketsInDb(db, Date.now());
        const actor = db.users.find((u) => u.id === req.authUser!.id);
        const tickets = db.tickets.filter((t) => t.userId === req.authUser!.id);
        const transactions = db.transactions.filter((tx) => tx.userId === req.authUser!.id);
        return {
          result: {
            tickets,
            transactions: transactions.slice(0, 100),
            user: actor ? sanitizeUser(actor) : undefined,
          },
          save: changed,
        };
      });

      res.json(data);
    })
  );

  // Server-controlled live cash-out
  app.post(
    '/api/bets/:id/cashout',
    requireAuth,
    asyncHandler(async (req, res) => {
      const ticketId = cleanString(req.params.id, 60);

      const outcome = await mutateStore((db) => {
        settleSportsbookAndTicketsInDb(db, Date.now());

        const actor = db.users.find((u) => u.id === req.authUser!.id);
        if (!actor) {
          return { result: { status: 404, body: { error: 'Account not found.' } }, save: false };
        }

        const ticket = db.tickets.find((t) => t.id === ticketId && t.userId === actor.id);
        if (!ticket) {
          return { result: { status: 404, body: { error: 'Ticket not found.' } }, save: false };
        }

        if (ticket.status !== 'open') {
          return {
            result: {
              status: 400,
              body: { error: `Ticket is already ${ticket.status.replace('_', ' ')}.`, ticket },
            },
            save: false,
          };
        }

        const cashoutEval = evaluateTicketCashoutAndLock(ticket, db.matches);
        if (cashoutEval.cashoutLocked || cashoutEval.cashoutOffer <= 0) {
          ticket.cashoutOffer = 0;
          ticket.cashoutLocked = true;
          ticket.cashoutLockReason =
            cashoutEval.cashoutLockReason ??
            "Cashout Unavailable (Locked from 60' until match ends)";
          return {
            result: {
              status: 400,
              body: { error: ticket.cashoutLockReason, ticket },
            },
            save: true,
          };
        }

        const offer = Number(cashoutEval.cashoutOffer.toFixed(2));
        const nowIso = new Date().toISOString();
        const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

        ticket.status = 'cashed_out';
        ticket.settledPayout = offer;
        ticket.cashoutOffer = offer;
        ticket.cashoutLocked = true;
        ticket.settledAt = nowIso;

        if (ticket.walletMode === 'demo') {
          actor.demoBalance = Number((actor.demoBalance + offer).toFixed(2));
        } else {
          actor.balance = Number((actor.balance + offer).toFixed(2));
        }

        const txEntry: StoredWalletTransaction = {
          id: `tx-cash-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          userId: actor.id,
          type: 'cashout',
          methodLabel: 'Live Cashout',
          amount: offer,
          currency: ticket.currency,
          timestamp: timeLabel,
          reference: ticket.id,
          status: 'completed',
        };
        db.transactions.unshift(txEntry);

        return {
          result: {
            status: 200,
            body: { ticket, user: sanitizeUser(actor), transaction: txEntry },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Clear all settled ticket history for authenticated user (open bets are never deleted)
  app.delete(
    '/api/bets/history',
    requireAuth,
    asyncHandler(async (req, res) => {
      const remaining = await mutateStore((db) => {
        const before = db.tickets.length;
        db.tickets = db.tickets.filter(
          (t) => t.userId !== req.authUser!.id || t.status === 'open'
        );
        const tickets = db.tickets.filter((t) => t.userId === req.authUser!.id);
        return { result: tickets, save: db.tickets.length !== before };
      });
      res.json({ tickets: remaining });
    })
  );

  // Delete a single settled ticket from authenticated user's history
  app.delete(
    '/api/bets/:id',
    requireAuth,
    asyncHandler(async (req, res) => {
      const ticketId = cleanString(req.params.id, 60);
      const outcome = await mutateStore((db) => {
        const target = db.tickets.find((t) => t.id === ticketId && t.userId === req.authUser!.id);
        if (!target) {
          return { result: { status: 404, body: { error: 'Ticket not found.' } }, save: false };
        }
        if (target.status === 'open') {
          return {
            result: { status: 400, body: { error: 'Open tickets cannot be deleted before settlement.' } },
            save: false,
          };
        }
        db.tickets = db.tickets.filter((t) => t.id !== ticketId);
        return { result: { status: 200, body: { ok: true } }, save: true };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Admin / Super Admin: list all platform tickets
  app.get(
    '/api/admin/bets',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (_req, res) => {
      const tickets = await mutateStore((db) => {
        const changed = settleSportsbookAndTicketsInDb(db, Date.now());
        return { result: db.tickets, save: changed };
      });
      res.json({ tickets });
    })
  );

  // Admin / Super Admin: authoritative manual settlement endpoint (browser can never settle or credit)
  app.post(
    '/api/admin/bets/:id/settle',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const ticketId = cleanString(req.params.id, 60);
      const resultChoice = req.body?.result === 'won' ? 'won' : req.body?.result === 'lost' ? 'lost' : null;
      if (!resultChoice) {
        res.status(400).json({ error: 'Settlement result must be won or lost.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const ticket = db.tickets.find((t) => t.id === ticketId);
        if (!ticket) {
          return { result: { status: 404, body: { error: 'Ticket not found.' } }, save: false };
        }
        if (ticket.status !== 'open') {
          return {
            result: { status: 400, body: { error: 'Ticket has already been settled.' } },
            save: false,
          };
        }

        const won = resultChoice === 'won';
        const settledPayout = won ? Number(ticket.potentialPayout.toFixed(2)) : 0;
        const nowIso = new Date().toISOString();
        const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

        ticket.status = resultChoice;
        ticket.settledPayout = settledPayout;
        ticket.cashoutLocked = true;
        ticket.settledAt = nowIso;

        const owner = db.users.find((u) => u.id === ticket.userId);
        if (won && owner && settledPayout > 0) {
          if (ticket.walletMode === 'demo') {
            owner.demoBalance = Number((owner.demoBalance + settledPayout).toFixed(2));
          } else {
            owner.balance = Number((owner.balance + settledPayout).toFixed(2));
          }
          db.transactions.unshift({
            id: `tx-admwin-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
            userId: owner.id,
            type: 'bet_payout',
            methodLabel: 'Admin Settled (Won)',
            amount: settledPayout,
            currency: ticket.currency,
            timestamp: timeLabel,
            reference: ticket.id,
            status: 'completed',
          });
        }

        return {
          result: {
            status: 200,
            body: {
              ticket,
              ownerUser: owner ? sanitizeUser(owner) : undefined,
            },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Commission Ledger & Total Referrals (only completed deposits award commissions)
  app.get(
    '/api/subadmin/commissions',
    requireAuth,
    requireRole('super_admin', 'admin', 'sub_admin'),
    asyncHandler(async (req, res) => {
      const db = await readStore();
      const actor = req.authUser!;

      const entries =
        actor.role === 'super_admin'
          ? db.commissions
          : db.commissions.filter((c) => c.subAdminId === actor.id);

      const todayStr = new Date().toISOString().slice(0, 10);
      const todayCommission = entries
        .filter((c) => c.createdAt.slice(0, 10) === todayStr)
        .reduce((sum, c) => sum + c.commissionAmount, 0);
      const allTimeCommission = entries.reduce((sum, c) => sum + c.commissionAmount, 0);

      const directReferredUsers = db.users
        .filter((u) => u.referredByUserId === actor.id && u.role === 'user')
        .map(sanitizeUser);

      const referredUsers =
        actor.role === 'super_admin'
          ? db.users.filter((u) => Boolean(u.referredByUserId) && u.role === 'user').map(sanitizeUser)
          : directReferredUsers;

      res.json({
        entries,
        todayCommission: Number(todayCommission.toFixed(2)),
        allTimeCommission: Number(allTimeCommission.toFixed(2)),
        referredUsers,
        totalReferrals: directReferredUsers.length,
        commissionRatePercent: actor.role === 'sub_admin' ? 70 : 100,
      });
    })
  );

  // Company Payout Accounts (Super Admin & Admin)
  app.get(
    '/api/payout-accounts',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (_req, res) => {
      const db = await readStore();
      res.json({ accounts: db.payoutAccounts });
    })
  );

  app.post(
    '/api/payout-accounts',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const channel = req.body?.channel as PayoutChannel;
      const accountName = cleanString(req.body?.accountName, 80);
      const accountNumber = cleanString(req.body?.accountNumber, 40);
      const bankOrNetwork = cleanString(req.body?.bankOrNetwork, 60);
      const isPrimary = Boolean(req.body?.isPrimary);

      if (
        (channel !== 'mtn_momo' && channel !== 'telecel_cash' && channel !== 'bank') ||
        !accountName ||
        !accountNumber ||
        !bankOrNetwork
      ) {
        res.status(400).json({ error: 'Valid channel, account name, number, and provider are required.' });
        return;
      }

      const data = await mutateStore((db) => {
        if (isPrimary) {
          db.payoutAccounts = db.payoutAccounts.map((acc) => ({ ...acc, isPrimary: false }));
        }
        const created: PayoutAccount = {
          id: `pay-${Date.now()}`,
          channel,
          accountName,
          accountNumber,
          bankOrNetwork,
          isPrimary: isPrimary || db.payoutAccounts.length === 0,
          updatedBy: req.authUser!.name,
          updatedAt: new Date().toISOString(),
        };
        db.payoutAccounts.unshift(created);
        return { result: { account: created, accounts: db.payoutAccounts }, save: true };
      });

      res.status(201).json(data);
    })
  );

  app.delete(
    '/api/payout-accounts/:id',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const accounts = await mutateStore((db) => {
        db.payoutAccounts = db.payoutAccounts.filter((a) => a.id !== req.params.id);
        return { result: db.payoutAccounts, save: true };
      });
      res.json({ accounts });
    })
  );

  // Sportsbook shared matches & boosted specials (advances clocks & settles finished open bets atomically)
  app.get(
    '/api/sportsbook/state',
    asyncHandler(async (_req, res) => {
      const now = Date.now();
      const data = await mutateStore((db) => {
        const changed = settleSportsbookAndTicketsInDb(db, now);
        return {
          result: {
            matches: db.matches,
            boostedSpecials: db.boostedSpecials,
            serverTime: now,
          },
          save: changed,
        };
      });
      res.json(data);
    })
  );

  // Atomic per-match creation (Super Admin, Admin, Sub-Admin)
  app.post(
    '/api/sportsbook/matches',
    requireAuth,
    requireRole('super_admin', 'admin', 'sub_admin'),
    asyncHandler(async (req, res) => {
      const rawMatch = req.body?.match as MatchEvent | undefined;
      if (!rawMatch || typeof rawMatch !== 'object' || !rawMatch.id || !rawMatch.homeTeam || !rawMatch.awayTeam) {
        res.status(400).json({ error: 'Valid match payload is required.' });
        return;
      }
      const now = Date.now();
      const data = await mutateStore((db) => {
        const existingIdx = db.matches.findIndex((m) => m.id === rawMatch.id);
        const prepared = stampMatchUpdate(
          ensureMatchMarkets(syncTargetScoresOnMatch(rawMatch, now)),
          now
        );
        if (existingIdx >= 0) {
          db.matches[existingIdx] = prepared;
        } else {
          db.matches.unshift(prepared);
        }
        settleSportsbookAndTicketsInDb(db, now);
        return {
          result: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          save: true,
        };
      });
      res.status(201).json(data);
    })
  );

  // Atomic per-match details/odds update (Admin & Super Admin)
  app.patch(
    '/api/sportsbook/matches/:id',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const matchId = cleanString(req.params.id, 80);
      const incoming = req.body?.match as MatchEvent | undefined;
      if (!matchId || !incoming || typeof incoming !== 'object') {
        res.status(400).json({ error: 'Valid match update payload is required.' });
        return;
      }
      const now = Date.now();
      const outcome = await mutateStore((db) => {
        settleSportsbookAndTicketsInDb(db, now);
        const idx = db.matches.findIndex((m) => m.id === matchId);
        if (idx < 0) {
          return { result: { status: 404, body: { error: 'Match not found.' } }, save: false };
        }
        const current = db.matches[idx];
        // Preserve authoritative live clock, phase, and live score on detail edits
        const merged: MatchEvent = {
          ...incoming,
          id: current.id,
          isLive: current.isLive,
          status: current.status,
          matchPhase: current.matchPhase,
          minute: current.minute,
          homeScore: current.homeScore,
          awayScore: current.awayScore,
          liveStartedAt: current.liveStartedAt,
          htStartedAt: current.htStartedAt,
          secondHalfStartedAt: current.secondHalfStartedAt,
          pausedAt: current.pausedAt,
          firstHalfExtra: current.firstHalfExtra,
          secondHalfExtra: current.secondHalfExtra,
          scheduledGoals: current.scheduledGoals,
          verifyCode: current.verifyCode,
          verifiedWin: current.verifiedWin,
          verifiedAt: current.verifiedAt,
          revision: current.revision,
          updatedAt: current.updatedAt,
        };
        const synced = stampMatchUpdate(
          ensureMatchMarkets(syncTargetScoresOnMatch(merged, now), true),
          now
        );
        db.matches[idx] = synced;
        settleSportsbookAndTicketsInDb(db, now);
        return {
          result: {
            status: 200,
            body: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          },
          save: true,
        };
      });
      res.status(outcome.status).json(outcome.body);
    })
  );

  // Atomic server-authoritative match control (start_live, ht, home_plus_1, away_plus_1, pause, finish, toggle_live)
  app.post(
    '/api/sportsbook/matches/:id/control',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const matchId = cleanString(req.params.id, 80);
      const action = cleanString(req.body?.action, 32);
      const allowed = new Set([
        'start_live',
        'ht',
        'home_plus_1',
        'away_plus_1',
        'pause',
        'finish',
        'toggle_live',
      ]);
      if (!matchId || !allowed.has(action)) {
        res.status(400).json({ error: 'Valid match ID and control action are required.' });
        return;
      }

      const now = Date.now();
      const outcome = await mutateStore((db) => {
        settleSportsbookAndTicketsInDb(db, now);
        const idx = db.matches.findIndex((m) => m.id === matchId);
        if (idx < 0) {
          return { result: { status: 404, body: { error: 'Match not found.' } }, save: false };
        }
        const m = db.matches[idx];
        let nextMatch: MatchEvent = m;

        if (action === 'start_live') {
          nextMatch = startMatchLive(m, now);
        } else if (action === 'ht') {
          nextMatch = haltMatchHalfTime(m, now);
        } else if (action === 'home_plus_1') {
          nextMatch = stampMatchUpdate(
            syncTargetScoresOnMatch(
              {
                ...m,
                homeScore: Math.max(0, (m.homeScore ?? 0) + 1),
                awayScore: m.awayScore ?? 0,
              },
              now
            ),
            now
          );
        } else if (action === 'away_plus_1') {
          nextMatch = stampMatchUpdate(
            syncTargetScoresOnMatch(
              {
                ...m,
                homeScore: m.homeScore ?? 0,
                awayScore: Math.max(0, (m.awayScore ?? 0) + 1),
              },
              now
            ),
            now
          );
        } else if (action === 'pause') {
          nextMatch = pauseMatch(m, now);
        } else if (action === 'finish') {
          nextMatch = finishMatch(m, now);
        } else if (action === 'toggle_live') {
          if (!m.isLive && m.status !== 'ht' && m.status !== 'paused') {
            nextMatch = startMatchLive(m, now);
          } else {
            nextMatch = stampMatchUpdate(
              {
                ...m,
                isLive: false,
                status: 'open',
                matchPhase: 'pre',
                liveStartedAt: undefined,
                htStartedAt: undefined,
                secondHalfStartedAt: undefined,
                pausedAt: undefined,
                scheduledGoals: undefined,
                minute: undefined,
                homeScore: undefined,
                awayScore: undefined,
                kickoffLabel: 'Today 20:00',
              },
              now
            );
          }
        }

        db.matches[idx] = ensureMatchMarkets(nextMatch);
        settleSportsbookAndTicketsInDb(db, now);

        return {
          result: {
            status: 200,
            body: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Atomic manual score & minute update (Admin & Super Admin)
  app.post(
    '/api/sportsbook/matches/:id/score',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const matchId = cleanString(req.params.id, 80);
      const homeScore = Number(req.body?.homeScore);
      const awayScore = Number(req.body?.awayScore);
      const minute = typeof req.body?.minute === 'string' ? req.body.minute : undefined;

      if (!matchId || !Number.isFinite(homeScore) || !Number.isFinite(awayScore)) {
        res.status(400).json({ error: 'Valid match ID and non-negative numeric scores are required.' });
        return;
      }

      const now = Date.now();
      const outcome = await mutateStore((db) => {
        settleSportsbookAndTicketsInDb(db, now);
        const idx = db.matches.findIndex((m) => m.id === matchId);
        if (idx < 0) {
          return { result: { status: 404, body: { error: 'Match not found.' } }, save: false };
        }
        db.matches[idx] = ensureMatchMarkets(
          applyManualScoreAndMinute(db.matches[idx], homeScore, awayScore, minute, now)
        );
        settleSportsbookAndTicketsInDb(db, now);
        return {
          result: {
            status: 200,
            body: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Atomic single-outcome odds update (Admin & Super Admin)
  app.post(
    '/api/sportsbook/matches/:id/odds',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const matchId = cleanString(req.params.id, 80);
      const outcomeId = cleanString(req.body?.outcomeId, 40);
      const nextOdds = Number(req.body?.odds);

      if (!matchId || !outcomeId || !Number.isFinite(nextOdds) || nextOdds < 1.01) {
        res.status(400).json({ error: 'Valid match ID, outcome ID, and odds >= 1.01 are required.' });
        return;
      }

      const now = Date.now();
      const outcome = await mutateStore((db) => {
        settleSportsbookAndTicketsInDb(db, now);
        const idx = db.matches.findIndex((m) => m.id === matchId);
        if (idx < 0) {
          return { result: { status: 404, body: { error: 'Match not found.' } }, save: false };
        }
        const m = db.matches[idx];
        db.matches[idx] = stampMatchUpdate(
          ensureMatchMarkets(
            {
              ...m,
              mainMarket: {
                ...m.mainMarket,
                outcomes: m.mainMarket.outcomes.map((o) =>
                  o.id === outcomeId ? { ...o, previousOdds: o.odds, odds: Number(nextOdds.toFixed(2)) } : o
                ),
              },
            },
            true
          ),
          now
        );
        return {
          result: {
            status: 200,
            body: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          },
          save: true,
        };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Atomic delete match (Admin & Super Admin)
  app.delete(
    '/api/sportsbook/matches/:id',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const matchId = cleanString(req.params.id, 80);
      const now = Date.now();
      const data = await mutateStore((db) => {
        db.matches = db.matches.filter((m) => m.id !== matchId);
        settleSportsbookAndTicketsInDb(db, now);
        return {
          result: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          save: true,
        };
      });
      res.json(data);
    })
  );

  // Boosted specials & reset endpoints
  app.post(
    '/api/sportsbook/boosted',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const special = req.body?.special as BoostedSpecial | undefined;
      if (!special || !special.id || !special.title) {
        res.status(400).json({ error: 'Valid boosted special payload is required.' });
        return;
      }
      const now = Date.now();
      const data = await mutateStore((db) => {
        db.boostedSpecials = [special, ...db.boostedSpecials.filter((s) => s.id !== special.id)];
        return {
          result: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          save: true,
        };
      });
      res.status(201).json(data);
    })
  );

  app.delete(
    '/api/sportsbook/boosted/:id',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (req, res) => {
      const id = cleanString(req.params.id, 80);
      const now = Date.now();
      const data = await mutateStore((db) => {
        db.boostedSpecials = db.boostedSpecials.filter((s) => s.id !== id);
        return {
          result: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          save: true,
        };
      });
      res.json(data);
    })
  );

  app.post(
    '/api/sportsbook/reset',
    requireAuth,
    requireRole('super_admin', 'admin'),
    asyncHandler(async (_req, res) => {
      const now = Date.now();
      const data = await mutateStore((db) => {
        db.matches = [];
        db.boostedSpecials = [];
        return {
          result: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          save: true,
        };
      });
      res.json(data);
    })
  );

  app.put(
    '/api/sportsbook/state',
    requireAuth,
    requireRole('super_admin', 'admin', 'sub_admin'),
    asyncHandler(async (req, res) => {
      const actor = req.authUser!;
      const now = Date.now();

      const data = await mutateStore((db) => {
        if (Array.isArray(req.body?.matches)) {
          if (actor.role === 'sub_admin') {
            const incoming = req.body.matches as MatchEvent[];
            const existingIds = new Set(db.matches.map((m) => m.id));
            const newlyAdded = incoming
              .filter((m) => !existingIds.has(m.id))
              .map((m) => stampMatchUpdate(m, now));
            db.matches = [...newlyAdded, ...db.matches];
          } else {
            const existingById = new Map(db.matches.map((m) => [m.id, m]));
            db.matches = (req.body.matches as MatchEvent[]).map((incoming) => {
              const current = existingById.get(incoming.id);
              if (current && !isIncomingMatchNewer(incoming, current)) {
                return current;
              }
              return stampMatchUpdate(incoming, now);
            });
          }
        }

        if (Array.isArray(req.body?.boostedSpecials) && actor.role !== 'sub_admin') {
          db.boostedSpecials = req.body.boostedSpecials as BoostedSpecial[];
        }

        settleSportsbookAndTicketsInDb(db, now);
        return {
          result: { matches: db.matches, boostedSpecials: db.boostedSpecials, serverTime: now },
          save: true,
        };
      });

      res.json(data);
    })
  );

  // Verify a match / ticket verify code
  app.get(
    '/api/tickets/verify',
    asyncHandler(async (req, res) => {
      const rawCode = cleanString(req.query.code, 40).toUpperCase();
      if (!rawCode) {
        res.status(400).json({ verified: false, error: 'Enter a verify code to check.' });
        return;
      }

      const matched = await mutateStore((db) => {
        const changed = settleSportsbookAndTicketsInDb(db, Date.now());
        const found = db.matches.find(
          (m) =>
            m.status === 'finished' &&
            m.verifiedWin === true &&
            m.verifyCode?.toUpperCase() === rawCode
        );
        return { result: found ?? null, save: changed };
      });

      if (!matched) {
        res.status(404).json({
          verified: false,
          error: `No verified winning match found for code "${rawCode}".`,
        });
        return;
      }

      res.json({
        verified: true,
        match: {
          id: matched.id,
          sport: matched.sport,
          league: matched.league,
          country: matched.country,
          homeTeam: matched.homeTeam,
          awayTeam: matched.awayTeam,
          homeCrest: matched.homeCrest,
          awayCrest: matched.awayCrest,
          homeScore: matched.homeScore ?? 0,
          awayScore: matched.awayScore ?? 0,
          targetHomeScore: matched.targetHomeScore,
          targetAwayScore: matched.targetAwayScore,
          minute: matched.minute ?? 'FT',
          status: matched.status,
          verifyCode: matched.verifyCode,
          verifiedWin: matched.verifiedWin,
          verifiedAt: matched.verifiedAt,
        },
      });
    })
  );

  // Shared Unlimited Booking Codes (server-generated & server-resolved odds)
  app.get(
    '/api/booking-codes',
    asyncHandler(async (_req, res) => {
      const db = await readStore();
      res.json({ bookingCodes: db.bookingCodes.slice(0, 50) });
    })
  );

  app.get(
    '/api/booking-codes/:code',
    asyncHandler(async (req, res) => {
      const rawCode = cleanString(req.params.code, 24).toUpperCase();
      if (!rawCode || !/^[A-Z0-9_-]{3,24}$/.test(rawCode)) {
        res.status(400).json({ error: 'Invalid booking code format.' });
        return;
      }

      const entry = await mutateStore((db) => {
        const found = db.bookingCodes.find((b) => b.code.toUpperCase() === rawCode);
        if (!found) return { result: null, save: false };
        found.usageCount = (found.usageCount ?? 0) + 1;
        return { result: found, save: true };
      });

      if (!entry) {
        res.status(404).json({ error: `Booking code "${rawCode}" not found.` });
        return;
      }
      res.json({ bookingCode: entry });
    })
  );

  app.post(
    '/api/booking-codes',
    asyncHandler(async (req, res) => {
      const rawSelections = req.body?.selections;
      if (!Array.isArray(rawSelections) || rawSelections.length === 0 || rawSelections.length > 30) {
        res.status(400).json({ error: 'Provide between 1 and 30 valid bet selections.' });
        return;
      }

      const outcome = await mutateStore((db) => {
        const sanitizedSelections: BetSelection[] = [];
        for (const item of rawSelections) {
          if (!item || typeof item !== 'object') {
            return {
              result: { status: 400, body: { error: 'Invalid bet selection item.' } },
              save: false,
            };
          }
          const resolved = resolveAuthoritativeSelection(db, item as Record<string, unknown>);
          if (resolved.ok === true) {
            sanitizedSelections.push(resolved.selection);
          } else if (resolved.ok === false) {
            return { result: { status: 400, body: { error: resolved.error } }, save: false };
          }
        }

        const code = generateServerBookingCode(db.bookingCodes);
        const label =
          cleanString(req.body?.label, 120) ||
          (sanitizedSelections.length === 1
            ? sanitizedSelections[0].matchTitle
            : `${sanitizedSelections.length}-Leg Shared Slip`);

        const createdAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const entry: StoredBookingCode = {
          code,
          label,
          createdAt,
          selections: sanitizedSelections,
          usageCount: 0,
        };

        db.bookingCodes.unshift(entry);
        if (db.bookingCodes.length > 2000) {
          db.bookingCodes = db.bookingCodes.slice(0, 2000);
        }
        return { result: { status: 201, body: { bookingCode: entry } }, save: true };
      });

      res.status(outcome.status).json(outcome.body);
    })
  );

  // Live Football News (BBC Sport RSS proxy with 2-minute in-memory cache)
  interface CachedNewsItem {
    id: string;
    headline: string;
    source: string;
    summary: string;
    url?: string;
    publishedAtMs: number;
  }

  let footballNewsCache: { items: CachedNewsItem[]; fetchedAt: number } = {
    items: [],
    fetchedAt: 0,
  };
  let footballNewsFetchInFlight: Promise<void> | null = null;

  function decodeXmlEntities(input: string): string {
    return input
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function extractXmlTag(block: string, tag: string): string {
    const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return match ? decodeXmlEntities(match[1]) : '';
  }

  function formatNewsTimeAgo(publishedAtMs: number, nowMs: number): string {
    if (!Number.isFinite(publishedAtMs) || publishedAtMs <= 0) return 'Live';
    const diffSec = Math.max(0, Math.floor((nowMs - publishedAtMs) / 1000));
    if (diffSec < 60) return '1m ago';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays}d ago`;
  }

  function serializeCachedNews(items: CachedNewsItem[]): NewsArticle[] {
    const nowMs = Date.now();
    return items.map((item) => ({
      id: item.id,
      headline: item.headline,
      timeAgo: formatNewsTimeAgo(item.publishedAtMs, nowMs),
      source: item.source,
      summary: item.summary,
      url: item.url,
    }));
  }

  app.get('/api/football-news', async (_req, res) => {
    const nowMs = Date.now();
    const cacheIsFresh =
      footballNewsCache.items.length > 0 && nowMs - footballNewsCache.fetchedAt < 120_000;

    if (!cacheIsFresh && !footballNewsFetchInFlight) {
      footballNewsFetchInFlight = (async () => {
        try {
          const upstream = await fetch('https://feeds.bbci.co.uk/sport/football/rss.xml', {
            headers: {
              'User-Agent': 'NexusProSportsbook/1.0 (+https://nexuspro.app)',
              Accept: 'application/rss+xml, application/xml, text/xml',
            },
            signal: AbortSignal.timeout(5000),
          });

          if (!upstream.ok) throw new Error(`BBC RSS HTTP ${upstream.status}`);

          const xml = await upstream.text();
          const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
          const parsed: CachedNewsItem[] = [];

          for (const block of itemMatches) {
            if (parsed.length >= 6) break;
            const headline = extractXmlTag(block, 'title');
            if (!headline) continue;
            const summary = extractXmlTag(block, 'description') || headline;
            const rawLink = extractXmlTag(block, 'link');
            const url = /^https?:\/\//i.test(rawLink) ? rawLink : undefined;
            const pubDateRaw = extractXmlTag(block, 'pubDate');
            const parsedTime = pubDateRaw ? Date.parse(pubDateRaw) : NaN;
            const publishedAtMs = Number.isFinite(parsedTime) ? parsedTime : Date.now();
            const hash = crypto
              .createHash('sha1')
              .update(url || headline)
              .digest('hex')
              .slice(0, 10);

            parsed.push({
              id: `bbc-${hash}`,
              headline,
              source: 'BBC Sport',
              summary,
              url,
              publishedAtMs,
            });
          }

          if (parsed.length > 0) {
            footballNewsCache = { items: parsed, fetchedAt: Date.now() };
          }
        } catch {
          // Keep the last good cache when the upstream news feed is unavailable.
        } finally {
          footballNewsFetchInFlight = null;
        }
      })();
    }

    if (footballNewsFetchInFlight) await footballNewsFetchInFlight;
    res.json({ articles: serializeCachedNews(footballNewsCache.items) });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    process.env.DISABLE_HMR = 'true';
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true, hmr: false },
      appType: 'spa',
    });
    app.use((req, res, next) => {
      if (req.url === '/@vite/client' || req.url.startsWith('/@vite/client?')) {
        const origEnd = res.end.bind(res);
        const origSetHeader = res.setHeader.bind(res);
        const origWriteHead = res.writeHead.bind(res);
        const chunks: Buffer[] = [];

        res.setHeader = ((name: string, value: number | string | readonly string[]) => {
          if (name.toLowerCase() === 'content-length') return res;
          return origSetHeader(name, value);
        }) as typeof res.setHeader;

        res.writeHead = ((
          statusCode: number,
          statusMessageOrHeaders?: unknown,
          maybeHeaders?: unknown
        ) => {
          const stripLength = (hdrs: unknown) => {
            if (!hdrs || typeof hdrs !== 'object') return hdrs;
            const copy = { ...(hdrs as Record<string, unknown>) };
            for (const key of Object.keys(copy)) {
              if (key.toLowerCase() === 'content-length') delete copy[key];
            }
            return copy;
          };
          if (typeof statusMessageOrHeaders === 'string') {
            return origWriteHead(statusCode, statusMessageOrHeaders, stripLength(maybeHeaders) as never);
          }
          return origWriteHead(statusCode, stripLength(statusMessageOrHeaders) as never);
        }) as typeof res.writeHead;

        res.write = ((chunk: Uint8Array | string, encoding?: BufferEncoding) => {
          chunks.push(
            Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding ?? 'utf-8')
          );
          return true;
        }) as typeof res.write;

        res.end = ((chunk?: Uint8Array | string, encoding?: BufferEncoding) => {
          if (chunk) {
            chunks.push(
              Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding ?? 'utf-8')
            );
          }
          const origCode = Buffer.concat(chunks).toString('utf-8');
          const patched = origCode
            .replace(
              'const pingInterval = options.pingInterval ?? 3e4;',
              'return { async connect() {}, disconnect() {}, send() {} }; const pingInterval = options.pingInterval ?? 3e4;'
            )
            .replace(
              'else throw new SendBeforeConnectError("send was called before connect");',
              'else return;'
            )
            .replace(
              'else throw new SendBeforeConnectError("invoke was called before connect");',
              'else return;'
            )
            .replace(
              'const socket = new WebSocket(socketUrl, "vite-ping");',
              'return false; const socket = new WebSocket(socketUrl, "vite-ping");'
            )
            .replace(
              'await waitForSuccessfulPing(socketProtocol, hostAndPath);',
              'return;'
            );
          res.removeHeader('Content-Length');
          return origEnd(patched, 'utf-8');
        }) as typeof res.end;
      }
      vite.middlewares(req, res, next);
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  // Five-minute reconciliation: re-query only; never initiate another charge.
  const reconcileShinobiPayments = async () => {
    const secret = process.env.SHINOBIPAY_SECRET_KEY?.trim() || '';
    if (!secret) return;
    const snapshot = await readStore();
    const now = Date.now();
    const candidates = snapshot.deposits.filter((d) => d.status === 'pending' && d.providerIntentId &&
      now - new Date(d.createdAt).getTime() >= 2 * 60 * 1000 &&
      now - new Date(d.createdAt).getTime() <= 48 * 60 * 60 * 1000);
    for (const deposit of candidates) {
      try {
        const response = await fetch(`${getShinobiPayApiRoot()}/v1/payment_intents/${encodeURIComponent(deposit.providerIntentId!)}`, {
          headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(12000),
        });
        if (!response.ok) continue;
        const raw = await response.json() as Record<string, any>;
        const intent = raw.data && typeof raw.data === 'object' ? raw.data : raw;
        const status = cleanString(intent.status, 40).toLowerCase();
        if (status !== 'succeeded' && status !== 'failed') {
          await mutateStore((db) => {
            const row = db.deposits.find((d) => d.id === deposit.id);
            if (row) row.providerStatus = status || 'unknown';
            return { result: null, save: Boolean(row) };
          });
          continue;
        }
        const merchantMinor = typeof intent.merchant_amount === 'number' ? intent.merchant_amount : undefined;
        await mutateStore((db) => {
          const applied = applyVerifiedPaymentConfirmationInDb(db, {
            provider: 'shinobipay-reconciliation', eventId: `reconcile-${deposit.providerIntentId}-${status}`,
            providerReference: deposit.providerReference || deposit.id,
            status: status === 'succeeded' ? 'success' : 'failed',
            amount: typeof merchantMinor === 'number' && Number.isInteger(merchantMinor) ? merchantMinor / 100 : undefined,
            currency: cleanString(intent.currency, 10).toUpperCase(),
            failureReason: cleanString(intent.failure_reason ?? intent.last_payment_error?.message ?? intent.error?.message, 500) || undefined,
            payload: intent,
          });
          return { result: null, save: applied.save };
        });
      } catch (error) {
        console.warn('[ShinobiPay reconciliation] re-query deferred', { depositId: deposit.id,
          message: error instanceof Error ? error.message : 'unknown' });
      }
    }
  };
  const reconciliationTimer = setInterval(() => {
    void reconcileShinobiPayments().catch((error) => console.error('[ShinobiPay reconciliation] sweep failed:', error));
  }, 5 * 60 * 1000);
  reconciliationTimer.unref?.();
  void reconcileShinobiPayments().catch((error) => console.error('[ShinobiPay reconciliation] initial sweep failed:', error));

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`NexusPro Sportsbook server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start NexusPro server:', err);
  process.exit(1);
});
