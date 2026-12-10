'use strict';
/*
 * Difficulty (how much the AI computes / knows) and style (what it prefers) are independent.
 *
 * Difficulty
 *   easy    heuristic only: strongest-looking pair sometimes, otherwise random; random-ish bans
 *   normal  sampled opponent hands (assumed to play their best), current-round win chance,
 *           basic card value (saves strong cards a little), limited ban analysis
 *   hard    full engine: dynamic card value, opponent-type inference, whole-game win
 *           probability per candidate (so strategic concessions happen), 1-round lookahead rollouts
 *   master  hard + many more samples, rollouts to the end of the game on the best candidates,
 *           exhaustive rollouts of every candidate in the last rounds, slight mixed strategy
 *   joker   master with larger search AND extra information: a fixed share of the opponent's
 *           hand (server option AI_JOKER_PEEK, 0..100 %, default 100 %)
 *
 * budgetMs is a safety limit for the live server (the decision falls back to the best result so
 * far). The simulator runs with budgetMs = Infinity so results are reproducible from the seed.
 */
// Bump when the AI's play changes. Stored with every Joker Challenge record for analysis only;
// the challenge screen shows all-time totals (not split by version).
const AI_VERSION = 'engine-2026.12b'; // b: tie-break bans by damage, play for the round when the game is lost

const DIFFICULTY = {
  easy: { kind: 'easy', bestChance: 0.4, banSmartChance: 0.25 },
  normal: { kind: 'basic', samples: 8, T: 4, Topp: 3, kappa: 1.0, lambda: 0.35, noise: 0.08, banSamples: 4 },
  hard: { kind: 'full', samples: 18, T: 8, Topp: 4, kappa: 1.2, rollK: 3, rollM: 8, depth: 1, endgame: 0, endM: 0, temp: 0, banSamples: 12, budgetMs: 150 },
  // master/joker: rollout depth 2 + value function measured stronger than rollouts to the end
  // (the cheap rollout policy misjudges far rounds) — see README "AI 시뮬레이션 결과".
  master: { kind: 'full', samples: 80, T: 16, Topp: 8, kappa: 1.2, rollK: 4, rollM: 40, rollPrior: 8, depth: 2, endgame: 2, endM: 60, temp: 0.002, tempBand: 0.005, banSamples: 40, budgetMs: 600 },
  joker: { kind: 'full', samples: 100, T: 16, Topp: 8, kappa: 1.2, rollK: 5, rollM: 48, rollPrior: 8, depth: 2, endgame: 2, endM: 72, temp: 0.002, tempBand: 0.005, banSamples: 50, budgetMs: 800, peek: true },
};

/*
 * Style = weights on the same evaluation, never a forced action.
 *   aggressive  values winning this round more (+ bonus), discounts the far future a little
 *   defensive   values the future more, and pays a small premium to keep Joker/Mirror
 *   pragmatic   among near-equal options, takes the one that spends the least hand value
 *   analytic    more samples, sharper opponent inference, bans to cap the opponent's best hand
 *   chaotic     picks randomly among the near-best options (hard to predict)
 *   adaptive    switches between the above by score and the inferred opponent type
 */
const STYLES = {
  aggressive: { nowBonus: 0.06, kappaMul: 0.8, specialKeep: 0, tieBand: 0, banCap: 0, sampleMul: 1, sharp: 1, temp: 0 },
  defensive: { nowBonus: 0, kappaMul: 1.3, specialKeep: 0.02, tieBand: 0, banCap: 0, sampleMul: 1, sharp: 1, temp: 0 },
  pragmatic: { nowBonus: 0, kappaMul: 1, specialKeep: 0, tieBand: 0.025, banCap: 0, sampleMul: 1, sharp: 1, temp: 0 },
  analytic: { nowBonus: 0, kappaMul: 1, specialKeep: 0, tieBand: 0, banCap: 0.25, sampleMul: 1.5, sharp: 1.6, temp: 0 },
  chaotic: { nowBonus: 0, kappaMul: 1, specialKeep: 0, tieBand: 0.08, banCap: 0, sampleMul: 1, sharp: 1, temp: 0.03, randomTie: true },
  adaptive: null, // resolved per decision (see resolveStyle)
};
const STYLE_KEYS = Object.keys(STYLES);
const STYLE_NAMES_KO = { aggressive: '공격형', defensive: '수비형', pragmatic: '실리형', analytic: '분석형', chaotic: '변칙형', adaptive: '적응형' };
const DIFFICULTY_KEYS = Object.keys(DIFFICULTY);

/**
 * Adaptive: behind → aggressive; comfortably ahead → defensive; opponent mostly plays its max
 * every round → pragmatic (let it burn resources); opponent hoards → analytic (cap its best);
 * otherwise analytic early, pragmatic late.
 */
function resolveStyle(style, k, posterior) {
  if (style !== 'adaptive') return { key: style, w: STYLES[style] || STYLES.pragmatic };
  let pick;
  if (k.d < 0) pick = 'aggressive';
  else if (k.d >= 2) pick = 'defensive';
  else if (posterior && posterior[0] > 0.45) pick = 'pragmatic';
  else if (posterior && posterior[2] > 0.45) pick = 'analytic';
  else pick = k.round <= 3 ? 'analytic' : 'pragmatic';
  return { key: `adaptive:${pick}`, w: STYLES[pick] };
}

module.exports = { AI_VERSION, DIFFICULTY, DIFFICULTY_KEYS, STYLES, STYLE_KEYS, STYLE_NAMES_KO, resolveStyle };
