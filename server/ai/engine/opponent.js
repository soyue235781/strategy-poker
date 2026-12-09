'use strict';
/*
 * Opponent behaviour modelling.
 *
 * The opponent is NOT assumed to always play its best hand. It is modelled as a mixture of
 * behaviour types, each a resource-weighted policy (u = strength now + λ · value kept for later):
 *   max      λ=0    always the strongest pair available now
 *   balanced λ=0.5  wins cheaply when it can, keeps strong cards otherwise
 *   saver    λ=1.0  protects strong cards, gives up rounds it is unlikely to win
 *   special  λ=0.5  but treats Joker/Mirror as cheap (spends them early and freely)
 * Every type plays all-in when losing the round would lose the game, and on the last round.
 *
 * Posterior: start uniform (no early verdict). For each revealed round r, the cards the
 * opponent played from r onward were all in its hand at r; the type posterior is updated by how
 * likely each type was to choose the pair it actually played from that known set. The more
 * rounds are revealed, the larger those sets and the sharper the estimate.
 *
 * Ban model: how often the opponent's ban was the card that hurt MY best hand most.
 */
const { pct, isSpecial, Evaluator } = require('./core');
const { HandTable } = require('./value');
const { usable, futureTriples } = require('./knowledge');

const TYPES = [
  { key: 'max', lambda: 0, specialMul: 1 },
  { key: 'balanced', lambda: 0.5, specialMul: 1 },
  { key: 'saver', lambda: 1.0, specialMul: 1.3 },
  { key: 'special', lambda: 0.5, specialMul: 0.25 },
];

/**
 * Shared resource-aware policy (used to predict opponents and inside rollouts).
 * Returns { i, j, v } — indexes into table.hand and the pair's strength with comm3.
 */
function policyPick(table, mask, comm3, ev, roundsAfter, dSelf, type, noise, rng) {
  const hand = table.hand;
  const mustWin = dSelf - 1 < -roundsAfter; // losing this round would lose the game
  const lam = roundsAfter === 0 || mustWin ? 0 : type.lambda;
  const cand = [];
  let maxFut = 0;
  for (const p of table.pairs) {
    if ((mask >> p.i) & 1 || (mask >> p.j) & 1) continue;
    const v = ev.pair(hand[p.i], hand[p.j], comm3);
    const fut = lam ? table.futureSum(mask | (1 << p.i) | (1 << p.j), roundsAfter) : 0;
    if (fut > maxFut) maxFut = fut;
    cand.push({ p, v, fut });
  }
  let best = null; let bu = -Infinity;
  for (const c of cand) {
    let u = pct(c.v);
    if (lam) {
      const loss = maxFut - c.fut;
      const spec = isSpecial(hand[c.p.i]) || isSpecial(hand[c.p.j]);
      u -= lam * loss * (spec ? type.specialMul : 1);
    }
    if (noise) u += noise * (rng() - 0.5);
    if (u > bu) { bu = u; best = c; }
  }
  return best ? { i: best.p.i, j: best.p.j, v: best.v } : null;
}

/** Posterior over TYPES from the revealed history. Returns array of weights (sum 1). */
function typePosterior(k, rng, sharp = 1) {
  const w = TYPES.map(() => 1);
  const h = k.history;
  if (!h.length) return w.map((x) => x / w.length);
  const ev = new Evaluator();
  const triples = futureTriples(k, 4, rng);
  const tau = 0.07 / sharp;
  for (let r = 0; r < h.length; r++) {
    const known = [];
    for (let t = r; t < h.length; t++) known.push(...h[t].opp);
    if (known.length < 4) continue; // no real choice visible
    const table = new HandTable(known, triples, ev);
    const comm3 = usable(h[r].comm, h[r].myBan);
    const actual = [0, 1]; // the pair played at r is the first two cards of `known`
    const roundsAfter = known.length / 2 - 1;
    // score diff from the opponent's view before round r
    let dOpp = 0;
    for (let t = 0; t < r; t++) dOpp += h[t].outcome === 'loss' ? 1 : h[t].outcome === 'win' ? -1 : 0;
    TYPES.forEach((type, ti) => {
      // softmax choice probability of the actual pair under this type
      const mustWin = dOpp - 1 < -(k.totalRounds - h[r].round);
      const lam = mustWin ? 0 : type.lambda;
      const us = [];
      let maxFut = 0;
      for (const p of table.pairs) {
        const fut = lam ? table.futureSum((1 << p.i) | (1 << p.j), roundsAfter) : 0;
        if (fut > maxFut) maxFut = fut;
        us.push({ p, fut, v: pct(ev.pair(known[p.i], known[p.j], comm3)) });
      }
      let z = 0; let pa = 0;
      for (const u of us) {
        const spec = isSpecial(known[u.p.i]) || isSpecial(known[u.p.j]);
        const util = u.v - (lam ? lam * (maxFut - u.fut) * (spec ? type.specialMul : 1) : 0);
        const e = Math.exp(util / tau);
        z += e;
        if (u.p.i === actual[0] && u.p.j === actual[1]) pa = e;
      }
      const like = 0.85 * (pa / z) + 0.15 / us.length;
      w[ti] *= like * us.length; // normalised so uninformative rounds keep weights near 1
    });
  }
  const s = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((x) => x / s);
}

/** Best strength my hand could reach with the community minus `ban` (used for ban analysis). */
function bestOf(hand, comm3, ev) {
  let best = -1;
  for (let i = 0; i < hand.length; i++) for (let j = i + 1; j < hand.length; j++) {
    const v = ev.pair(hand[i], hand[j], comm3); if (v > best) best = v;
  }
  return best;
}

/** P(the opponent bans "smartly" = the card that hurts my best hand most). */
function banSmartness(k) {
  let ps = 0.5; // prior
  const ev = new Evaluator();
  const h = k.history;
  for (let r = 0; r < h.length; r++) {
    if (h[r].oppBan == null) continue;
    const myThen = k.myHand.slice();
    for (let t = r; t < h.length; t++) myThen.push(...h[t].me);
    const vals = h[r].comm.map((b) => bestOf(myThen, usable(h[r].comm, b), ev));
    const min = Math.min(...vals);
    const argmins = vals.filter((v) => v === min).length;
    const hit = vals[h[r].comm.indexOf(h[r].oppBan)] === min;
    const pSmart = hit ? 0.85 : 0.15; const pRand = hit ? argmins / 4 : 1 - argmins / 4;
    ps = (ps * pSmart) / (ps * pSmart + (1 - ps) * pRand);
  }
  return Math.min(0.95, Math.max(0.05, ps));
}

/** Distribution of the opponent's (still hidden) ban over the 4 community cards. */
function predictOppBan(k, ev, smart) {
  const vals = k.comm.map((b) => bestOf(k.myHand, usable(k.comm, b), ev));
  const min = Math.min(...vals);
  const n = vals.filter((v) => v === min).length;
  return vals.map((v) => (1 - smart) / 4 + (v === min ? smart / n : 0));
}

module.exports = { TYPES, policyPick, typePosterior, banSmartness, predictOppBan, bestOf };
