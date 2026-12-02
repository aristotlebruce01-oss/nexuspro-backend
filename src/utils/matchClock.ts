import type { MatchEvent, MatchPhase, ScheduledGoal } from '../types/betting.ts';

const MS_PER_MINUTE = 60_000;
const FIRST_HALF_REGULAR_MINS = 45;
const FIRST_HALF_EXTRA_MINS = 3;
const HALF_TIME_BREAK_MINS = 15;
const SECOND_HALF_REGULAR_MINS = 45;

function pickSecondHalfExtra(): number {
  return Math.random() < 0.5 ? 4 : 5;
}

const VERIFY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function stampMatchUpdate(match: MatchEvent, now = Date.now()): MatchEvent {
  const prevUpdatedAt = typeof match.updatedAt === 'number' ? match.updatedAt : 0;
  const prevRevision = typeof match.revision === 'number' ? match.revision : 0;
  return {
    ...match,
    updatedAt: Math.max(now, prevUpdatedAt + 1),
    revision: prevRevision + 1,
  };
}

export function getMatchPhaseRank(match: MatchEvent): number {
  if (match.status === 'finished' || match.matchPhase === 'finished') return 4;
  if (match.matchPhase === 'second_half') return 3;
  if (match.status === 'ht' || match.matchPhase === 'ht' || match.minute?.trim().toUpperCase() === 'HT') {
    return 2;
  }
  if (match.isLive || match.status === 'live' || match.status === 'paused' || match.matchPhase === 'first_half') {
    return 1;
  }
  return 0;
}

export function isIncomingMatchNewer(incoming: MatchEvent, current: MatchEvent): boolean {
  const incRev = typeof incoming.revision === 'number' ? incoming.revision : -1;
  const curRev = typeof current.revision === 'number' ? current.revision : -1;
  if (incRev !== curRev && (incRev >= 0 || curRev >= 0)) {
    return incRev > curRev;
  }
  const incUpdated = typeof incoming.updatedAt === 'number' ? incoming.updatedAt : 0;
  const curUpdated = typeof current.updatedAt === 'number' ? current.updatedAt : 0;
  if (incUpdated !== curUpdated) {
    return incUpdated > curUpdated;
  }
  return true;
}

export function generateMatchVerifyCode(match: MatchEvent): string {
  const seedInput = `${match.id}:${match.homeTeam}:${match.awayTeam}:${match.targetHomeScore ?? 0}:${match.targetAwayScore ?? 0}`;
  let h1 = 2166136261;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seedInput.length; i += 1) {
    const ch = seedInput.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 16777619);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 2246822519);
  }
  let code = '';
  let state = (h1 ^ h2) >>> 0;
  for (let i = 0; i < 6; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    code += VERIFY_ALPHABET[state % VERIFY_ALPHABET.length];
  }
  return `NX-${code}`;
}

export function isExactAdminTargetScore(match: MatchEvent): boolean {
  if (typeof match.targetHomeScore !== 'number' || typeof match.targetAwayScore !== 'number') {
    return false;
  }
  return (
    (match.homeScore ?? 0) === match.targetHomeScore &&
    (match.awayScore ?? 0) === match.targetAwayScore
  );
}

export function applyVerificationResult(match: MatchEvent, now = Date.now()): MatchEvent {
  if (match.status !== 'finished') return match;
  if (!isExactAdminTargetScore(match)) {
    return {
      ...match,
      verifiedWin: false,
    };
  }
  return {
    ...match,
    verifiedWin: true,
    verifyCode: match.verifyCode || generateMatchVerifyCode(match),
    verifiedAt: match.verifiedAt || new Date(now).toISOString(),
  };
}

/**
 * Distributes planned goals naturally across the full match duration (e.g. 94-95+ mins)
 * without ever rushing them early.
 */
export function buildScheduledGoals(
  targetHome: number,
  targetAway: number,
  firstHalfExtra = FIRST_HALF_EXTRA_MINS,
  secondHalfExtra = 4,
  minPlayMinute = 4
): ScheduledGoal[] {
  const h = Math.max(0, Math.floor(targetHome));
  const a = Math.max(0, Math.floor(targetAway));
  const totalGoals = h + a;
  if (totalGoals === 0) return [];

  const totalPlayMins =
    FIRST_HALF_REGULAR_MINS + firstHalfExtra + SECOND_HALF_REGULAR_MINS + secondHalfExtra;
  const startMin = Math.min(Math.max(2, minPlayMinute), totalPlayMins - 1);
  const endMin = totalPlayMins - 1;
  const span = Math.max(1, endMin - startMin + 1);

  const teams: Array<'home' | 'away'> = [
    ...Array.from({ length: h }, () => 'home' as const),
    ...Array.from({ length: a }, () => 'away' as const),
  ];

  // Shuffle goal order naturally (Fisher-Yates)
  for (let i = teams.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = teams[i];
    teams[i] = teams[j];
    teams[j] = tmp;
  }

  const goals: ScheduledGoal[] = [];
  let prevMinute = startMin - 1;

  for (let i = 0; i < totalGoals; i += 1) {
    const segStart = startMin + Math.floor((i * span) / totalGoals);
    const segEnd = startMin + Math.floor(((i + 1) * span) / totalGoals) - 1;
    const boundedStart = Math.max(prevMinute + 1, segStart);
    const boundedEnd = Math.max(boundedStart, Math.min(endMin, segEnd));
    // Place goal between 25% and 80% inside its segment so goals feel organic and never clustered
    const offset = Math.floor((0.25 + Math.random() * 0.55) * (boundedEnd - boundedStart));
    const chosenMinute = Math.min(endMin, boundedStart + offset);
    prevMinute = chosenMinute;

    goals.push({
      id: `sg-${i}-${chosenMinute}`,
      playMinute: chosenMinute,
      team: teams[i],
      scored: false,
    });
  }

  return goals;
}

function getCurrentPlayMinute(match: MatchEvent, now = Date.now()): number {
  const firstExtra = match.firstHalfExtra ?? FIRST_HALF_EXTRA_MINS;
  const secondExtra = match.secondHalfExtra ?? 4;
  const firstHalfTotal = FIRST_HALF_REGULAR_MINS + firstExtra;
  const totalMatchPlay = firstHalfTotal + SECOND_HALF_REGULAR_MINS + secondExtra;

  if (match.status === 'finished' || match.matchPhase === 'finished') {
    return totalMatchPlay;
  }
  if (match.status === 'ht' || match.matchPhase === 'ht') {
    return firstHalfTotal;
  }
  if (match.matchPhase === 'second_half' && match.secondHalfStartedAt) {
    const secondElapsed = Math.max(
      0,
      Math.floor((now - match.secondHalfStartedAt) / MS_PER_MINUTE)
    );
    return Math.min(totalMatchPlay, firstHalfTotal + 1 + secondElapsed);
  }
  if (match.matchPhase === 'first_half' && match.liveStartedAt) {
    const firstElapsed = Math.max(0, Math.floor((now - match.liveStartedAt) / MS_PER_MINUTE));
    return Math.min(firstHalfTotal, firstElapsed + 1);
  }
  return 0;
}

function applyDueScheduledGoals(
  match: MatchEvent,
  currentPlayMinute: number
): { match: MatchEvent; changed: boolean } {
  if (!Array.isArray(match.scheduledGoals) || match.scheduledGoals.length === 0) {
    return { match, changed: false };
  }

  let homeDelta = 0;
  let awayDelta = 0;
  let anyScored = false;

  const updatedGoals = match.scheduledGoals.map((goal) => {
    if (!goal.scored && goal.playMinute <= currentPlayMinute) {
      anyScored = true;
      if (goal.team === 'home') homeDelta += 1;
      else awayDelta += 1;
      return { ...goal, scored: true };
    }
    return goal;
  });

  if (!anyScored) {
    return { match, changed: false };
  }

  return {
    match: {
      ...match,
      homeScore: (match.homeScore ?? 0) + homeDelta,
      awayScore: (match.awayScore ?? 0) + awayDelta,
      scheduledGoals: updatedGoals,
    },
    changed: true,
  };
}

function parseMinuteString(minute?: string): { phase: MatchPhase; minuteValue: number } | null {
  if (!minute) return null;
  const trimmed = minute.trim().toUpperCase();
  if (trimmed === 'HT' || trimmed === 'HALF' || trimmed === 'HALF TIME' || trimmed === 'HALFTIME') {
    return { phase: 'ht', minuteValue: 45 };
  }
  if (trimmed === 'FT' || trimmed === 'FULL TIME' || trimmed === 'FULLTIME') {
    return { phase: 'finished', minuteValue: 90 };
  }

  const plusMatch = trimmed.match(/^(\d+)\s*\+\s*(\d+)\s*(?:'|M|MIN|MINS)?$/);
  if (plusMatch) {
    const base = Number.parseInt(plusMatch[1], 10);
    const extra = Number.parseInt(plusMatch[2], 10);
    if (base <= 45) {
      return { phase: 'first_half', minuteValue: 45 + Math.max(1, extra) };
    }
    return { phase: 'second_half', minuteValue: 90 + Math.max(1, extra) };
  }

  const plainMatch = trimmed.match(/^(\d+)\s*(?:'|M|MIN|MINS)?$/);
  if (plainMatch) {
    const val = Number.parseInt(plainMatch[1], 10);
    if (val <= 45) return { phase: 'first_half', minuteValue: Math.max(1, val) };
    return { phase: 'second_half', minuteValue: val };
  }

  return null;
}

export function startMatchLive(match: MatchEvent, now = Date.now()): MatchEvent {
  const firstHalfExtra = match.firstHalfExtra ?? FIRST_HALF_EXTRA_MINS;
  const secondHalfExtra = match.secondHalfExtra ?? pickSecondHalfExtra();
  const parsedExisting = parseMinuteString(match.minute);

  // Resuming from Pause (preserve score, minute, and phase even if pausedAt was absent)
  if (match.status === 'paused') {
    const pausedDuration = match.pausedAt ? Math.max(0, now - match.pausedAt) : 0;
    if (
      match.matchPhase === 'second_half' ||
      parsedExisting?.phase === 'second_half'
    ) {
      const inferredSecondElapsed =
        parsedExisting?.phase === 'second_half' ? Math.max(0, parsedExisting.minuteValue - 46) : 0;
      const baseStart =
        match.secondHalfStartedAt ?? now - inferredSecondElapsed * MS_PER_MINUTE;
      return stampMatchUpdate(
        {
          ...match,
          isLive: true,
          status: 'live',
          matchPhase: 'second_half',
          secondHalfStartedAt: baseStart + pausedDuration,
          pausedAt: undefined,
          firstHalfExtra,
          secondHalfExtra,
          kickoffLabel: 'Live',
        },
        now
      );
    }
    if (match.matchPhase === 'ht' || parsedExisting?.phase === 'ht') {
      return stampMatchUpdate(
        {
          ...match,
          isLive: true,
          status: 'ht',
          matchPhase: 'ht',
          htStartedAt: (match.htStartedAt ?? match.pausedAt ?? now) + pausedDuration,
          secondHalfStartedAt: undefined,
          pausedAt: undefined,
          minute: 'HT',
          firstHalfExtra,
          secondHalfExtra,
          kickoffLabel: 'Live',
        },
        now
      );
    }
    const inferredFirstElapsed =
      parsedExisting?.phase === 'first_half' ? Math.max(0, parsedExisting.minuteValue - 1) : 0;
    const baseFirstStart =
      match.liveStartedAt ?? now - inferredFirstElapsed * MS_PER_MINUTE;
    return stampMatchUpdate(
      {
        ...match,
        isLive: true,
        status: 'live',
        matchPhase: 'first_half',
        liveStartedAt: baseFirstStart + pausedDuration,
        pausedAt: undefined,
        firstHalfExtra,
        secondHalfExtra,
        kickoffLabel: 'Live',
      },
      now
    );
  }

  // Manually starting 2nd half early while in Half Time
  if (match.status === 'ht' || match.matchPhase === 'ht' || parsedExisting?.phase === 'ht') {
    return stampMatchUpdate(
      {
        ...match,
        isLive: true,
        status: 'live',
        matchPhase: 'second_half',
        secondHalfStartedAt: now,
        htStartedAt: match.htStartedAt ?? now,
        pausedAt: undefined,
        minute: "46'",
        homeScore: match.homeScore ?? 0,
        awayScore: match.awayScore ?? 0,
        firstHalfExtra,
        secondHalfExtra,
        kickoffLabel: 'Live',
      },
      now
    );
  }

  // If match is already actively live (or finished), keep current clock and score intact
  if (match.status === 'finished' || match.matchPhase === 'finished') {
    return match;
  }

  if (
    (match.status === 'live' && match.isLive) ||
    match.matchPhase === 'first_half' ||
    match.matchPhase === 'second_half'
  ) {
    const inferredSecond =
      match.matchPhase === 'second_half' || parsedExisting?.phase === 'second_half';
    if (inferredSecond) {
      const inferredSecondElapsed =
        parsedExisting?.phase === 'second_half' ? Math.max(0, parsedExisting.minuteValue - 46) : 0;
      return stampMatchUpdate(
        {
          ...match,
          isLive: true,
          status: 'live',
          matchPhase: 'second_half',
          secondHalfStartedAt:
            match.secondHalfStartedAt ?? now - inferredSecondElapsed * MS_PER_MINUTE,
          firstHalfExtra,
          secondHalfExtra,
          kickoffLabel: 'Live',
        },
        now
      );
    }
    const inferredFirstElapsed =
      parsedExisting?.phase === 'first_half' ? Math.max(0, parsedExisting.minuteValue - 1) : 0;
    return stampMatchUpdate(
      {
        ...match,
        isLive: true,
        status: 'live',
        matchPhase: 'first_half',
        liveStartedAt: match.liveStartedAt ?? now - inferredFirstElapsed * MS_PER_MINUTE,
        firstHalfExtra,
        secondHalfExtra,
        kickoffLabel: 'Live',
      },
      now
    );
  }

  // Starting fresh from pre-match: start at 0 : 0 and schedule any planned goals across full 94-95 mins
  const plannedHome = Math.max(0, match.targetHomeScore ?? 0);
  const plannedAway = Math.max(0, match.targetAwayScore ?? 0);
  const scheduledGoals =
    plannedHome + plannedAway > 0
      ? buildScheduledGoals(plannedHome, plannedAway, firstHalfExtra, secondHalfExtra, 4)
      : [];

  return stampMatchUpdate(
    {
      ...match,
      isLive: true,
      status: 'live',
      matchPhase: 'first_half',
      liveStartedAt: now,
      htStartedAt: undefined,
      secondHalfStartedAt: undefined,
      pausedAt: undefined,
      firstHalfExtra,
      secondHalfExtra,
      scheduledGoals,
      verifyCode: undefined,
      verifiedWin: undefined,
      verifiedAt: undefined,
      minute: "1'",
      homeScore: 0,
      awayScore: 0,
      kickoffLabel: 'Live',
    },
    now
  );
}

export function syncTargetScoresOnMatch(match: MatchEvent, now = Date.now()): MatchEvent {
  const firstExtra = match.firstHalfExtra ?? FIRST_HALF_EXTRA_MINS;
  const secondExtra = match.secondHalfExtra ?? pickSecondHalfExtra();
  const currentHome = match.homeScore ?? 0;
  const currentAway = match.awayScore ?? 0;
  const targetHome = Math.max(currentHome, match.targetHomeScore ?? 0);
  const targetAway = Math.max(currentAway, match.targetAwayScore ?? 0);

  if (match.status === 'open' || match.matchPhase === 'pre' || !match.matchPhase) {
    return {
      ...match,
      targetHomeScore: match.targetHomeScore ?? 0,
      targetAwayScore: match.targetAwayScore ?? 0,
      scheduledGoals: undefined,
    };
  }

  if (match.status === 'finished') {
    return match;
  }

  const playMin = Math.max(4, getCurrentPlayMinute(match, now) + 1);
  const existingScored = (match.scheduledGoals ?? []).filter((g) => g.scored);
  const remainingHome = Math.max(0, targetHome - currentHome);
  const remainingAway = Math.max(0, targetAway - currentAway);
  const newGoals = buildScheduledGoals(remainingHome, remainingAway, firstExtra, secondExtra, playMin);

  return {
    ...match,
    firstHalfExtra: firstExtra,
    secondHalfExtra: secondExtra,
    scheduledGoals: [...existingScored, ...newGoals],
  };
}

export function haltMatchHalfTime(match: MatchEvent, now = Date.now()): MatchEvent {
  return stampMatchUpdate(
    {
      ...match,
      isLive: true,
      status: 'ht',
      matchPhase: 'ht',
      htStartedAt: now,
      secondHalfStartedAt: undefined,
      pausedAt: undefined,
      minute: 'HT',
      homeScore: match.homeScore ?? 0,
      awayScore: match.awayScore ?? 0,
      firstHalfExtra: match.firstHalfExtra ?? FIRST_HALF_EXTRA_MINS,
      secondHalfExtra: match.secondHalfExtra ?? pickSecondHalfExtra(),
      kickoffLabel: 'Live',
    },
    now
  );
}

export function pauseMatch(match: MatchEvent, now = Date.now()): MatchEvent {
  if (match.status === 'paused' || match.status === 'finished') return match;
  return stampMatchUpdate(
    {
      ...match,
      isLive: false,
      status: 'paused',
      pausedAt: now,
    },
    now
  );
}

export function finishMatch(match: MatchEvent, now = Date.now()): MatchEvent {
  const firstExtra = match.firstHalfExtra ?? FIRST_HALF_EXTRA_MINS;
  const secondExtra = match.secondHalfExtra ?? 4;
  const totalMatchPlay =
    FIRST_HALF_REGULAR_MINS + firstExtra + SECOND_HALF_REGULAR_MINS + secondExtra;
  const { match: withGoals } = applyDueScheduledGoals(match, totalMatchPlay);

  return stampMatchUpdate(
    applyVerificationResult(
      {
        ...withGoals,
        isLive: false,
        status: 'finished',
        matchPhase: 'finished',
        pausedAt: undefined,
        minute: 'FT',
      },
      now
    ),
    now
  );
}

export function applyManualScoreAndMinute(
  match: MatchEvent,
  homeScore: number,
  awayScore: number,
  minuteInput?: string,
  now = Date.now()
): MatchEvent {
  const cleanMinute = minuteInput?.trim();
  const base: MatchEvent = {
    ...match,
    homeScore: Math.max(0, homeScore),
    awayScore: Math.max(0, awayScore),
  };

  if (!cleanMinute) {
    return stampMatchUpdate(syncTargetScoresOnMatch(base, now), now);
  }

  const parsed = parseMinuteString(cleanMinute);
  if (!parsed) {
    return stampMatchUpdate(syncTargetScoresOnMatch(base, now), now);
  }

  const firstExtra = base.firstHalfExtra ?? FIRST_HALF_EXTRA_MINS;
  const secondExtra = base.secondHalfExtra ?? pickSecondHalfExtra();

  if (parsed.phase === 'ht') {
    return haltMatchHalfTime(syncTargetScoresOnMatch({ ...base, status: 'ht', matchPhase: 'ht' }, now), now);
  }

  if (parsed.phase === 'finished') {
    return finishMatch(base, now);
  }

  if (parsed.phase === 'first_half') {
    const elapsedMins = Math.max(0, parsed.minuteValue - 1);
    const updated: MatchEvent = {
      ...base,
      isLive: true,
      status: 'live',
      matchPhase: 'first_half',
      liveStartedAt: now - elapsedMins * MS_PER_MINUTE,
      htStartedAt: undefined,
      secondHalfStartedAt: undefined,
      pausedAt: undefined,
      firstHalfExtra: firstExtra,
      secondHalfExtra: secondExtra,
      minute: parsed.minuteValue > 45 ? `45+${parsed.minuteValue - 45}'` : `${parsed.minuteValue}'`,
      kickoffLabel: 'Live',
    };
    return stampMatchUpdate(syncTargetScoresOnMatch(updated, now), now);
  }

  // Second half (46' to 90+extra')
  const secondElapsedMins = Math.max(0, parsed.minuteValue - 46);
  const updated: MatchEvent = {
    ...base,
    isLive: true,
    status: 'live',
    matchPhase: 'second_half',
    htStartedAt:
      base.htStartedAt ??
      now - (HALF_TIME_BREAK_MINS + secondElapsedMins) * MS_PER_MINUTE,
    secondHalfStartedAt: now - secondElapsedMins * MS_PER_MINUTE,
    pausedAt: undefined,
    firstHalfExtra: firstExtra,
    secondHalfExtra: secondExtra,
    minute: parsed.minuteValue > 90 ? `90+${parsed.minuteValue - 90}'` : `${parsed.minuteValue}'`,
    kickoffLabel: 'Live',
  };
  return stampMatchUpdate(syncTargetScoresOnMatch(updated, now), now);
}

export function advanceMatchClock(
  match: MatchEvent,
  now = Date.now()
): { match: MatchEvent; changed: boolean } {
  if (match.status === 'paused' || match.status === 'finished') {
    return { match, changed: false };
  }

  const parsedMinute = parseMinuteString(match.minute);
  const phase: MatchPhase =
    match.status === 'ht' ||
    match.matchPhase === 'ht' ||
    match.minute?.trim().toUpperCase() === 'HT'
      ? 'ht'
      : match.matchPhase === 'second_half' || parsedMinute?.phase === 'second_half'
        ? 'second_half'
        : match.matchPhase === 'first_half' || match.isLive || match.status === 'live'
          ? 'first_half'
          : 'pre';

  if (phase === 'pre' && !match.isLive) {
    return { match, changed: false };
  }

  const firstExtra = match.firstHalfExtra ?? FIRST_HALF_EXTRA_MINS;
  const secondExtra = match.secondHalfExtra ?? 4;
  const totalFirstHalfMins = FIRST_HALF_REGULAR_MINS + firstExtra;

  // First Half: 1' -> 45' -> 45+1' .. 45+3' -> auto halt at HT
  if (phase === 'first_half') {
    const inferredElapsed =
      parsedMinute?.phase === 'first_half' ? Math.max(0, parsedMinute.minuteValue - 1) : 0;
    const liveStartedAt = Math.min(
      now,
      match.liveStartedAt ?? now - inferredElapsed * MS_PER_MINUTE
    );
    const elapsedMins = Math.max(inferredElapsed, Math.floor((now - liveStartedAt) / MS_PER_MINUTE));

    if (elapsedMins >= totalFirstHalfMins) {
      const htAt = Math.min(now, liveStartedAt + totalFirstHalfMins * MS_PER_MINUTE);
      const { match: withHalfGoals } = applyDueScheduledGoals(match, totalFirstHalfMins);
      const htElapsedMs = now - htAt;

      if (htElapsedMs >= HALF_TIME_BREAK_MINS * MS_PER_MINUTE) {
        const secondStart = htAt + HALF_TIME_BREAK_MINS * MS_PER_MINUTE;
        return advanceMatchClock(
          stampMatchUpdate(
            {
              ...withHalfGoals,
              isLive: true,
              status: 'live',
              matchPhase: 'second_half',
              liveStartedAt,
              htStartedAt: htAt,
              secondHalfStartedAt: secondStart,
              firstHalfExtra: firstExtra,
              secondHalfExtra: secondExtra,
              minute: "46'",
              kickoffLabel: 'Live',
            },
            now
          ),
          now
        );
      }

      return {
        match: stampMatchUpdate(
          {
            ...withHalfGoals,
            isLive: true,
            status: 'ht',
            matchPhase: 'ht',
            liveStartedAt,
            htStartedAt: htAt,
            secondHalfStartedAt: undefined,
            firstHalfExtra: firstExtra,
            secondHalfExtra: secondExtra,
            minute: 'HT',
            kickoffLabel: 'Live',
          },
          now
        ),
        changed: true,
      };
    }

    const playMin = elapsedMins + 1;
    const { match: withGoals, changed: goalScored } = applyDueScheduledGoals(match, playMin);
    const nextMinute =
      elapsedMins < FIRST_HALF_REGULAR_MINS
        ? `${elapsedMins + 1}'`
        : `45+${elapsedMins - FIRST_HALF_REGULAR_MINS + 1}'`;

    if (
      goalScored ||
      withGoals.minute !== nextMinute ||
      withGoals.liveStartedAt !== liveStartedAt ||
      withGoals.matchPhase !== 'first_half' ||
      withGoals.status !== 'live'
    ) {
      return {
        match: stampMatchUpdate(
          {
            ...withGoals,
            isLive: true,
            status: 'live',
            matchPhase: 'first_half',
            liveStartedAt,
            firstHalfExtra: firstExtra,
            secondHalfExtra: secondExtra,
            minute: nextMinute,
            kickoffLabel: 'Live',
          },
          now
        ),
        changed: true,
      };
    }
    return { match, changed: false };
  }

  // Half Time: halts for 15 real minutes, then automatically resumes at 46'
  if (phase === 'ht') {
    const htStartedAt = Math.min(now, match.htStartedAt ?? now);
    const htElapsedMs = now - htStartedAt;
    if (htElapsedMs >= HALF_TIME_BREAK_MINS * MS_PER_MINUTE) {
      const secondStart = htStartedAt + HALF_TIME_BREAK_MINS * MS_PER_MINUTE;
      return advanceMatchClock(
        stampMatchUpdate(
          {
            ...match,
            isLive: true,
            status: 'live',
            matchPhase: 'second_half',
            htStartedAt,
            secondHalfStartedAt: secondStart,
            firstHalfExtra: firstExtra,
            secondHalfExtra: secondExtra,
            minute: "46'",
            kickoffLabel: 'Live',
          },
          now
        ),
        now
      );
    }

    if (
      match.minute !== 'HT' ||
      match.status !== 'ht' ||
      match.htStartedAt !== htStartedAt ||
      match.matchPhase !== 'ht' ||
      !match.isLive
    ) {
      return {
        match: stampMatchUpdate(
          {
            ...match,
            isLive: true,
            status: 'ht',
            matchPhase: 'ht',
            htStartedAt,
            secondHalfStartedAt: undefined,
            firstHalfExtra: firstExtra,
            secondHalfExtra: secondExtra,
            minute: 'HT',
            kickoffLabel: 'Live',
          },
          now
        ),
        changed: true,
      };
    }
    return { match, changed: false };
  }

  // Second Half: 46' -> 90' -> 90+1' .. 90+(4 or 5)' -> auto finish & clear from main screen
  if (phase === 'second_half') {
    const inferredSecondElapsed =
      parsedMinute?.phase === 'second_half' ? Math.max(0, parsedMinute.minuteValue - 46) : 0;
    const secondHalfStartedAt = Math.min(
      now,
      match.secondHalfStartedAt ?? now - inferredSecondElapsed * MS_PER_MINUTE
    );
    const secondElapsedMins = Math.max(
      inferredSecondElapsed,
      Math.floor((now - secondHalfStartedAt) / MS_PER_MINUTE)
    );
    const totalSecondHalfMins = SECOND_HALF_REGULAR_MINS + secondExtra;
    const totalMatchPlay = totalFirstHalfMins + totalSecondHalfMins;

    if (secondElapsedMins >= totalSecondHalfMins) {
      const { match: withFinalGoals } = applyDueScheduledGoals(match, totalMatchPlay);
      return {
        match: stampMatchUpdate(
          applyVerificationResult(
            {
              ...withFinalGoals,
              isLive: false,
              status: 'finished',
              matchPhase: 'finished',
              secondHalfStartedAt,
              firstHalfExtra: firstExtra,
              secondHalfExtra: secondExtra,
              minute: 'FT',
            },
            now
          ),
          now
        ),
        changed: true,
      };
    }

    const playMin = totalFirstHalfMins + 1 + secondElapsedMins;
    const { match: withGoals, changed: goalScored } = applyDueScheduledGoals(match, playMin);
    const nextMinute =
      secondElapsedMins < SECOND_HALF_REGULAR_MINS
        ? `${46 + secondElapsedMins}'`
        : `90+${secondElapsedMins - SECOND_HALF_REGULAR_MINS + 1}'`;

    if (
      goalScored ||
      withGoals.minute !== nextMinute ||
      withGoals.secondHalfStartedAt !== secondHalfStartedAt ||
      withGoals.secondHalfExtra !== secondExtra ||
      withGoals.matchPhase !== 'second_half' ||
      withGoals.status !== 'live'
    ) {
      return {
        match: stampMatchUpdate(
          {
            ...withGoals,
            isLive: true,
            status: 'live',
            matchPhase: 'second_half',
            secondHalfStartedAt,
            firstHalfExtra: firstExtra,
            secondHalfExtra: secondExtra,
            minute: nextMinute,
            kickoffLabel: 'Live',
          },
          now
        ),
        changed: true,
      };
    }
    return { match, changed: false };
  }

  return { match, changed: false };
}

export function advanceAllMatchClocks(
  matches: MatchEvent[],
  now = Date.now()
): { matches: MatchEvent[]; changed: boolean } {
  let anyChanged = false;
  const next = matches.map((m) => {
    const res = advanceMatchClock(m, now);
    if (res.changed) anyChanged = true;
    return res.match;
  });
  return { matches: next, changed: anyChanged };
}

export function getHalfTimeRemainingLabel(match: MatchEvent, now = Date.now()): string | null {
  if (match.status !== 'ht' || !match.htStartedAt) return null;
  const remainingMs = Math.max(0, match.htStartedAt + HALF_TIME_BREAK_MINS * MS_PER_MINUTE - now);
  const totalSecs = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}
