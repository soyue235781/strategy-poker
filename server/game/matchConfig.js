'use strict';
/*
 * Matchmaking / ranked / turn-timer settings in one place.
 *
 * Change the defaults here, or override them on the server without touching code:
 *   AI_MATCH_QUICK=0            turn off AI opponents in quick matches
 *   AI_MATCH_RANKED=0           turn off AI opponents in ranked matches
 *   AI_MATCH_RANKED_MAX_MMR=1300   AI only below this real MMR (1500 → 1300 → 1100 …)
 *   JOKER_TIER_SIZE=10          how many top players of the season get the Joker tier
 *   TURN_BAN_SEC=30 TURN_SUBMIT_SEC=120 TURN_MAX_TIMEOUTS=3
 *   MATCH_CONFIG='{"quickAi":{"waitMs":15000}}'   any field below, as JSON (merged deeply)
 *
 * Every game copies the values it needs when it starts, so a changed setting never affects a
 * game that is already running (settings are read once when the server process starts).
 */
const DEFAULTS = {
  quickAi: {
    enabled: true,
    waitMs: 20000, // real players are searched first for this long
    // difficulty → probability (master / joker never appear in automatic matches)
    weights: { easy: 0.2, normal: 0.6, hard: 0.2 },
  },
  rankedAi: {
    enabled: true,
    maxMmr: 1500, // AI only while the player's real MMR is below this
    placementWaitMs: 30000, // placement games: this wait, difficulty / virtual MMR from the band
    // Bands by REAL MMR (not the displayed tier). A band is used only if min < maxMmr.
    bands: [
      { min: 0, waitMs: 20000, difficulty: 'easy', mmr: 800 },
      { min: 900, waitMs: 30000, difficulty: 'normal', mmr: 1000 },
      { min: 1100, waitMs: 45000, difficulty: 'hard', mmr: 1200 },
      { min: 1300, waitMs: 60000, difficulty: 'master', mmr: 1400 },
    ],
  },
  ranked: {
    jokerTierSize: 5, // season ranks 1..N (placed players only) show the Joker tier
    boardSize: 50, // leaderboard rows (independent of jokerTierSize)
  },
  turn: {
    // quick and ranked games only (friend rooms, practice AI and the Joker Challenge are untimed)
    banMs: 30000,
    submitMs: 120000,
    maxTimeouts: 3, // this many timeouts IN A ROW = forfeit
    resultMs: 30000, // round result screen: next round starts by itself after this
  },
};

const AI_ALLOWED = ['easy', 'normal', 'hard', 'master']; // the Joker is never matched automatically

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = Array.isArray(base) ? base.slice() : { ...base };
  // weights are replaced as a whole (a new table, not added to the default one); arrays too
  for (const [k, v] of Object.entries(over)) out[k] = k !== 'weights' && base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  return out;
}

const num = (v) => (v === undefined || v === '' ? undefined : Number(v));
const bool = (v) => (v === undefined || v === '' ? undefined : !/^(0|false|off|no)$/i.test(String(v)));

/** Validated settings: defaults ← MATCH_CONFIG json ← single env vars ← explicit overrides (tests). */
function loadMatchConfig(env = process.env, overrides = null) {
  let cfg = DEFAULTS;
  if (env.MATCH_CONFIG) {
    try { cfg = merge(cfg, JSON.parse(env.MATCH_CONFIG)); } catch (e) { console.error('[config] MATCH_CONFIG is not valid JSON, ignored'); }
  }
  const single = {
    quickAi: { enabled: bool(env.AI_MATCH_QUICK) },
    rankedAi: { enabled: bool(env.AI_MATCH_RANKED), maxMmr: num(env.AI_MATCH_RANKED_MAX_MMR) },
    ranked: { jokerTierSize: num(env.JOKER_TIER_SIZE) },
    turn: {
      banMs: env.TURN_BAN_SEC ? num(env.TURN_BAN_SEC) * 1000 : undefined,
      submitMs: env.TURN_SUBMIT_SEC ? num(env.TURN_SUBMIT_SEC) * 1000 : undefined,
      maxTimeouts: num(env.TURN_MAX_TIMEOUTS),
    },
  };
  const clean = (o) => JSON.parse(JSON.stringify(o)); // drops undefined
  cfg = merge(cfg, clean(single));
  if (overrides) cfg = merge(cfg, overrides);
  return validate(cfg);
}

function validate(cfg) {
  const c = JSON.parse(JSON.stringify(cfg));
  const pos = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d);
  c.quickAi.waitMs = pos(c.quickAi.waitMs, DEFAULTS.quickAi.waitMs);
  const w = Object.entries(c.quickAi.weights || {}).filter(([k, v]) => AI_ALLOWED.includes(k) && v > 0);
  c.quickAi.weights = w.length ? Object.fromEntries(w) : { ...DEFAULTS.quickAi.weights };
  c.rankedAi.maxMmr = pos(c.rankedAi.maxMmr, DEFAULTS.rankedAi.maxMmr);
  c.rankedAi.placementWaitMs = pos(c.rankedAi.placementWaitMs, DEFAULTS.rankedAi.placementWaitMs);
  c.rankedAi.bands = (c.rankedAi.bands || []).filter((b) => AI_ALLOWED.includes(b.difficulty) && Number.isFinite(b.min) && Number.isFinite(b.mmr))
    .map((b) => ({ ...b, waitMs: pos(b.waitMs, 30000) })).sort((a, b) => a.min - b.min);
  c.ranked.jokerTierSize = Math.max(0, Math.floor(pos(c.ranked.jokerTierSize, DEFAULTS.ranked.jokerTierSize)));
  c.ranked.boardSize = Math.max(1, Math.floor(pos(c.ranked.boardSize, DEFAULTS.ranked.boardSize)));
  for (const k of ['banMs', 'submitMs', 'resultMs']) c.turn[k] = Math.max(1000, pos(c.turn[k], DEFAULTS.turn[k]));
  c.turn.maxTimeouts = Math.max(1, Math.floor(pos(c.turn.maxTimeouts, DEFAULTS.turn.maxTimeouts)));
  return deepFreeze(c);
}
function deepFreeze(o) { Object.values(o).forEach((v) => { if (v && typeof v === 'object') deepFreeze(v); }); return Object.freeze(o); }

/** Weighted random difficulty for a quick-match AI. */
function pickQuickDifficulty(cfg, rng = Math.random) {
  const entries = Object.entries(cfg.quickAi.weights);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  let r = rng() * total;
  for (const [k, v] of entries) { if ((r -= v) < 0) return k; }
  return entries[entries.length - 1][0];
}

/**
 * The AI a ranked player may get after waiting, by REAL MMR. null = no AI (disabled, MMR at or
 * above the cap, or no band). placed=false (placement games) uses the placement wait.
 */
function rankedAiFor(cfg, mmr, placed) {
  const r = cfg.rankedAi;
  if (!r.enabled || !(mmr < r.maxMmr)) return null;
  let band = null;
  for (const b of r.bands) if (mmr >= b.min && b.min < r.maxMmr) band = b;
  if (!band) return null;
  return { difficulty: band.difficulty, mmr: band.mmr, waitMs: placed ? band.waitMs : r.placementWaitMs };
}

/** The settings the client may see (shown in the rules; nothing secret). */
function publicMatchConfig(cfg) {
  return { turn: { banMs: cfg.turn.banMs, submitMs: cfg.turn.submitMs, maxTimeouts: cfg.turn.maxTimeouts }, jokerTierSize: cfg.ranked.jokerTierSize };
}

module.exports = { DEFAULTS, loadMatchConfig, pickQuickDifficulty, rankedAiFor, publicMatchConfig, AI_ALLOWED };
