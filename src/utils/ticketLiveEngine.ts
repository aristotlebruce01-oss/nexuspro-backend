import type { BetSelection, BetTicket, MatchEvent } from '../types/betting.ts';

export type SelectionDirection = 'favorable' | 'unfavorable' | 'neutral';

export function parseMatchMinuteNumeric(match?: MatchEvent): number {
  if (!match) return 0;
  if (match.status === 'finished' || match.matchPhase === 'finished') return 95;
  if (match.status === 'ht' || match.matchPhase === 'ht') return 45;

  const raw = (match.minute || '').trim().toUpperCase();
  if (raw === 'HT') return 45;
  if (raw === 'FT') return 95;

  const plus = raw.match(/^(\d+)\+(\d+)/);
  if (plus) {
    return Number.parseInt(plus[1], 10) + Number.parseInt(plus[2], 10);
  }
  const plain = raw.match(/^(\d+)/);
  if (plain) {
    return Number.parseInt(plain[1], 10);
  }
  return match.isLive ? 1 : 0;
}

export function evaluateSelectionState(
  sel: BetSelection,
  match?: MatchEvent
): {
  direction: SelectionDirection;
  strength: number; // 0..1 strength of direction
  finishedOutcome: 'won' | 'lost' | null;
} {
  if (!match) {
    return { direction: 'neutral', strength: 0, finishedOutcome: null };
  }

  const isStarted =
    match.isLive ||
    match.status === 'live' ||
    match.status === 'ht' ||
    match.status === 'paused' ||
    match.status === 'finished';

  const h = match.homeScore ?? 0;
  const a = match.awayScore ?? 0;
  const total = h + a;
  const playMin = parseMatchMinuteNumeric(match);
  const progress = Math.min(1, Math.max(0.05, playMin / 90));
  const finished = match.status === 'finished' || match.matchPhase === 'finished';

  const market = sel.marketName.toLowerCase();
  const pick = sel.outcomeLabel.trim().toLowerCase();
  const homeLower = match.homeTeam.trim().toLowerCase();
  const awayLower = match.awayTeam.trim().toLowerCase();

  // Helper to wrap finished outcome
  const finish = (won: boolean, favIfUnfinished: boolean, strength = 0.7) => ({
    direction: !isStarted
      ? ('neutral' as const)
      : favIfUnfinished
        ? ('favorable' as const)
        : ('unfavorable' as const),
    strength: isStarted ? strength : 0,
    finishedOutcome: finished ? (won ? ('won' as const) : ('lost' as const)) : null,
  });

  // 1. Over / Under goals (e.g. Over 2.5, Under 2.5, Goals Over/Under)
  const ouMatch = pick.match(/(over|under)\s*(\d+(?:\.\d+)?)/i);
  if (ouMatch) {
    const dir = ouMatch[1].toLowerCase();
    const line = Number.parseFloat(ouMatch[2]);
    if (dir === 'over') {
      const won = total > line;
      if (won) return finish(true, true, 0.92);
      const deficit = line - total;
      const fav = deficit <= 1 && playMin < 35;
      return finish(false, fav ? true : false, Math.min(1, 0.4 + progress * 0.55));
    } else {
      const won = total < line;
      if (!won) return finish(false, false, 0.95);
      return finish(true, playMin >= 15, Math.min(1, 0.35 + progress * 0.6));
    }
  }

  // 2. Both Teams to Score (GG / NG)
  if (market.includes('both teams') || market.includes('gg') || market.includes('btts')) {
    const pickYes = pick === 'yes' || pick === 'gg' || pick.startsWith('yes');
    const bothScored = h > 0 && a > 0;
    if (pickYes) {
      if (bothScored) return finish(true, true, 0.95);
      const oneScored = h > 0 || a > 0;
      const fav = oneScored && playMin < 55;
      return finish(false, fav, Math.min(1, 0.3 + progress * 0.65));
    } else {
      if (bothScored) return finish(false, false, 0.98);
      return finish(true, playMin >= 20, Math.min(1, 0.3 + progress * 0.6));
    }
  }

  // 3. Double Chance
  if (market.includes('double chance')) {
    if (pick === '1x' || pick.includes('home or draw') || pick.includes(`${homeLower} or draw`)) {
      return finish(h >= a, h >= a, h > a ? 0.85 : 0.45 + progress * 0.3);
    }
    if (pick === 'x2' || pick.includes('draw or away') || pick.includes(`draw or ${awayLower}`)) {
      return finish(a >= h, a >= h, a > h ? 0.85 : 0.45 + progress * 0.3);
    }
    if (pick === '12' || pick.includes('home or away') || pick.includes('no draw')) {
      return finish(h !== a, h !== a, Math.min(1, 0.5 + Math.abs(h - a) * 0.25));
    }
  }

  // 4. Correct Score (e.g. "2:1" or "2-1")
  const csMatch = pick.match(/^(\d+)\s*[:\-]\s*(\d+)$/);
  if (csMatch && market.includes('correct score')) {
    const expH = Number.parseInt(csMatch[1], 10);
    const expA = Number.parseInt(csMatch[2], 10);
    const exact = h === expH && a === expA;
    if (h > expH || a > expA) {
      return finish(false, false, 0.95);
    }
    return finish(exact, exact, exact ? 0.85 : 0.4 + progress * 0.4);
  }

  // 5. Odd / Even total goals
  if (market.includes('odd/even') || market.includes('odd / even')) {
    const isOdd = total % 2 === 1;
    const pickOdd = pick.includes('odd');
    return finish(pickOdd ? isOdd : !isOdd, pickOdd ? isOdd : !isOdd, 0.45 + progress * 0.35);
  }

  // 6. Draw No Bet
  if (market.includes('draw no bet') || market.includes('dnb')) {
    const pickHome = pick === '1' || pick === 'home' || pick.includes(homeLower);
    const pickAway = pick === '2' || pick === 'away' || pick.includes(awayLower);
    if (h === a) {
      return {
        direction: 'neutral',
        strength: 0.2,
        finishedOutcome: finished ? 'won' : null,
      };
    }
    if (pickHome) return finish(h > a, h > a, Math.min(1, 0.5 + Math.abs(h - a) * 0.25));
    if (pickAway) return finish(a > h, a > h, Math.min(1, 0.5 + Math.abs(a - h) * 0.25));
  }

  // 7. Standard 1X2 / Winner / Home-Draw-Away
  const isHomePick =
    pick === '1' ||
    pick === 'home' ||
    pick === homeLower ||
    (homeLower.length > 2 && pick.includes(homeLower));
  const isAwayPick =
    pick === '2' ||
    pick === 'away' ||
    pick === awayLower ||
    (awayLower.length > 2 && pick.includes(awayLower));
  const isDrawPick = pick === 'x' || pick === 'draw';

  if (isHomePick) {
    if (!isStarted) return { direction: 'neutral', strength: 0, finishedOutcome: null };
    if (h > a) {
      return finish(true, true, Math.min(1, 0.55 + (h - a) * 0.2 + progress * 0.25));
    }
    if (h < a) {
      return finish(false, false, Math.min(1, 0.6 + (a - h) * 0.2 + progress * 0.2));
    }
    // Draw while backing Home: neutral early, slightly unfavorable after 45'
    return {
      direction: playMin >= 45 ? 'unfavorable' : 'neutral',
      strength: playMin >= 45 ? 0.35 + progress * 0.25 : 0.15,
      finishedOutcome: finished ? 'lost' : null,
    };
  }

  if (isAwayPick) {
    if (!isStarted) return { direction: 'neutral', strength: 0, finishedOutcome: null };
    if (a > h) {
      return finish(true, true, Math.min(1, 0.55 + (a - h) * 0.2 + progress * 0.25));
    }
    if (a < h) {
      return finish(false, false, Math.min(1, 0.6 + (h - a) * 0.2 + progress * 0.2));
    }
    return {
      direction: playMin >= 45 ? 'unfavorable' : 'neutral',
      strength: playMin >= 45 ? 0.35 + progress * 0.25 : 0.15,
      finishedOutcome: finished ? 'lost' : null,
    };
  }

  if (isDrawPick) {
    if (!isStarted) return { direction: 'neutral', strength: 0, finishedOutcome: null };
    if (h === a) {
      return finish(true, true, Math.min(1, 0.4 + progress * 0.55));
    }
    return finish(false, false, Math.min(1, 0.55 + Math.abs(h - a) * 0.22 + progress * 0.2));
  }

  // Fallback for other custom markets
  const diff = Math.abs(h - a);
  if (!isStarted) return { direction: 'neutral', strength: 0, finishedOutcome: null };
  if (diff > 0) {
    return finish(h >= a, h >= a, 0.45);
  }
  return { direction: 'neutral', strength: 0.2, finishedOutcome: finished ? 'won' : null };
}

export function computeLiveAccessibleOdds(
  sel: BetSelection,
  match?: MatchEvent
): {
  liveOdds: number;
  trend: 'up' | 'down' | 'flat';
  direction: SelectionDirection;
} {
  const { direction, strength } = evaluateSelectionState(sel, match);
  if (!match || (!match.isLive && match.status !== 'ht' && match.status !== 'paused' && match.status !== 'finished')) {
    return { liveOdds: sel.odds, trend: 'flat', direction: 'neutral' };
  }

  if (direction === 'favorable') {
    // Score is going the user's staked way -> odds DECREASE smoothly toward ~1.05
    const reductionFactor = 0.22 + strength * 0.58; // up to 80% reduction of excess above 1.03
    const reduced = 1.03 + (sel.odds - 1.03) * (1 - reductionFactor);
    const liveOdds = Math.max(1.03, Number(Math.min(sel.odds - 0.02, reduced).toFixed(2)));
    return {
      liveOdds,
      trend: liveOdds < sel.odds ? 'down' : 'flat',
      direction,
    };
  }

  if (direction === 'unfavorable') {
    // Score is NOT going the user's staked way -> odds INCREASE dynamically
    const growthMultiplier = 1.25 + strength * 1.45;
    const increased = Number(Math.min(99, Math.max(sel.odds + 0.15, sel.odds * growthMultiplier)).toFixed(2));
    return {
      liveOdds: increased,
      trend: 'up',
      direction,
    };
  }

  return { liveOdds: sel.odds, trend: 'flat', direction: 'neutral' };
}

export function evaluateTicketCashoutAndLock(
  ticket: BetTicket,
  matches: MatchEvent[]
): {
  cashoutOffer: number;
  cashoutLocked: boolean;
  cashoutLockReason?: string;
} {
  if (ticket.status !== 'open') {
    return {
      cashoutOffer: ticket.settledPayout ?? ticket.cashoutOffer,
      cashoutLocked: true,
    };
  }

  let anyLockedAt60 = false;
  let maxActivePlayMinute = 0;
  let anyStarted = false;
  let favorableCount = 0;
  let unfavorableCount = 0;
  let totalStrengthFav = 0;
  let totalStrengthUnfav = 0;

  for (const sel of ticket.selections) {
    const match = matches.find((m) => m.id === sel.matchId);
    const playMin = parseMatchMinuteNumeric(match);
    const isStarted =
      Boolean(match) &&
      (match!.isLive ||
        match!.status === 'live' ||
        match!.status === 'ht' ||
        match!.status === 'paused' ||
        match!.status === 'finished');

    if (isStarted) {
      anyStarted = true;
      maxActivePlayMinute = Math.max(maxActivePlayMinute, playMin);
    }

    // Lock Cashout automatically when any match reaches 60 mins and hasn't finished yet
    if (match && match.status !== 'finished' && isStarted && playMin >= 60) {
      anyLockedAt60 = true;
    }

    const evalRes = evaluateSelectionState(sel, match);
    if (evalRes.direction === 'favorable') {
      favorableCount += 1;
      totalStrengthFav += evalRes.strength;
    } else if (evalRes.direction === 'unfavorable') {
      unfavorableCount += 1;
      totalStrengthUnfav += evalRes.strength;
    }
  }

  if (anyLockedAt60) {
    return {
      cashoutOffer: 0,
      cashoutLocked: true,
      cashoutLockReason: "Cashout Unavailable (Locked from 60' until match ends)",
    };
  }

  if (!anyStarted) {
    return {
      cashoutOffer: Number((ticket.stake * 0.92).toFixed(2)),
      cashoutLocked: false,
    };
  }

  const timeProgressBefore60 = Math.min(1, Math.max(0.02, maxActivePlayMinute / 59));
  const netProfitRoom = Math.max(ticket.stake * 0.15, ticket.potentialPayout - ticket.stake);

  if (unfavorableCount > 0) {
    const avgUnfav = totalStrengthUnfav / unfavorableCount;
    const ratio = Math.max(0.22, 0.72 - avgUnfav * 0.42);
    return {
      cashoutOffer: Number((ticket.stake * ratio).toFixed(2)),
      cashoutLocked: false,
    };
  }

  if (favorableCount > 0) {
    const avgFav = totalStrengthFav / favorableCount;
    // Grow gradually little by little as the match progresses in the staked direction
    const growthShare = Math.min(0.72, 0.08 + timeProgressBefore60 * 0.44 + avgFav * 0.18);
    const offer = Math.min(
      ticket.potentialPayout * 0.88,
      ticket.stake + netProfitRoom * growthShare
    );
    return {
      cashoutOffer: Number(Math.max(ticket.stake * 1.02, offer).toFixed(2)),
      cashoutLocked: false,
    };
  }

  // Neutral / early 0-0
  const neutralRatio = Math.max(0.84, Math.min(0.98, 0.92 - timeProgressBefore60 * 0.05));
  return {
    cashoutOffer: Number((ticket.stake * neutralRatio).toFixed(2)),
    cashoutLocked: false,
  };
}

export function evaluateTicketAutoSettlement(
  ticket: BetTicket,
  matches: MatchEvent[]
): 'open' | 'won' | 'lost' {
  if (ticket.status !== 'open' || ticket.selections.length === 0) {
    return ticket.status === 'won' ? 'won' : ticket.status === 'lost' ? 'lost' : 'open';
  }

  let allMatchedFinished = true;
  let allWon = true;
  let anyLost = false;

  for (const sel of ticket.selections) {
    const match = matches.find((m) => m.id === sel.matchId);
    if (!match || match.status !== 'finished') {
      allMatchedFinished = false;
      allWon = false;
      continue;
    }

    const res = evaluateSelectionState(sel, match);
    if (res.finishedOutcome === 'lost') {
      anyLost = true;
      allWon = false;
    } else if (res.finishedOutcome !== 'won') {
      allWon = false;
    }
  }

  if (ticket.mode === 'multi' && anyLost) {
    return 'lost';
  }

  if (allMatchedFinished) {
    return allWon && !anyLost ? 'won' : 'lost';
  }

  return 'open';
}
