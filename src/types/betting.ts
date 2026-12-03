export type SportId = 'all' | 'football' | 'basketball' | 'tennis' | 'esports';

export type NavTab = 'home' | 'live' | 'today' | 'tomorrow' | 'boosted' | 'games' | 'mybets' | 'deposit' | 'account' | 'admin' | 'signup';

export type CurrencyCode = 'GHS' | 'NGN' | 'KES' | 'USD';

export interface OddsOutcome {
  id: string;
  label: string;
  shortLabel: string;
  odds: number;
  previousOdds?: number;
}

export interface MarketGroup {
  id: string;
  name: string;
  category?: 'main' | 'goals' | 'half' | 'handicap' | 'corners' | 'bookings' | 'correct_score' | 'specials';
  outcomes: OddsOutcome[];
}

export type MatchEventStatus = 'open' | 'live' | 'ht' | 'paused' | 'finished';
export type MatchPhase = 'pre' | 'first_half' | 'ht' | 'second_half' | 'finished';

export interface ScheduledGoal {
  id: string;
  playMinute: number;
  team: 'home' | 'away';
  scored?: boolean;
}

export interface MatchEvent {
  id: string;
  sport: Exclude<SportId, 'all'>;
  league: string;
  country: string;
  homeTeam: string;
  awayTeam: string;
  homeBadgeColor?: string;
  awayBadgeColor?: string;
  homeCrest?: string;
  awayCrest?: string;
  startTimeIso?: string;
  status?: MatchEventStatus;
  matchPhase?: MatchPhase;
  liveStartedAt?: number;
  htStartedAt?: number;
  secondHalfStartedAt?: number;
  pausedAt?: number;
  firstHalfExtra?: number;
  secondHalfExtra?: number;
  targetHomeScore?: number;
  targetAwayScore?: number;
  scheduledGoals?: ScheduledGoal[];
  verifyCode?: string;
  verifiedWin?: boolean;
  verifiedAt?: string;
  updatedAt?: number;
  revision?: number;
  isLive: boolean;
  dayBucket: 'today' | 'tomorrow';
  startingNext?: boolean;
  minute?: string;
  homeScore?: number;
  awayScore?: number;
  kickoffLabel: string;
  hasDraw: boolean;
  mainMarket: MarketGroup;
  extraMarkets: MarketGroup[];
  totalMarketCount: number;
}

export interface BoostedSpecial {
  id: string;
  matchId: string;
  sport: Exclude<SportId, 'all'>;
  league: string;
  title: string;
  selectionLabel: string;
  standardOdds: number;
  boostedOdds: number;
  expiresIn: string;
}

export interface BetSelection {
  id: string;
  matchId: string;
  matchTitle: string;
  league: string;
  marketName: string;
  outcomeLabel: string;
  odds: number;
  isLive: boolean;
  isBoosted?: boolean;
}

export type BetMode = 'single' | 'multi';

export type TicketStatus = 'open' | 'won' | 'lost' | 'cashed_out';

export interface BetTicket {
  id: string;
  userId?: string;
  walletMode?: 'real' | 'demo';
  bookingCode: string;
  placedAt: string;
  settledAt?: string;
  mode: BetMode;
  selections: BetSelection[];
  stake: number;
  totalOdds: number;
  bonusPercent: number;
  potentialPayout: number;
  cashoutOffer: number;
  cashoutLocked?: boolean;
  cashoutLockReason?: string;
  settledPayout?: number;
  status: TicketStatus;
  currency: CurrencyCode;
}

export interface StoredBookingCode {
  code: string;
  label: string;
  createdAt: string;
  selections: BetSelection[];
  usageCount?: number;
}

export type PaymentMethodId = 'mtn_momo' | 'telecel_cash' | 'airteltigo' | 'mpesa' | 'card';

export interface WalletTransaction {
  id: string;
  type: 'deposit' | 'withdraw' | 'bet_stake' | 'bet_payout' | 'cashout';
  methodLabel: string;
  amount: number;
  currency: CurrencyCode;
  timestamp: string;
  reference: string;
  status?: DepositStatus;
}

export interface RecentWinItem {
  id: string;
  payoutLabel: string;
  maskedPhone: string;
}

export interface NewsArticle {
  id: string;
  headline: string;
  timeAgo: string;
  source: string;
  summary: string;
  url?: string;
}

export type UserRole = 'super_admin' | 'admin' | 'sub_admin' | 'user';

export interface AuthUser {
  id: string;
  name: string;
  contact: string;
  phone?: string;
  email?: string;
  role: UserRole;
  referralCode?: string;
  referredByCode?: string;
  referredByUserId?: string;
  balance: number;
  demoBalance: number;
  currency: CurrencyCode;
  createdAt: string;
  isActive: boolean;
  withdrawalClearanceStep?: 0 | 1 | 2 | 3;
  firstDepositBonusClaimed?: boolean;
}

export interface CashierSettings {
  minDeposit: number;
  minWithdrawal: number;
  updatedAt?: string;
  updatedBy?: string;
}

export type DepositStatus = 'pending' | 'completed' | 'failed';

export interface DepositLog {
  id: string;
  userId: string;
  userName: string;
  userContact: string;
  amount: number;
  currency: CurrencyCode;
  methodLabel: string;
  phoneOrRef: string;
  status: DepositStatus;
  providerReference?: string;
  providerEventId?: string;
  providerIntentId?: string;
  providerCheckoutUrl?: string;
  providerClientSecret?: string;
  providerStatus?: string;
  providerNextAction?: Record<string, unknown>;
  providerTotalMinor?: number;
  providerMerchantMinor?: number;
  providerFeeMinor?: number;
  failureReason?: string;
  idempotencyKey?: string;
  bonusCredited?: number;
  confirmedAt?: string;
  clearanceStep?: 1 | 2 | 3;
  referralCodeUsed?: string;
  subAdminId?: string;
  commissionRate: number;
  commissionAmount: number;
  createdAt: string;
  archivedAt?: string | null;
}

export interface CommissionEntry {
  id: string;
  depositId: string;
  subAdminId: string;
  userId: string;
  userName: string;
  userContact: string;
  depositAmount: number;
  currency: CurrencyCode;
  commissionRate: number;
  commissionAmount: number;
  createdAt: string;
}

export type PayoutChannel = 'mtn_momo' | 'telecel_cash' | 'bank';

export interface PayoutAccount {
  id: string;
  channel: PayoutChannel;
  accountName: string;
  accountNumber: string;
  bankOrNetwork: string;
  isPrimary: boolean;
  updatedBy: string;
  updatedAt: string;
}

