'use strict';
/*
 * LEGACY BASELINE — the AI as it was before the strategy-engine milestone. Kept unchanged
 * so the simulator (tools/simulate.js, difficulties "legacy-easy|legacy-normal|legacy-hard")
 * can measure the new engine against it. Not used by the live server.
 *
 * AI opponent (also picks its community-card ban each round). It decides ONLY from its own seat view (Game.viewFor(seat)) — the same
 * information a human player gets — so it never sees the opponent's hand or future cards.
 *
 *  easy   : mostly random pairs, sometimes the strongest-looking pair.
 *  normal : estimates the opponent's hand by sampling, with a little noise.
 *  hard   : more samples, and plans card usage over the remaining rounds.
 *
 * Score of a pair = (estimated win chance) − λ × (cost of the cards spent), where λ shrinks as
 * the game nears its end, so strong cards are saved early and spent when they matter.
 */
const { createNormalCards } = require('../../shared/cards');
const { evaluateSubmission, compareResults, usableCommunity } = require('../../shared/pokerEvaluator');

const NORMALS = createNormalCards();
const SPECIAL = { joker: { id: 'JOKER_X', type: 'joker' }, mirror: { id: 'MIRROR_X', type: 'mirror' } };
const DIFFICULTY = {
  easy: { samples: 0 },
  normal: { samples: 4, lambda: 0.3, noise: 0.15 },
  hard: { samples: 12, lambda: 0.45, noise: 0 },
};

const cost = (c) => (c.type === 'joker' ? 22 : c.type === 'mirror' ? 10 : c.rank - 1);
const pairCost = (p) => cost(p[0]) + cost(p[1]);

function pairsOf(cards) {
  const out = [];
  for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) out.push([cards[i], cards[j]]);
  return out;
}

function shuffled(arr, rng) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Normal cards the bot cannot see: not in its hand, not on the table so far, not revealed. */
function unseenPool(view) {
  const seen = new Set(view.hand.map((c) => c.id));
  view.community.forEach((c) => seen.add(c.id));
  for (const h of view.history) {
    h.community.forEach((c) => seen.add(c.id));
    h.me.cards.forEach((c) => seen.add(c.id));
    h.opponent.cards.forEach((c) => seen.add(c.id));
  }
  return NORMALS.filter((c) => !seen.has(c.id));
}

/** One plausible opponent hand, consistent with everything public. */
function sampleOpponent(view, pool, rng) {
  const o = view.opponent;
  const hand = [];
  if (o.hasJoker) hand.push(SPECIAL.joker);
  if (o.hasMirror) hand.push(SPECIAL.mirror);
  return hand.concat(shuffled(pool, rng).slice(0, Math.max(0, o.cardsLeft - hand.length)));
}

function bestEval(hand, community) {
  let best = null;
  for (const p of pairsOf(hand)) {
    const e = evaluateSubmission(p, community);
    if (!best || compareResults(e, best) > 0) best = e;
  }
  return best;
}

/**
 * Choose which community card to ban for the opponent.
 * easy: random. normal/hard: the card whose removal hurts the opponent's estimated best hand most.
 */
function chooseBan(view, difficulty = 'normal', rng = Math.random) {
  const cfg = DIFFICULTY[difficulty] || DIFFICULTY.normal;
  const comm = view.community;
  if (!cfg.samples) return comm[Math.floor(rng() * comm.length)].id;
  const pool = unseenPool(view);
  const score = comm.map(() => 0); // lower = opponent weaker with this ban
  for (let s = 0; s < cfg.samples; s++) {
    const opp = sampleOpponent(view, pool, rng);
    const bests = comm.map((c) => bestEval(opp, usableCommunity(comm, c.id)));
    // rank the 4 options within this sample (0 = weakest opponent hand)
    comm.forEach((_, i) => { score[i] += bests.filter((b) => compareResults(bests[i], b) > 0).length; });
  }
  let bi = 0;
  score.forEach((v, i) => { if (v + (cfg.noise ? rng() * cfg.noise * 4 : 0) < score[bi]) bi = i; });
  return comm[bi].id;
}

/** Choose two card ids to submit (after bans are revealed). */
function choose(view, difficulty = 'normal', rng = Math.random) {
  const cfg = DIFFICULTY[difficulty] || DIFFICULTY.normal;
  const pairs = pairsOf(view.hand);
  const ban = view.ban || {};
  const community = usableCommunity(view.community, ban.opponent); // what I may use
  const oppCommunity = usableCommunity(view.community, ban.mine); // what the opponent may use
  const evals = pairs.map((p) => evaluateSubmission(p, community));

  if (!cfg.samples) {
    if (rng() < 0.35) {
      let bi = 0;
      evals.forEach((e, i) => { if (compareResults(e, evals[bi]) > 0) bi = i; });
      return pairs[bi].map((c) => c.id);
    }
    return pairs[Math.floor(rng() * pairs.length)].map((c) => c.id);
  }

  // Estimate the opponent's best possible submission this round, several times.
  const pool = unseenPool(view);
  const opp = [];
  for (let s = 0; s < cfg.samples; s++) opp.push(bestEval(sampleOpponent(view, pool, rng), oppCommunity));

  const roundsAfter = view.totalRounds - view.round;
  const myScore = view.scores.me; const oppScore = view.scores.opponent;
  const mustWin = oppScore - myScore >= roundsAfter; // losing now would end the game for us
  const lambda = roundsAfter === 0 || mustWin ? 0 : cfg.lambda * (roundsAfter / (view.totalRounds - 1));

  let best = -Infinity; let pick = pairs[0];
  pairs.forEach((p, i) => {
    let win = 0;
    for (const o of opp) { const c = compareResults(evals[i], o); win += c > 0 ? 1 : c === 0 ? 0.5 : 0; }
    win /= opp.length;
    const u = win - lambda * (pairCost(p) / 26) + (cfg.noise ? (rng() - 0.5) * cfg.noise : 0);
    if (u > best) { best = u; pick = p; }
  });
  return pick.map((c) => c.id);
}

module.exports = { choose, chooseBan, DIFFICULTY, unseenPool };
