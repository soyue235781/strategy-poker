'use strict';
/*
 * Joker-difficulty information advantage — SERVER ONLY.
 *
 * At most `ratio` % of the opponent's 12 normal cards become visible to the Joker AI. The subset
 * is drawn ONCE per game (from the opponent's initial hand) and then fixed: it is never re-drawn
 * during the game, so a partial peek can never add up to the whole hand. Cards in the subset
 * that the opponent has already played simply drop out.
 *
 * Not available to anyone, Joker included: the opponent's unrevealed ban, unrevealed
 * submission, the future community order, the deck/shuffle, judging or scores.
 * The result is passed straight to the AI decision and never into Game.viewFor / room:state.
 */
const { RULES } = require('../../shared/constants');

const chosen = new WeakMap(); // game -> { seat, ids:Set }

function clampRatio(r) {
  const n = Number(r);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 100;
}

/** Fixed peek subset for `botSeat` in `game`; created on first use. */
function oracleFor(game, botSeat, ratio, rng = Math.random) {
  const opp = 1 - botSeat;
  let entry = chosen.get(game);
  if (!entry || entry.seat !== botSeat) {
    // the opponent's INITIAL normal cards = still in hand + already played
    const initial = game.hands[opp].filter((c) => c.type === 'normal').map((c) => c.id);
    for (const rec of game.history) rec.submitted[opp].forEach((c) => { if (c.type === 'normal') initial.push(c.id); });
    const n = Math.round((clampRatio(ratio) / 100) * RULES.NORMAL_PER_PLAYER);
    const a = initial.slice().sort();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    entry = { seat: botSeat, ids: new Set(a.slice(0, n)) };
    chosen.set(game, entry);
  }
  const inHand = new Set(game.hands[opp].map((c) => c.id));
  return { oppKnown: [...entry.ids].filter((id) => inHand.has(id)) };
}

module.exports = { oracleFor, clampRatio };
