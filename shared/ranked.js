/* Ranked rules: tiers, Elo MMR, monthly seasons. Node (CommonJS) + browser (window.SP.ranked). */
(function (root) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;

  const RANKED = Object.freeze({
    START_MMR: 1000,
    PLACEMENT_GAMES: 5, // tier hidden until this many games in the season
    K: 32, // Elo step after placement
    K_PLACEMENT: 64, // bigger steps during placement
    MIN_MMR: 0,
    SOFT_RESET: 0.5, // new season: keep this share of the distance from START_MMR
    FORFEIT_GRACE_MS: 90 * 1000, // ranked: disconnected this long during a game = forfeit
    SEASON_TZ_OFFSET_H: 9, // seasons change at 00:00 KST on the 1st of each month
  });

  // MMR tiers: lowest MMR of each tier, highest tier last.
  const TIERS = Object.freeze([
    { key: 'BRONZE', nameKo: '브론즈', min: -Infinity, color: '#c98a4b' },
    { key: 'SILVER', nameKo: '실버', min: 900, color: '#c7ccd9' },
    { key: 'GOLD', nameKo: '골드', min: 1100, color: '#f7c548' },
    { key: 'PLATINUM', nameKo: '플래티넘', min: 1300, color: '#5ee0c8' },
    { key: 'DIAMOND', nameKo: '다이아몬드', min: 1500, color: '#7fc8ff' },
  ]);
  // Rank-based special tier: the top N placed players of the current season, whatever their MMR.
  const JOKER_TIER = Object.freeze({ key: 'JOKER', nameKo: '조커', min: null, color: '#ff5dd0', special: true });
  const ALL_TIERS = Object.freeze(TIERS.concat(JOKER_TIER)); // display order, Joker on top

  /** Tier from MMR alone (never Joker). */
  function tierFor(mmr) {
    let t = TIERS[0];
    for (const x of TIERS) if (mmr >= x.min) t = x;
    return t;
  }
  /**
   * Displayed tier: Joker for season ranks 1..jokerSize (only placed players have a rank),
   * otherwise the MMR tier. The rank must come from the season leaderboard order.
   */
  function displayTier(mmr, rank, jokerSize) {
    if (rank != null && rank >= 1 && rank <= jokerSize) return JOKER_TIER;
    return tierFor(mmr);
  }
  const tierByKey = (key) => ALL_TIERS.find((t) => t.key === key) || TIERS[0];

  /** Elo update. score: 1 win, 0.5 draw, 0 loss (for player a). Returns integer deltas. */
  function eloDelta(mmrA, mmrB, score, kA = RANKED.K) {
    const expected = 1 / (1 + Math.pow(10, (mmrB - mmrA) / 400));
    return Math.round(kA * (score - expected));
  }
  const kFor = (gamesPlayed) => (gamesPlayed < RANKED.PLACEMENT_GAMES ? RANKED.K_PLACEMENT : RANKED.K);
  const softReset = (mmr) => Math.round(RANKED.START_MMR + (mmr - RANKED.START_MMR) * RANKED.SOFT_RESET);

  const shifted = (ms) => new Date(ms + RANKED.SEASON_TZ_OFFSET_H * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  /** Season id like "2026-12" (KST month). */
  function seasonKey(now = Date.now()) {
    const d = shifted(now);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  }
  /** Timestamp (ms) when the season containing `now` ends. */
  function seasonEnd(now = Date.now()) {
    const d = shifted(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - RANKED.SEASON_TZ_OFFSET_H * 3600 * 1000;
  }
  function previousSeason(key) {
    const [y, m] = key.split('-').map(Number);
    return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
  }

  const api = { RANKED, TIERS, JOKER_TIER, ALL_TIERS, tierFor, displayTier, tierByKey, eloDelta, kFor, softReset, seasonKey, seasonEnd, previousSeason };
  if (isNode) module.exports = api;
  else { root.SP = root.SP || {}; root.SP.ranked = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
