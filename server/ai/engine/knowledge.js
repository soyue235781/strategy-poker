'use strict';
/*
 * Information access. Everything an AI may know is assembled HERE and nowhere else:
 *
 *  - fromView(view): the seat view a human player gets (Game.viewFor). Normal AIs (easy..master)
 *    get only this.
 *  - oracle (Joker difficulty only, server-side): { oppKnown: [cardId] } — a FIXED subset of the
 *    opponent's hand chosen once per game (server/ai/oracle.js). It never contains the opponent's
 *    unrevealed ban, unrevealed submission or the future community order.
 *
 * sampleWorld() then fills in what is hidden (opponent hand, future community order) with a
 * random guess that is consistent with the knowledge. Samples are guesses: they are never
 * replaced by the real hidden state.
 */
const { RULES } = require('../../../shared/constants');
const { JOKER, MIRROR, CODE_OF, ALL_NORMAL_CODES, codeOf, shuffleInPlace } = require('./core');

function fromView(view, oracle = null) {
  const seen = new Set();
  const myHand = view.hand.map(codeOf);
  const idOfMine = new Map(view.hand.map((c) => [codeOf(c), c.id]));
  view.hand.forEach((c) => { if (c.type === 'normal') seen.add(codeOf(c)); });
  const comm = view.community.map(codeOf);
  comm.forEach((c) => seen.add(c));
  const history = view.history.map((h) => {
    const rec = {
      round: h.round,
      comm: h.community.map(codeOf),
      me: h.me.cards.map(codeOf),
      opp: h.opponent.cards.map(codeOf),
      myBan: h.me.banned ? CODE_OF.get(h.me.banned) : null,
      oppBan: h.opponent.banned ? CODE_OF.get(h.opponent.banned) : null,
      outcome: h.outcome,
    };
    rec.comm.forEach((c) => seen.add(c));
    rec.me.forEach((c) => { if (c > 2) seen.add(c); });
    rec.opp.forEach((c) => { if (c > 2) seen.add(c); });
    return rec;
  });
  const pool = ALL_NORMAL_CODES.filter((c) => !seen.has(c)); // opponent normals + future community
  const o = view.opponent;
  const oppSpecials = [];
  if (o.hasJoker) oppSpecials.push(JOKER);
  if (o.hasMirror) oppSpecials.push(MIRROR);
  const oppNormals = Math.max(0, o.cardsLeft - oppSpecials.length);

  // Joker-only extra knowledge: validated against what is actually still possible.
  let oppKnown = [];
  if (oracle && Array.isArray(oracle.oppKnown)) {
    const inPool = new Set(pool);
    oppKnown = oracle.oppKnown.map((id) => CODE_OF.get(id)).filter((c) => c !== undefined && inPool.has(c)).slice(0, oppNormals);
  }
  const ban = view.ban || {};
  return {
    round: view.round,
    totalRounds: view.totalRounds || RULES.TOTAL_ROUNDS,
    roundsAfter: (view.totalRounds || RULES.TOTAL_ROUNDS) - view.round,
    d: view.scores.me - view.scores.opponent,
    scores: view.scores,
    myHand, idOfMine, comm,
    myBan: ban.mine ? CODE_OF.get(ban.mine) : null,
    oppBan: ban.opponent ? CODE_OF.get(ban.opponent) : null,
    pool, oppSpecials, oppNormals, oppKnown,
    history,
  };
}

/** Usable community for a side = the 4 minus the card the OTHER side banned. */
const usable = (comm, bannedByOther) => comm.filter((c) => c !== bannedByOther);

/**
 * One consistent guess of the hidden state.
 * returns { oppHand: codes, future: [[4 codes] per later round] }
 */
function sampleWorld(k, rng) {
  const known = new Set(k.oppKnown);
  const rest = shuffleInPlace(k.pool.filter((c) => !known.has(c)), rng);
  const need = k.oppNormals - k.oppKnown.length;
  const oppHand = k.oppSpecials.concat(k.oppKnown, rest.slice(0, need));
  const deck = rest.slice(need);
  const future = [];
  for (let i = 0; i + 4 <= deck.length && future.length < k.roundsAfter; i += 4) future.push(deck.slice(i, i + 4));
  return { oppHand, future };
}

/** Random usable triples for valuing cards in later rounds (from cards not visible to me). */
function futureTriples(k, n, rng, exclude = null) {
  const src = exclude ? k.pool.filter((c) => !exclude.has(c)) : k.pool.slice();
  const out = [];
  if (src.length < 3) {
    // late game / tiny pool: fall back to any normal cards
    for (let i = 0; i < n; i++) out.push(shuffleInPlace(ALL_NORMAL_CODES.slice(), rng).slice(0, 3));
    return out;
  }
  for (let i = 0; i < n; i++) {
    const a = shuffleInPlace(src.slice(), rng);
    out.push([a[0], a[1], a[2]]);
  }
  return out;
}

module.exports = { fromView, usable, sampleWorld, futureTriples };
