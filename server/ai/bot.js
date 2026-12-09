'use strict';
/*
 * AI entry point. Picks bans and submissions for every difficulty
 * (easy / normal / hard / master / joker, plus legacy-* baselines for the simulator) and
 * every style (aggressive / defensive / pragmatic / analytic / chaotic / adaptive).
 *
 * Input is the seat view a human gets (Game.viewFor) — plus, for the Joker difficulty only,
 * the server-side `oracle` from server/ai/oracle.js. See server/ai/engine/* for the engine.
 */
const legacy = require('./legacyBot');
const { ID_OF } = require('./engine/core');
const { fromView } = require('./engine/knowledge');
const { decideSubmit, decideBan } = require('./engine/search');
const { DIFFICULTY, DIFFICULTY_KEYS, STYLE_KEYS, STYLE_NAMES_KO } = require('./engine/config');

const LEGACY = { 'legacy-easy': 'easy', 'legacy-normal': 'normal', 'legacy-hard': 'hard' };
const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * One decision for the current phase.
 * @param {object} view Game.viewFor(seat)
 * @param {object} opts { difficulty, style, rng, oracle, budgetMs }
 * @returns {{ action:'ban', cardId } | { action:'submit', cardIds } | null, meta }
 */
function decide(view, { difficulty = 'normal', style = 'adaptive', rng = Math.random, oracle = null, budgetMs = Infinity, cfgOverride = null } = {}) {
  const banning = view.state === 'BAN_SELECTION';
  if (!banning && view.state !== 'CARD_SELECTION' && view.state !== 'WAITING_FOR_OPPONENT') return null;
  const t0 = clock();
  if (LEGACY[difficulty]) {
    const lv = LEGACY[difficulty];
    const out = banning ? { action: 'ban', cardId: legacy.chooseBan(view, lv, rng) } : { action: 'submit', cardIds: legacy.choose(view, lv, rng) };
    out.meta = { ms: clock() - t0, style: 'legacy' };
    return out;
  }
  const base = DIFFICULTY[difficulty] || DIFFICULTY.normal;
  const cfg = cfgOverride ? Object.assign({}, base, cfgOverride) : base; // simulator experiments only
  const k = fromView(view, cfg.peek ? oracle : null);
  const deadline = t0 + (Number.isFinite(budgetMs) ? budgetMs : Infinity);
  const st = STYLE_KEYS.includes(style) ? style : 'adaptive';
  let out;
  if (banning) {
    const r = decideBan(k, cfg, st, rng, deadline);
    out = { action: 'ban', cardId: ID_OF.get(r.ban), meta: r.meta };
  } else {
    const r = decideSubmit(k, cfg, st, rng, deadline);
    out = { action: 'submit', cardIds: r.pair.map((i) => view.hand[i].id), meta: r.meta };
  }
  out.meta = Object.assign({ ms: clock() - t0, peek: cfg.peek ? k.oppKnown.length : 0 }, out.meta);
  return out;
}

/** Compatibility helpers (ids only). */
function choose(view, difficulty = 'normal', rng = Math.random, opts = {}) {
  return decide(Object.assign({}, view, { state: view.state === 'BAN_SELECTION' ? 'CARD_SELECTION' : view.state }), { difficulty, rng, ...opts }).cardIds;
}
function chooseBan(view, difficulty = 'normal', rng = Math.random, opts = {}) {
  return decide(Object.assign({}, view, { state: 'BAN_SELECTION' }), { difficulty, rng, ...opts }).cardId;
}

const AI_LEVELS = DIFFICULTY_KEYS; // easy normal hard master joker
module.exports = { decide, choose, chooseBan, AI_LEVELS, STYLE_KEYS, STYLE_NAMES_KO, DIFFICULTY, unseenPool: legacy.unseenPool };
