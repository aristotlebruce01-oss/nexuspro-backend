import type { MarketGroup, MatchEvent, SportId } from '../types/betting.ts';

function clampOdds(prob: number, margin = 0.935): number {
  const safeProb = Math.min(0.95, Math.max(0.012, prob));
  return Number(Math.max(1.04, Math.min(95, margin / safeProb)).toFixed(2));
}

function normalize1X2Probs(homeOdds: number, drawOdds: number, awayOdds: number) {
  const r1 = 1 / Math.max(1.05, homeOdds);
  const rx = 1 / Math.max(1.05, drawOdds);
  const r2 = 1 / Math.max(1.05, awayOdds);
  const sum = r1 + rx + r2;
  return {
    p1: r1 / sum,
    px: rx / sum,
    p2: r2 / sum,
  };
}

function normalize2WayProbs(homeOdds: number, awayOdds: number) {
  const r1 = 1 / Math.max(1.05, homeOdds);
  const r2 = 1 / Math.max(1.05, awayOdds);
  const sum = r1 + r2;
  return {
    p1: r1 / sum,
    p2: r2 / sum,
  };
}

function poissonPmf(lambda: number, k: number): number {
  let fact = 1;
  for (let i = 2; i <= k; i += 1) fact *= i;
  return (Math.exp(-lambda) * Math.pow(lambda, k)) / fact;
}

export function buildFootballSportyBetMarkets(
  homeTeam: string,
  awayTeam: string,
  homeOdds: number,
  drawOdds: number,
  awayOdds: number
): MarketGroup[] {
  const { p1, px, p2 } = normalize1X2Probs(homeOdds, drawOdds, awayOdds);

  // Derive realistic expected goals from match probabilities
  const totalExpGoals = 2.45 + Math.abs(p1 - p2) * 0.45 + (1 - px) * 0.15;
  const homeShare = Math.min(0.76, Math.max(0.24, 0.5 + (p1 - p2) * 0.45));
  const lamH = totalExpGoals * homeShare;
  const lamA = totalExpGoals * (1 - homeShare);

  const pH0 = poissonPmf(lamH, 0);
  const pH1 = poissonPmf(lamH, 1);
  const pH2 = poissonPmf(lamH, 2);
  const pH3plus = Math.max(0.01, 1 - pH0 - pH1 - pH2);

  const pA0 = poissonPmf(lamA, 0);
  const pA1 = poissonPmf(lamA, 1);
  const pA2 = poissonPmf(lamA, 2);
  const pA3plus = Math.max(0.01, 1 - pA0 - pA1 - pA2);

  const pGG = Math.min(0.78, Math.max(0.28, (1 - pH0) * (1 - pA0)));
  const pNG = 1 - pGG;

  // Total goals probabilities (Poisson sum)
  const pTotal = (k: number) => poissonPmf(totalExpGoals, k);
  const p0 = pTotal(0);
  const p1g = pTotal(1);
  const p2g = pTotal(2);
  const p3g = pTotal(3);
  const p4g = pTotal(4);
  const p5g = pTotal(5);
  const pOver05 = Math.max(0.75, 1 - p0);
  const pOver15 = Math.max(0.48, 1 - p0 - p1g);
  const pOver25 = Math.max(0.25, 1 - p0 - p1g - p2g);
  const pOver35 = Math.max(0.12, 1 - p0 - p1g - p2g - p3g);
  const pOver45 = Math.max(0.05, 1 - p0 - p1g - p2g - p3g - p4g);
  const pOver55 = Math.max(0.02, 1 - p0 - p1g - p2g - p3g - p4g - p5g);

  // DNB
  const dnbSum = p1 + p2;
  const pDnb1 = p1 / dnbSum;
  const pDnb2 = p2 / dnbSum;

  // 1st Half & 2nd Half approximations
  const pHtX = Math.min(0.48, px + 0.14);
  const pHt1 = (1 - pHtX) * (p1 / (p1 + p2));
  const pHt2 = (1 - pHtX) * (p2 / (p1 + p2));

  const p2hX = Math.min(0.42, px + 0.08);
  const p2h1 = (1 - p2hX) * (p1 / (p1 + p2));
  const p2h2 = (1 - p2hX) * (p2 / (p1 + p2));

  const halfLam = totalExpGoals * 0.44;
  const secondHalfLam = totalExpGoals * 0.56;
  const p1hOver05 = 1 - poissonPmf(halfLam, 0);
  const p1hOver15 = Math.max(0.14, 1 - poissonPmf(halfLam, 0) - poissonPmf(halfLam, 1));
  const p1hOver25 = Math.max(0.04, p1hOver15 * 0.35);

  const p2hOver05 = 1 - poissonPmf(secondHalfLam, 0);
  const p2hOver15 = Math.max(0.18, 1 - poissonPmf(secondHalfLam, 0) - poissonPmf(secondHalfLam, 1));
  const p2hOver25 = Math.max(0.06, p2hOver15 * 0.38);

  const p1hGG = (1 - poissonPmf(lamH * 0.44, 0)) * (1 - poissonPmf(lamA * 0.44, 0));
  const p2hGG = (1 - poissonPmf(lamH * 0.56, 0)) * (1 - poissonPmf(lamA * 0.56, 0));

  const markets: MarketGroup[] = [
    // MAIN MARKETS
    {
      id: 'double_chance',
      name: 'Double Chance',
      category: 'main',
      outcomes: [
        { id: '1x', label: '1X', shortLabel: '1X', odds: clampOdds(p1 + px, 0.94) },
        { id: '12', label: '12', shortLabel: '12', odds: clampOdds(p1 + p2, 0.94) },
        { id: 'x2', label: 'X2', shortLabel: 'X2', odds: clampOdds(px + p2, 0.94) },
      ],
    },
    {
      id: 'dnb',
      name: 'Draw No Bet',
      category: 'main',
      outcomes: [
        { id: 'dnb1', label: `${homeTeam} (DNB)`, shortLabel: '1', odds: clampOdds(pDnb1, 0.94) },
        { id: 'dnb2', label: `${awayTeam} (DNB)`, shortLabel: '2', odds: clampOdds(pDnb2, 0.94) },
      ],
    },
    {
      id: 'gg_ng',
      name: 'GG / NG (Both Teams to Score)',
      category: 'main',
      outcomes: [
        { id: 'gg', label: 'Yes (GG)', shortLabel: 'GG', odds: clampOdds(pGG, 0.935) },
        { id: 'ng', label: 'No (NG)', shortLabel: 'NG', odds: clampOdds(pNG, 0.935) },
      ],
    },
    {
      id: '1x2_gg_ng',
      name: '1X2 & GG / NG',
      category: 'main',
      outcomes: [
        { id: '1_gg', label: '1 & GG', shortLabel: '1 & GG', odds: clampOdds(p1 * pGG * 1.05, 0.91) },
        { id: '1_ng', label: '1 & NG', shortLabel: '1 & NG', odds: clampOdds(p1 * pNG * 1.02, 0.91) },
        { id: 'x_gg', label: 'X & GG', shortLabel: 'X & GG', odds: clampOdds(px * pGG * 1.15, 0.91) },
        { id: 'x_ng', label: 'X & NG', shortLabel: 'X & NG', odds: clampOdds(px * pNG * 0.9, 0.91) },
        { id: '2_gg', label: '2 & GG', shortLabel: '2 & GG', odds: clampOdds(p2 * pGG * 1.05, 0.91) },
        { id: '2_ng', label: '2 & NG', shortLabel: '2 & NG', odds: clampOdds(p2 * pNG * 1.02, 0.91) },
      ],
    },
    {
      id: 'dc_gg_ng',
      name: 'Double Chance & GG / NG',
      category: 'main',
      outcomes: [
        { id: '1x_gg', label: '1X & GG', shortLabel: '1X & GG', odds: clampOdds((p1 + px) * pGG, 0.92) },
        { id: '1x_ng', label: '1X & NG', shortLabel: '1X & NG', odds: clampOdds((p1 + px) * pNG, 0.92) },
        { id: '12_gg', label: '12 & GG', shortLabel: '12 & GG', odds: clampOdds((p1 + p2) * pGG, 0.92) },
        { id: '12_ng', label: '12 & NG', shortLabel: '12 & NG', odds: clampOdds((p1 + p2) * pNG, 0.92) },
        { id: 'x2_gg', label: 'X2 & GG', shortLabel: 'X2 & GG', odds: clampOdds((px + p2) * pGG, 0.92) },
        { id: 'x2_ng', label: 'X2 & NG', shortLabel: 'X2 & NG', odds: clampOdds((px + p2) * pNG, 0.92) },
      ],
    },
    {
      id: '1x2_ou25',
      name: '1X2 & Over / Under 2.5',
      category: 'main',
      outcomes: [
        { id: '1_o25', label: '1 & Over 2.5', shortLabel: '1 & O2.5', odds: clampOdds(p1 * pOver25 * 1.05, 0.91) },
        { id: '1_u25', label: '1 & Under 2.5', shortLabel: '1 & U2.5', odds: clampOdds(p1 * (1 - pOver25) * 0.95, 0.91) },
        { id: 'x_o25', label: 'X & Over 2.5', shortLabel: 'X & O2.5', odds: clampOdds(px * pOver25 * 0.72, 0.91) },
        { id: 'x_u25', label: 'X & Under 2.5', shortLabel: 'X & U2.5', odds: clampOdds(px * (1 - pOver25) * 1.18, 0.91) },
        { id: '2_o25', label: '2 & Over 2.5', shortLabel: '2 & O2.5', odds: clampOdds(p2 * pOver25 * 1.05, 0.91) },
        { id: '2_u25', label: '2 & Under 2.5', shortLabel: '2 & U2.5', odds: clampOdds(p2 * (1 - pOver25) * 0.95, 0.91) },
      ],
    },
    {
      id: '1x2_ou15',
      name: '1X2 & Over / Under 1.5',
      category: 'main',
      outcomes: [
        { id: '1_o15', label: '1 & Over 1.5', shortLabel: '1 & O1.5', odds: clampOdds(p1 * pOver15, 0.91) },
        { id: '1_u15', label: '1 & Under 1.5', shortLabel: '1 & U1.5', odds: clampOdds(p1 * (1 - pOver15), 0.91) },
        { id: 'x_o15', label: 'X & Over 1.5', shortLabel: 'X & O1.5', odds: clampOdds(px * pOver15 * 0.9, 0.91) },
        { id: 'x_u15', label: 'X & Under 1.5', shortLabel: 'X & U1.5', odds: clampOdds(px * (1 - pOver15) * 1.15, 0.91) },
        { id: '2_o15', label: '2 & Over 1.5', shortLabel: '2 & O1.5', odds: clampOdds(p2 * pOver15, 0.91) },
        { id: '2_u15', label: '2 & Under 1.5', shortLabel: '2 & U1.5', odds: clampOdds(p2 * (1 - pOver15), 0.91) },
      ],
    },
    {
      id: '1x2_ou35',
      name: '1X2 & Over / Under 3.5',
      category: 'main',
      outcomes: [
        { id: '1_o35', label: '1 & Over 3.5', shortLabel: '1 & O3.5', odds: clampOdds(p1 * pOver35, 0.91) },
        { id: '1_u35', label: '1 & Under 3.5', shortLabel: '1 & U3.5', odds: clampOdds(p1 * (1 - pOver35), 0.91) },
        { id: 'x_o35', label: 'X & Over 3.5', shortLabel: 'X & O3.5', odds: clampOdds(px * pOver35 * 0.65, 0.91) },
        { id: 'x_u35', label: 'X & Under 3.5', shortLabel: 'X & U3.5', odds: clampOdds(px * (1 - pOver35) * 1.1, 0.91) },
        { id: '2_o35', label: '2 & Over 3.5', shortLabel: '2 & O3.5', odds: clampOdds(p2 * pOver35, 0.91) },
        { id: '2_u35', label: '2 & Under 3.5', shortLabel: '2 & U3.5', odds: clampOdds(p2 * (1 - pOver35), 0.91) },
      ],
    },
    {
      id: 'dc_ou25',
      name: 'Double Chance & Over / Under 2.5',
      category: 'main',
      outcomes: [
        { id: '1x_o25', label: '1X & Over 2.5', shortLabel: '1X & O2.5', odds: clampOdds((p1 + px) * pOver25, 0.92) },
        { id: '1x_u25', label: '1X & Under 2.5', shortLabel: '1X & U2.5', odds: clampOdds((p1 + px) * (1 - pOver25), 0.92) },
        { id: '12_o25', label: '12 & Over 2.5', shortLabel: '12 & O2.5', odds: clampOdds((p1 + p2) * pOver25, 0.92) },
        { id: '12_u25', label: '12 & Under 2.5', shortLabel: '12 & U2.5', odds: clampOdds((p1 + p2) * (1 - pOver25), 0.92) },
        { id: 'x2_o25', label: 'X2 & Over 2.5', shortLabel: 'X2 & O2.5', odds: clampOdds((px + p2) * pOver25, 0.92) },
        { id: 'x2_u25', label: 'X2 & Under 2.5', shortLabel: 'X2 & U2.5', odds: clampOdds((px + p2) * (1 - pOver25), 0.92) },
      ],
    },
    {
      id: 'winning_margin',
      name: 'Winning Margin',
      category: 'main',
      outcomes: [
        { id: 'h_1', label: `${homeTeam} by 1`, shortLabel: '1 by 1', odds: clampOdds(p1 * 0.52, 0.9) },
        { id: 'h_2', label: `${homeTeam} by 2`, shortLabel: '1 by 2', odds: clampOdds(p1 * 0.29, 0.9) },
        { id: 'h_3p', label: `${homeTeam} by 3+`, shortLabel: '1 by 3+', odds: clampOdds(p1 * 0.19, 0.9) },
        { id: 'draw', label: 'Draw', shortLabel: 'Draw', odds: clampOdds(px, 0.92) },
        { id: 'a_1', label: `${awayTeam} by 1`, shortLabel: '2 by 1', odds: clampOdds(p2 * 0.52, 0.9) },
        { id: 'a_2', label: `${awayTeam} by 2`, shortLabel: '2 by 2', odds: clampOdds(p2 * 0.29, 0.9) },
        { id: 'a_3p', label: `${awayTeam} by 3+`, shortLabel: '2 by 3+', odds: clampOdds(p2 * 0.19, 0.9) },
      ],
    },
    {
      id: 'clean_sheet_home',
      name: `${homeTeam} Clean Sheet`,
      category: 'specials',
      outcomes: [
        { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(pA0, 0.92) },
        { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(1 - pA0, 0.92) },
      ],
    },
    {
      id: 'clean_sheet_away',
      name: `${awayTeam} Clean Sheet`,
      category: 'specials',
      outcomes: [
        { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(pH0, 0.92) },
        { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(1 - pH0, 0.92) },
      ],
    },
    {
      id: 'win_to_nil_home',
      name: `${homeTeam} Win to Nil`,
      category: 'specials',
      outcomes: [
        { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(p1 * pA0 * 1.45, 0.91) },
        { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(1 - p1 * pA0 * 1.45, 0.91) },
      ],
    },
    {
      id: 'win_to_nil_away',
      name: `${awayTeam} Win to Nil`,
      category: 'specials',
      outcomes: [
        { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(p2 * pH0 * 1.45, 0.91) },
        { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(1 - p2 * pH0 * 1.45, 0.91) },
      ],
    },
    {
      id: 'win_either_half',
      name: 'Win Either Half',
      category: 'specials',
      outcomes: [
        { id: 'h_yes', label: `${homeTeam} Yes`, shortLabel: '1 Yes', odds: clampOdds(Math.min(0.86, p1 * 1.38 + px * 0.25), 0.92) },
        { id: 'a_yes', label: `${awayTeam} Yes`, shortLabel: '2 Yes', odds: clampOdds(Math.min(0.86, p2 * 1.38 + px * 0.25), 0.92) },
      ],
    },
    {
      id: 'win_both_halves',
      name: 'Win Both Halves',
      category: 'specials',
      outcomes: [
        { id: 'h_yes', label: `${homeTeam} Yes`, shortLabel: '1 Yes', odds: clampOdds(Math.max(0.06, p1 * 0.36), 0.9) },
        { id: 'a_yes', label: `${awayTeam} Yes`, shortLabel: '2 Yes', odds: clampOdds(Math.max(0.05, p2 * 0.36), 0.9) },
      ],
    },

    // GOALS MARKETS
    {
      id: 'ou_05',
      name: 'Over / Under 0.5 Goals',
      category: 'goals',
      outcomes: [
        { id: 'o05', label: 'Over 0.5', shortLabel: 'O 0.5', odds: clampOdds(pOver05, 0.94) },
        { id: 'u05', label: 'Under 0.5', shortLabel: 'U 0.5', odds: clampOdds(1 - pOver05, 0.94) },
      ],
    },
    {
      id: 'ou_15',
      name: 'Over / Under 1.5 Goals',
      category: 'goals',
      outcomes: [
        { id: 'o15', label: 'Over 1.5', shortLabel: 'O 1.5', odds: clampOdds(pOver15, 0.94) },
        { id: 'u15', label: 'Under 1.5', shortLabel: 'U 1.5', odds: clampOdds(1 - pOver15, 0.94) },
      ],
    },
    {
      id: 'ou_25',
      name: 'Over / Under 2.5 Goals',
      category: 'goals',
      outcomes: [
        { id: 'o25', label: 'Over 2.5', shortLabel: 'O 2.5', odds: clampOdds(pOver25, 0.94) },
        { id: 'u25', label: 'Under 2.5', shortLabel: 'U 2.5', odds: clampOdds(1 - pOver25, 0.94) },
      ],
    },
    {
      id: 'ou_35',
      name: 'Over / Under 3.5 Goals',
      category: 'goals',
      outcomes: [
        { id: 'o35', label: 'Over 3.5', shortLabel: 'O 3.5', odds: clampOdds(pOver35, 0.94) },
        { id: 'u35', label: 'Under 3.5', shortLabel: 'U 3.5', odds: clampOdds(1 - pOver35, 0.94) },
      ],
    },
    {
      id: 'ou_45',
      name: 'Over / Under 4.5 Goals',
      category: 'goals',
      outcomes: [
        { id: 'o45', label: 'Over 4.5', shortLabel: 'O 4.5', odds: clampOdds(pOver45, 0.94) },
        { id: 'u45', label: 'Under 4.5', shortLabel: 'U 4.5', odds: clampOdds(1 - pOver45, 0.94) },
      ],
    },
    {
      id: 'ou_55',
      name: 'Over / Under 5.5 Goals',
      category: 'goals',
      outcomes: [
        { id: 'o55', label: 'Over 5.5', shortLabel: 'O 5.5', odds: clampOdds(pOver55, 0.93) },
        { id: 'u55', label: 'Under 5.5', shortLabel: 'U 5.5', odds: clampOdds(1 - pOver55, 0.93) },
      ],
    },
    {
      id: 'home_ou_05',
      name: `${homeTeam} Over / Under 0.5 Goals`,
      category: 'goals',
      outcomes: [
        { id: 'ho05', label: 'Over 0.5', shortLabel: 'O 0.5', odds: clampOdds(1 - pH0, 0.93) },
        { id: 'hu05', label: 'Under 0.5', shortLabel: 'U 0.5', odds: clampOdds(pH0, 0.93) },
      ],
    },
    {
      id: 'home_ou_15',
      name: `${homeTeam} Over / Under 1.5 Goals`,
      category: 'goals',
      outcomes: [
        { id: 'ho15', label: 'Over 1.5', shortLabel: 'O 1.5', odds: clampOdds(1 - pH0 - pH1, 0.93) },
        { id: 'hu15', label: 'Under 1.5', shortLabel: 'U 1.5', odds: clampOdds(pH0 + pH1, 0.93) },
      ],
    },
    {
      id: 'away_ou_05',
      name: `${awayTeam} Over / Under 0.5 Goals`,
      category: 'goals',
      outcomes: [
        { id: 'ao05', label: 'Over 0.5', shortLabel: 'O 0.5', odds: clampOdds(1 - pA0, 0.93) },
        { id: 'au05', label: 'Under 0.5', shortLabel: 'U 0.5', odds: clampOdds(pA0, 0.93) },
      ],
    },
    {
      id: 'away_ou_15',
      name: `${awayTeam} Over / Under 1.5 Goals`,
      category: 'goals',
      outcomes: [
        { id: 'ao15', label: 'Over 1.5', shortLabel: 'O 1.5', odds: clampOdds(1 - pA0 - pA1, 0.93) },
        { id: 'au15', label: 'Under 1.5', shortLabel: 'U 1.5', odds: clampOdds(pA0 + pA1, 0.93) },
      ],
    },
    {
      id: 'multi_goals',
      name: 'Multi Goals',
      category: 'goals',
      outcomes: [
        { id: '0_1', label: '0-1 Goals', shortLabel: '0-1', odds: clampOdds(p0 + p1g, 0.91) },
        { id: '1_2', label: '1-2 Goals', shortLabel: '1-2', odds: clampOdds(p1g + p2g, 0.91) },
        { id: '1_3', label: '1-3 Goals', shortLabel: '1-3', odds: clampOdds(p1g + p2g + p3g, 0.91) },
        { id: '2_3', label: '2-3 Goals', shortLabel: '2-3', odds: clampOdds(p2g + p3g, 0.91) },
        { id: '2_4', label: '2-4 Goals', shortLabel: '2-4', odds: clampOdds(p2g + p3g + p4g, 0.91) },
        { id: '2_5', label: '2-5 Goals', shortLabel: '2-5', odds: clampOdds(p2g + p3g + p4g + p5g, 0.91) },
        { id: '3_5', label: '3-5 Goals', shortLabel: '3-5', odds: clampOdds(p3g + p4g + p5g, 0.91) },
        { id: '4_6', label: '4-6 Goals', shortLabel: '4-6', odds: clampOdds(p4g + p5g + pTotal(6), 0.91) },
      ],
    },
    {
      id: 'exact_goals',
      name: 'Exact Total Goals',
      category: 'goals',
      outcomes: [
        { id: 'g0', label: '0 Goals', shortLabel: '0', odds: clampOdds(p0, 0.9) },
        { id: 'g1', label: '1 Goal', shortLabel: '1', odds: clampOdds(p1g, 0.9) },
        { id: 'g2', label: '2 Goals', shortLabel: '2', odds: clampOdds(p2g, 0.9) },
        { id: 'g3', label: '3 Goals', shortLabel: '3', odds: clampOdds(p3g, 0.9) },
        { id: 'g4', label: '4 Goals', shortLabel: '4', odds: clampOdds(p4g, 0.9) },
        { id: 'g5p', label: '5+ Goals', shortLabel: '5+', odds: clampOdds(pOver45, 0.9) },
      ],
    },
    {
      id: 'home_exact_goals',
      name: `${homeTeam} Exact Goals`,
      category: 'goals',
      outcomes: [
        { id: 'h0', label: '0', shortLabel: '0', odds: clampOdds(pH0, 0.9) },
        { id: 'h1', label: '1', shortLabel: '1', odds: clampOdds(pH1, 0.9) },
        { id: 'h2', label: '2', shortLabel: '2', odds: clampOdds(pH2, 0.9) },
        { id: 'h3p', label: '3+', shortLabel: '3+', odds: clampOdds(pH3plus, 0.9) },
      ],
    },
    {
      id: 'away_exact_goals',
      name: `${awayTeam} Exact Goals`,
      category: 'goals',
      outcomes: [
        { id: 'a0', label: '0', shortLabel: '0', odds: clampOdds(pA0, 0.9) },
        { id: 'a1', label: '1', shortLabel: '1', odds: clampOdds(pA1, 0.9) },
        { id: 'a2', label: '2', shortLabel: '2', odds: clampOdds(pA2, 0.9) },
        { id: 'a3p', label: '3+', shortLabel: '3+', odds: clampOdds(pA3plus, 0.9) },
      ],
    },
    {
      id: 'odd_even',
      name: 'Total Goals Odd / Even',
      category: 'goals',
      outcomes: [
        { id: 'odd', label: 'Odd', shortLabel: 'Odd', odds: clampOdds(0.49, 0.935) },
        { id: 'even', label: 'Even', shortLabel: 'Even', odds: clampOdds(0.51, 0.935) },
      ],
    },
    {
      id: 'first_to_score',
      name: 'First Team to Score',
      category: 'goals',
      outcomes: [
        { id: '1', label: homeTeam, shortLabel: '1', odds: clampOdds((1 - p0) * (lamH / totalExpGoals), 0.92) },
        { id: 'none', label: 'No Goal', shortLabel: 'None', odds: clampOdds(p0, 0.92) },
        { id: '2', label: awayTeam, shortLabel: '2', odds: clampOdds((1 - p0) * (lamA / totalExpGoals), 0.92) },
      ],
    },
    {
      id: 'last_to_score',
      name: 'Last Team to Score',
      category: 'goals',
      outcomes: [
        { id: '1', label: homeTeam, shortLabel: '1', odds: clampOdds((1 - p0) * (lamH / totalExpGoals), 0.92) },
        { id: 'none', label: 'No Goal', shortLabel: 'None', odds: clampOdds(p0, 0.92) },
        { id: '2', label: awayTeam, shortLabel: '2', odds: clampOdds((1 - p0) * (lamA / totalExpGoals), 0.92) },
      ],
    },

    // HALF TIME / 1ST & 2ND HALF MARKETS
    {
      id: '1h_1x2',
      name: '1st Half — 1X2',
      category: 'half',
      outcomes: [
        { id: '1', label: `${homeTeam} (1H)`, shortLabel: '1', odds: clampOdds(pHt1, 0.92) },
        { id: 'x', label: 'Draw (1H)', shortLabel: 'X', odds: clampOdds(pHtX, 0.92) },
        { id: '2', label: `${awayTeam} (1H)`, shortLabel: '2', odds: clampOdds(pHt2, 0.92) },
      ],
    },
    {
      id: '1h_dc',
      name: '1st Half — Double Chance',
      category: 'half',
      outcomes: [
        { id: '1x', label: '1X (1H)', shortLabel: '1X', odds: clampOdds(pHt1 + pHtX, 0.92) },
        { id: '12', label: '12 (1H)', shortLabel: '12', odds: clampOdds(pHt1 + pHt2, 0.92) },
        { id: 'x2', label: 'X2 (1H)', shortLabel: 'X2', odds: clampOdds(pHtX + pHt2, 0.92) },
      ],
    },
    {
      id: '1h_ou_05',
      name: '1st Half — Over / Under 0.5',
      category: 'half',
      outcomes: [
        { id: 'o05', label: 'Over 0.5 (1H)', shortLabel: 'O 0.5', odds: clampOdds(p1hOver05, 0.93) },
        { id: 'u05', label: 'Under 0.5 (1H)', shortLabel: 'U 0.5', odds: clampOdds(1 - p1hOver05, 0.93) },
      ],
    },
    {
      id: '1h_ou_15',
      name: '1st Half — Over / Under 1.5',
      category: 'half',
      outcomes: [
        { id: 'o15', label: 'Over 1.5 (1H)', shortLabel: 'O 1.5', odds: clampOdds(p1hOver15, 0.93) },
        { id: 'u15', label: 'Under 1.5 (1H)', shortLabel: 'U 1.5', odds: clampOdds(1 - p1hOver15, 0.93) },
      ],
    },
    {
      id: '1h_ou_25',
      name: '1st Half — Over / Under 2.5',
      category: 'half',
      outcomes: [
        { id: 'o25', label: 'Over 2.5 (1H)', shortLabel: 'O 2.5', odds: clampOdds(p1hOver25, 0.92) },
        { id: 'u25', label: 'Under 2.5 (1H)', shortLabel: 'U 2.5', odds: clampOdds(1 - p1hOver25, 0.92) },
      ],
    },
    {
      id: '1h_gg_ng',
      name: '1st Half — GG / NG',
      category: 'half',
      outcomes: [
        { id: 'gg', label: 'Yes (1H)', shortLabel: 'GG', odds: clampOdds(p1hGG, 0.92) },
        { id: 'ng', label: 'No (1H)', shortLabel: 'NG', odds: clampOdds(1 - p1hGG, 0.92) },
      ],
    },
    {
      id: '2h_1x2',
      name: '2nd Half — 1X2',
      category: 'half',
      outcomes: [
        { id: '1', label: `${homeTeam} (2H)`, shortLabel: '1', odds: clampOdds(p2h1, 0.92) },
        { id: 'x', label: 'Draw (2H)', shortLabel: 'X', odds: clampOdds(p2hX, 0.92) },
        { id: '2', label: `${awayTeam} (2H)`, shortLabel: '2', odds: clampOdds(p2h2, 0.92) },
      ],
    },
    {
      id: '2h_ou_05',
      name: '2nd Half — Over / Under 0.5',
      category: 'half',
      outcomes: [
        { id: 'o05', label: 'Over 0.5 (2H)', shortLabel: 'O 0.5', odds: clampOdds(p2hOver05, 0.93) },
        { id: 'u05', label: 'Under 0.5 (2H)', shortLabel: 'U 0.5', odds: clampOdds(1 - p2hOver05, 0.93) },
      ],
    },
    {
      id: '2h_ou_15',
      name: '2nd Half — Over / Under 1.5',
      category: 'half',
      outcomes: [
        { id: 'o15', label: 'Over 1.5 (2H)', shortLabel: 'O 1.5', odds: clampOdds(p2hOver15, 0.93) },
        { id: 'u15', label: 'Under 1.5 (2H)', shortLabel: 'U 1.5', odds: clampOdds(1 - p2hOver15, 0.93) },
      ],
    },
    {
      id: '2h_ou_25',
      name: '2nd Half — Over / Under 2.5',
      category: 'half',
      outcomes: [
        { id: 'o25', label: 'Over 2.5 (2H)', shortLabel: 'O 2.5', odds: clampOdds(p2hOver25, 0.92) },
        { id: 'u25', label: 'Under 2.5 (2H)', shortLabel: 'U 2.5', odds: clampOdds(1 - p2hOver25, 0.92) },
      ],
    },
    {
      id: '2h_gg_ng',
      name: '2nd Half — GG / NG',
      category: 'half',
      outcomes: [
        { id: 'gg', label: 'Yes (2H)', shortLabel: 'GG', odds: clampOdds(p2hGG, 0.92) },
        { id: 'ng', label: 'No (2H)', shortLabel: 'NG', odds: clampOdds(1 - p2hGG, 0.92) },
      ],
    },
    {
      id: 'ht_ft',
      name: 'HT / FT (Half Time / Full Time)',
      category: 'half',
      outcomes: [
        { id: '1_1', label: '1 / 1', shortLabel: '1/1', odds: clampOdds(pHt1 * p1 * 1.45, 0.89) },
        { id: '1_x', label: '1 / X', shortLabel: '1/X', odds: clampOdds(pHt1 * px * 0.55, 0.89) },
        { id: '1_2', label: '1 / 2', shortLabel: '1/2', odds: clampOdds(pHt1 * p2 * 0.35, 0.89) },
        { id: 'x_1', label: 'X / 1', shortLabel: 'X/1', odds: clampOdds(pHtX * p1 * 1.05, 0.89) },
        { id: 'x_x', label: 'X / X', shortLabel: 'X/X', odds: clampOdds(pHtX * px * 1.35, 0.89) },
        { id: 'x_2', label: 'X / 2', shortLabel: 'X/2', odds: clampOdds(pHtX * p2 * 1.05, 0.89) },
        { id: '2_1', label: '2 / 1', shortLabel: '2/1', odds: clampOdds(pHt2 * p1 * 0.35, 0.89) },
        { id: '2_x', label: '2 / X', shortLabel: '2/X', odds: clampOdds(pHt2 * px * 0.55, 0.89) },
        { id: '2_2', label: '2 / 2', shortLabel: '2/2', odds: clampOdds(pHt2 * p2 * 1.45, 0.89) },
      ],
    },
    {
      id: 'highest_scoring_half',
      name: 'Highest Scoring Half',
      category: 'half',
      outcomes: [
        { id: '1h', label: '1st Half', shortLabel: '1st Half', odds: clampOdds(0.31, 0.92) },
        { id: 'eq', label: 'Equal', shortLabel: 'Equal', odds: clampOdds(0.24, 0.92) },
        { id: '2h', label: '2nd Half', shortLabel: '2nd Half', odds: clampOdds(0.45, 0.92) },
      ],
    },

    // HANDICAP MARKETS
    {
      id: 'eh_0_1',
      name: 'European Handicap (0:1)',
      category: 'handicap',
      outcomes: [
        { id: '1', label: '1 (0:1)', shortLabel: '1', odds: clampOdds(p1 * 0.52, 0.92) },
        { id: 'x', label: 'X (0:1)', shortLabel: 'X', odds: clampOdds(p1 * 0.42, 0.92) },
        { id: '2', label: '2 (0:1)', shortLabel: '2', odds: clampOdds(px + p2, 0.92) },
      ],
    },
    {
      id: 'eh_0_2',
      name: 'European Handicap (0:2)',
      category: 'handicap',
      outcomes: [
        { id: '1', label: '1 (0:2)', shortLabel: '1', odds: clampOdds(p1 * 0.28, 0.91) },
        { id: 'x', label: 'X (0:2)', shortLabel: 'X', odds: clampOdds(p1 * 0.29, 0.91) },
        { id: '2', label: '2 (0:2)', shortLabel: '2', odds: clampOdds(Math.min(0.88, px + p2 + p1 * 0.43), 0.91) },
      ],
    },
    {
      id: 'eh_1_0',
      name: 'European Handicap (1:0)',
      category: 'handicap',
      outcomes: [
        { id: '1', label: '1 (1:0)', shortLabel: '1', odds: clampOdds(p1 + px, 0.92) },
        { id: 'x', label: 'X (1:0)', shortLabel: 'X', odds: clampOdds(p2 * 0.42, 0.92) },
        { id: '2', label: '2 (1:0)', shortLabel: '2', odds: clampOdds(p2 * 0.52, 0.92) },
      ],
    },
    {
      id: 'eh_2_0',
      name: 'European Handicap (2:0)',
      category: 'handicap',
      outcomes: [
        { id: '1', label: '1 (2:0)', shortLabel: '1', odds: clampOdds(Math.min(0.88, p1 + px + p2 * 0.43), 0.91) },
        { id: 'x', label: 'X (2:0)', shortLabel: 'X', odds: clampOdds(p2 * 0.29, 0.91) },
        { id: '2', label: '2 (2:0)', shortLabel: '2', odds: clampOdds(p2 * 0.28, 0.91) },
      ],
    },
    {
      id: 'ah_05',
      name: 'Asian Handicap (-0.5 / +0.5)',
      category: 'handicap',
      outcomes: [
        { id: 'h_m05', label: `${homeTeam} -0.5`, shortLabel: '1 -0.5', odds: clampOdds(p1, 0.935) },
        { id: 'a_p05', label: `${awayTeam} +0.5`, shortLabel: '2 +0.5', odds: clampOdds(px + p2, 0.935) },
      ],
    },
    {
      id: 'ah_15',
      name: 'Asian Handicap (-1.5 / +1.5)',
      category: 'handicap',
      outcomes: [
        { id: 'h_m15', label: `${homeTeam} -1.5`, shortLabel: '1 -1.5', odds: clampOdds(p1 * 0.52, 0.93) },
        { id: 'a_p15', label: `${awayTeam} +1.5`, shortLabel: '2 +1.5', odds: clampOdds(1 - p1 * 0.52, 0.93) },
      ],
    },

    // CORNERS MARKETS
    {
      id: 'corners_1x2',
      name: 'Corners — 1X2',
      category: 'corners',
      outcomes: [
        { id: 'c1', label: `${homeTeam} Corners`, shortLabel: '1', odds: clampOdds(Math.min(0.72, Math.max(0.22, p1 * 0.85 + 0.08)), 0.91) },
        { id: 'cx', label: 'Draw Corners', shortLabel: 'X', odds: clampOdds(0.14, 0.91) },
        { id: 'c2', label: `${awayTeam} Corners`, shortLabel: '2', odds: clampOdds(Math.min(0.72, Math.max(0.22, p2 * 0.85 + 0.08)), 0.91) },
      ],
    },
    {
      id: 'corners_ou_85',
      name: 'Corners — Over / Under 8.5',
      category: 'corners',
      outcomes: [
        { id: 'co85', label: 'Over 8.5', shortLabel: 'O 8.5', odds: clampOdds(0.62, 0.92) },
        { id: 'cu85', label: 'Under 8.5', shortLabel: 'U 8.5', odds: clampOdds(0.38, 0.92) },
      ],
    },
    {
      id: 'corners_ou_95',
      name: 'Corners — Over / Under 9.5',
      category: 'corners',
      outcomes: [
        { id: 'co95', label: 'Over 9.5', shortLabel: 'O 9.5', odds: clampOdds(0.51, 0.92) },
        { id: 'cu95', label: 'Under 9.5', shortLabel: 'U 9.5', odds: clampOdds(0.49, 0.92) },
      ],
    },
    {
      id: 'corners_ou_105',
      name: 'Corners — Over / Under 10.5',
      category: 'corners',
      outcomes: [
        { id: 'co105', label: 'Over 10.5', shortLabel: 'O 10.5', odds: clampOdds(0.4, 0.92) },
        { id: 'cu105', label: 'Under 10.5', shortLabel: 'U 10.5', odds: clampOdds(0.6, 0.92) },
      ],
    },
    {
      id: '1h_corners_ou_45',
      name: '1st Half Corners — Over / Under 4.5',
      category: 'corners',
      outcomes: [
        { id: '1h_co45', label: 'Over 4.5', shortLabel: 'O 4.5', odds: clampOdds(0.48, 0.92) },
        { id: '1h_cu45', label: 'Under 4.5', shortLabel: 'U 4.5', odds: clampOdds(0.52, 0.92) },
      ],
    },

    // BOOKINGS / CARDS & SPECIAL EVENTS
    {
      id: 'bookings_ou_35',
      name: 'Bookings — Over / Under 3.5 Cards',
      category: 'bookings',
      outcomes: [
        { id: 'bo35', label: 'Over 3.5', shortLabel: 'O 3.5', odds: clampOdds(0.58, 0.92) },
        { id: 'bu35', label: 'Under 3.5', shortLabel: 'U 3.5', odds: clampOdds(0.42, 0.92) },
      ],
    },
    {
      id: 'bookings_ou_45',
      name: 'Bookings — Over / Under 4.5 Cards',
      category: 'bookings',
      outcomes: [
        { id: 'bo45', label: 'Over 4.5', shortLabel: 'O 4.5', odds: clampOdds(0.42, 0.92) },
        { id: 'bu45', label: 'Under 4.5', shortLabel: 'U 4.5', odds: clampOdds(0.58, 0.92) },
      ],
    },
    {
      id: 'bookings_1x2',
      name: 'Bookings — 1X2',
      category: 'bookings',
      outcomes: [
        { id: 'b1', label: `${homeTeam} Cards`, shortLabel: '1', odds: clampOdds(0.39, 0.9) },
        { id: 'bx', label: 'Draw Cards', shortLabel: 'X', odds: clampOdds(0.2, 0.9) },
        { id: 'b2', label: `${awayTeam} Cards`, shortLabel: '2', odds: clampOdds(0.41, 0.9) },
      ],
    },
    {
      id: 'red_card',
      name: 'Red Card in Match',
      category: 'bookings',
      outcomes: [
        { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(0.21, 0.91) },
        { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(0.79, 0.91) },
      ],
    },
    {
      id: 'penalty_awarded',
      name: 'Penalty Awarded',
      category: 'specials',
      outcomes: [
        { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(0.28, 0.91) },
        { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(0.72, 0.91) },
      ],
    },
    {
      id: 'own_goal',
      name: 'Own Goal in Match',
      category: 'specials',
      outcomes: [
        { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(0.09, 0.9) },
        { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(0.91, 0.9) },
      ],
    },

    // CORRECT SCORE MARKETS
    {
      id: 'correct_score',
      name: 'Correct Score',
      category: 'correct_score',
      outcomes: [
        { id: '1_0', label: '1 : 0', shortLabel: '1:0', odds: clampOdds(pH1 * pA0, 0.88) },
        { id: '2_0', label: '2 : 0', shortLabel: '2:0', odds: clampOdds(pH2 * pA0, 0.88) },
        { id: '2_1', label: '2 : 1', shortLabel: '2:1', odds: clampOdds(pH2 * pA1, 0.88) },
        { id: '3_0', label: '3 : 0', shortLabel: '3:0', odds: clampOdds(pH3plus * pA0 * 0.65, 0.88) },
        { id: '3_1', label: '3 : 1', shortLabel: '3:1', odds: clampOdds(pH3plus * pA1 * 0.65, 0.88) },
        { id: '3_2', label: '3 : 2', shortLabel: '3:2', odds: clampOdds(pH3plus * pA2 * 0.6, 0.88) },
        { id: '0_0', label: '0 : 0', shortLabel: '0:0', odds: clampOdds(pH0 * pA0, 0.88) },
        { id: '1_1', label: '1 : 1', shortLabel: '1:1', odds: clampOdds(pH1 * pA1, 0.88) },
        { id: '2_2', label: '2 : 2', shortLabel: '2:2', odds: clampOdds(pH2 * pA2, 0.88) },
        { id: '0_1', label: '0 : 1', shortLabel: '0:1', odds: clampOdds(pH0 * pA1, 0.88) },
        { id: '0_2', label: '0 : 2', shortLabel: '0:2', odds: clampOdds(pH0 * pA2, 0.88) },
        { id: '1_2', label: '1 : 2', shortLabel: '1:2', odds: clampOdds(pH1 * pA2, 0.88) },
        { id: '0_3', label: '0 : 3', shortLabel: '0:3', odds: clampOdds(pH0 * pA3plus * 0.65, 0.88) },
        { id: '1_3', label: '1 : 3', shortLabel: '1:3', odds: clampOdds(pH1 * pA3plus * 0.65, 0.88) },
        { id: '2_3', label: '2 : 3', shortLabel: '2:3', odds: clampOdds(pH2 * pA3plus * 0.6, 0.88) },
        { id: 'other', label: 'Any Other Score', shortLabel: 'Other', odds: clampOdds(0.08, 0.88) },
      ],
    },
    {
      id: '1h_correct_score',
      name: '1st Half — Correct Score',
      category: 'correct_score',
      outcomes: [
        { id: '0_0', label: '0 : 0 (1H)', shortLabel: '0:0', odds: clampOdds(poissonPmf(lamH * 0.44, 0) * poissonPmf(lamA * 0.44, 0), 0.88) },
        { id: '1_0', label: '1 : 0 (1H)', shortLabel: '1:0', odds: clampOdds(poissonPmf(lamH * 0.44, 1) * poissonPmf(lamA * 0.44, 0), 0.88) },
        { id: '2_0', label: '2 : 0 (1H)', shortLabel: '2:0', odds: clampOdds(poissonPmf(lamH * 0.44, 2) * poissonPmf(lamA * 0.44, 0), 0.88) },
        { id: '1_1', label: '1 : 1 (1H)', shortLabel: '1:1', odds: clampOdds(poissonPmf(lamH * 0.44, 1) * poissonPmf(lamA * 0.44, 1), 0.88) },
        { id: '0_1', label: '0 : 1 (1H)', shortLabel: '0:1', odds: clampOdds(poissonPmf(lamH * 0.44, 0) * poissonPmf(lamA * 0.44, 1), 0.88) },
        { id: '0_2', label: '0 : 2 (1H)', shortLabel: '0:2', odds: clampOdds(poissonPmf(lamH * 0.44, 0) * poissonPmf(lamA * 0.44, 2), 0.88) },
        { id: '2_1', label: '2 : 1 (1H)', shortLabel: '2:1', odds: clampOdds(poissonPmf(lamH * 0.44, 2) * poissonPmf(lamA * 0.44, 1), 0.88) },
        { id: '1_2', label: '1 : 2 (1H)', shortLabel: '1:2', odds: clampOdds(poissonPmf(lamH * 0.44, 1) * poissonPmf(lamA * 0.44, 2), 0.88) },
        { id: 'other', label: 'Other (1H)', shortLabel: 'Other', odds: clampOdds(0.06, 0.88) },
      ],
    },
  ];

  return markets;
}

export function buildOtherSportMarkets(
  sport: Exclude<SportId, 'all' | 'football'>,
  homeTeam: string,
  awayTeam: string,
  homeOdds: number,
  awayOdds: number
): MarketGroup[] {
  const { p1, p2 } = normalize2WayProbs(homeOdds, awayOdds);

  if (sport === 'basketball') {
    return [
      {
        id: 'bball_1x2_reg',
        name: '1X2 (Regular Time)',
        category: 'main',
        outcomes: [
          { id: '1', label: homeTeam, shortLabel: '1', odds: clampOdds(p1 * 0.93, 0.92) },
          { id: 'x', label: 'Draw', shortLabel: 'X', odds: clampOdds(0.07, 0.92) },
          { id: '2', label: awayTeam, shortLabel: '2', odds: clampOdds(p2 * 0.93, 0.92) },
        ],
      },
      {
        id: 'bball_hcp_45',
        name: 'Handicap (-4.5 / +4.5)',
        category: 'handicap',
        outcomes: [
          { id: 'h1', label: `${homeTeam} -4.5`, shortLabel: '1 -4.5', odds: clampOdds(Math.min(0.8, Math.max(0.2, p1 - 0.1)), 0.93) },
          { id: 'h2', label: `${awayTeam} +4.5`, shortLabel: '2 +4.5', odds: clampOdds(Math.min(0.8, Math.max(0.2, p2 + 0.1)), 0.93) },
        ],
      },
      {
        id: 'bball_hcp_85',
        name: 'Handicap (-8.5 / +8.5)',
        category: 'handicap',
        outcomes: [
          { id: 'h1', label: `${homeTeam} -8.5`, shortLabel: '1 -8.5', odds: clampOdds(Math.min(0.75, Math.max(0.15, p1 - 0.2)), 0.92) },
          { id: 'h2', label: `${awayTeam} +8.5`, shortLabel: '2 +8.5', odds: clampOdds(Math.min(0.85, Math.max(0.25, p2 + 0.2)), 0.92) },
        ],
      },
      {
        id: 'bball_ou_1725',
        name: 'Total Points Over / Under 172.5',
        category: 'goals',
        outcomes: [
          { id: 'o1725', label: 'Over 172.5', shortLabel: 'O 172.5', odds: clampOdds(0.5, 0.93) },
          { id: 'u1725', label: 'Under 172.5', shortLabel: 'U 172.5', odds: clampOdds(0.5, 0.93) },
        ],
      },
      {
        id: 'bball_ou_1805',
        name: 'Total Points Over / Under 180.5',
        category: 'goals',
        outcomes: [
          { id: 'o1805', label: 'Over 180.5', shortLabel: 'O 180.5', odds: clampOdds(0.4, 0.93) },
          { id: 'u1805', label: 'Under 180.5', shortLabel: 'U 180.5', odds: clampOdds(0.6, 0.93) },
        ],
      },
      {
        id: 'bball_1h',
        name: '1st Half Winner',
        category: 'half',
        outcomes: [
          { id: '1', label: `${homeTeam} (1H)`, shortLabel: '1', odds: clampOdds(p1, 0.92) },
          { id: '2', label: `${awayTeam} (1H)`, shortLabel: '2', odds: clampOdds(p2, 0.92) },
        ],
      },
      {
        id: 'bball_q1',
        name: '1st Quarter Winner',
        category: 'half',
        outcomes: [
          { id: '1', label: `${homeTeam} (Q1)`, shortLabel: '1', odds: clampOdds(p1 * 0.92, 0.91) },
          { id: 'x', label: 'Draw (Q1)', shortLabel: 'X', odds: clampOdds(0.08, 0.91) },
          { id: '2', label: `${awayTeam} (Q1)`, shortLabel: '2', odds: clampOdds(p2 * 0.92, 0.91) },
        ],
      },
      {
        id: 'bball_odd_even',
        name: 'Total Points Odd / Even',
        category: 'goals',
        outcomes: [
          { id: 'odd', label: 'Odd', shortLabel: 'Odd', odds: clampOdds(0.5, 0.93) },
          { id: 'even', label: 'Even', shortLabel: 'Even', odds: clampOdds(0.5, 0.93) },
        ],
      },
    ];
  }

  if (sport === 'tennis') {
    return [
      {
        id: 'tennis_set_betting',
        name: 'Set Betting (Best of 3)',
        category: 'correct_score',
        outcomes: [
          { id: '2_0', label: '2 - 0', shortLabel: '2:0', odds: clampOdds(p1 * 0.62, 0.9) },
          { id: '2_1', label: '2 - 1', shortLabel: '2:1', odds: clampOdds(p1 * 0.38, 0.9) },
          { id: '0_2', label: '0 - 2', shortLabel: '0:2', odds: clampOdds(p2 * 0.62, 0.9) },
          { id: '1_2', label: '1 - 2', shortLabel: '1:2', odds: clampOdds(p2 * 0.38, 0.9) },
        ],
      },
      {
        id: 'tennis_1s_winner',
        name: '1st Set Winner',
        category: 'half',
        outcomes: [
          { id: '1', label: `${homeTeam} (Set 1)`, shortLabel: '1', odds: clampOdds(p1, 0.92) },
          { id: '2', label: `${awayTeam} (Set 1)`, shortLabel: '2', odds: clampOdds(p2, 0.92) },
        ],
      },
      {
        id: 'tennis_games_225',
        name: 'Total Games Over / Under 22.5',
        category: 'goals',
        outcomes: [
          { id: 'o225', label: 'Over 22.5', shortLabel: 'O 22.5', odds: clampOdds(0.51, 0.93) },
          { id: 'u225', label: 'Under 22.5', shortLabel: 'U 22.5', odds: clampOdds(0.49, 0.93) },
        ],
      },
      {
        id: 'tennis_tiebreak',
        name: 'Tie Break in Match',
        category: 'specials',
        outcomes: [
          { id: 'yes', label: 'Yes', shortLabel: 'Yes', odds: clampOdds(0.36, 0.92) },
          { id: 'no', label: 'No', shortLabel: 'No', odds: clampOdds(0.64, 0.92) },
        ],
      },
      {
        id: 'tennis_set_hcp',
        name: 'Set Handicap (-1.5 / +1.5)',
        category: 'handicap',
        outcomes: [
          { id: 'h1', label: `${homeTeam} -1.5`, shortLabel: '1 -1.5', odds: clampOdds(p1 * 0.62, 0.92) },
          { id: 'h2', label: `${awayTeam} +1.5`, shortLabel: '2 +1.5', odds: clampOdds(1 - p1 * 0.62, 0.92) },
        ],
      },
    ];
  }

  // eSports
  return [
    {
      id: 'esports_map_hcp',
      name: 'Map Handicap (-1.5 / +1.5)',
      category: 'handicap',
      outcomes: [
        { id: 'h1', label: `${homeTeam} -1.5`, shortLabel: '1 -1.5', odds: clampOdds(p1 * 0.6, 0.92) },
        { id: 'h2', label: `${awayTeam} +1.5`, shortLabel: '2 +1.5', odds: clampOdds(1 - p1 * 0.6, 0.92) },
      ],
    },
    {
      id: 'esports_total_maps',
      name: 'Total Maps Over / Under 2.5',
      category: 'goals',
      outcomes: [
        { id: 'o25', label: 'Over 2.5', shortLabel: 'O 2.5', odds: clampOdds(0.46, 0.92) },
        { id: 'u25', label: 'Under 2.5', shortLabel: 'U 2.5', odds: clampOdds(0.54, 0.92) },
      ],
    },
    {
      id: 'esports_map1',
      name: 'Map 1 Winner',
      category: 'half',
      outcomes: [
        { id: '1', label: `${homeTeam} (Map 1)`, shortLabel: '1', odds: clampOdds(p1, 0.92) },
        { id: '2', label: `${awayTeam} (Map 1)`, shortLabel: '2', odds: clampOdds(p2, 0.92) },
      ],
    },
    {
      id: 'esports_map2',
      name: 'Map 2 Winner',
      category: 'half',
      outcomes: [
        { id: '1', label: `${homeTeam} (Map 2)`, shortLabel: '1', odds: clampOdds(p1, 0.92) },
        { id: '2', label: `${awayTeam} (Map 2)`, shortLabel: '2', odds: clampOdds(p2, 0.92) },
      ],
    },
    {
      id: 'esports_correct_score',
      name: 'Correct Map Score',
      category: 'correct_score',
      outcomes: [
        { id: '2_0', label: '2 - 0', shortLabel: '2:0', odds: clampOdds(p1 * 0.6, 0.9) },
        { id: '2_1', label: '2 - 1', shortLabel: '2:1', odds: clampOdds(p1 * 0.4, 0.9) },
        { id: '0_2', label: '0 - 2', shortLabel: '0:2', odds: clampOdds(p2 * 0.6, 0.9) },
        { id: '1_2', label: '1 - 2', shortLabel: '1:2', odds: clampOdds(p2 * 0.4, 0.9) },
      ],
    },
  ];
}

export function buildSportyBetExtraMarkets(
  sport: Exclude<SportId, 'all'>,
  homeTeam: string,
  awayTeam: string,
  homeOdds: number,
  drawOdds: number,
  awayOdds: number
): MarketGroup[] {
  if (sport === 'football') {
    return buildFootballSportyBetMarkets(homeTeam, awayTeam, homeOdds, drawOdds, awayOdds);
  }
  return buildOtherSportMarkets(sport, homeTeam, awayTeam, homeOdds, awayOdds);
}

export function ensureMatchMarkets(match: MatchEvent, forceRebuild = false): MatchEvent {
  const outcomes = match.mainMarket?.outcomes ?? [];
  const o1 = outcomes.find((o) => o.id === '1')?.odds ?? 2.0;
  const ox = outcomes.find((o) => o.id === 'x')?.odds ?? 3.2;
  const o2 = outcomes.find((o) => o.id === '2')?.odds ?? 3.0;

  const expectedMinCount = match.sport === 'football' ? 35 : 5;
  if (!forceRebuild && Array.isArray(match.extraMarkets) && match.extraMarkets.length >= expectedMinCount) {
    return {
      ...match,
      mainMarket: {
        ...match.mainMarket,
        category: match.mainMarket.category ?? 'main',
      },
      totalMarketCount: 1 + match.extraMarkets.length,
    };
  }

  const extraMarkets = buildSportyBetExtraMarkets(
    match.sport,
    match.homeTeam,
    match.awayTeam,
    o1,
    ox,
    o2
  );

  return {
    ...match,
    mainMarket: {
      ...match.mainMarket,
      category: 'main',
    },
    extraMarkets,
    totalMarketCount: 1 + extraMarkets.length,
  };
}
