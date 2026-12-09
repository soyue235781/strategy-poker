'use strict';
/*
 * Dynamic card / hand value and whole-game win probability.
 *
 * Card value is NOT a fixed number per rank. A hand is valued by what its cards can still DO:
 *   q(pair)   = average strength percentile of that pair over sampled future usable community
 *               triples drawn from the cards still unseen (so card counting, suits, straights,
 *               pairs/trips in hand and Joker/Mirror synergy are all measured, not guessed).
 *   future(H) = the q values of a greedy best matching of H into the pairs it will play later.
 *   cost of spending a pair now = how much future(H) drops without it (opportunity cost of the
 *   COMBINATION, so breaking a pair/trip or spending Joker+Mirror together is priced correctly).
 *
 * gameWin() turns "score difference now + per-round win chances later" into the probability of
 * winning the whole game (early-end rule included: the leader wins once the lead exceeds the
 * rounds left, which is exactly when later rounds stop mattering).
 */
const { pct } = require('./core');

class HandTable {
  /**
   * @param {number[]} hand card codes
   * @param {number[][]} triples sampled future usable triples
   * @param {Evaluator} ev
   */
  constructor(hand, triples, ev) {
    this.hand = hand;
    const n = hand.length;
    this.n = n;
    this.pairs = []; // {i, j, q}
    this.q = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let s = 0;
        for (const t of triples) s += pct(ev.pair(hand[i], hand[j], t));
        const q = triples.length ? s / triples.length : 0.5;
        this.q[i * n + j] = q; this.q[j * n + i] = q;
        this.pairs.push({ i, j, q });
      }
    }
    this.sorted = this.pairs.slice().sort((a, b) => b.q - a.q);
  }

  /** q-values of a greedy matching of the cards NOT in usedMask, at most `count` pairs. */
  future(usedMask, count) {
    const out = [];
    if (count <= 0) return out;
    let used = usedMask;
    for (const p of this.sorted) {
      if ((used >> p.i) & 1 || (used >> p.j) & 1) continue;
      out.push(p.q);
      used |= (1 << p.i) | (1 << p.j);
      if (out.length >= count) break;
    }
    return out;
  }

  /** Sum of future() — a scalar "remaining hand strength". */
  futureSum(usedMask, count) { let s = 0; for (const q of this.future(usedMask, count)) s += q; return s; }
}

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

/** Per-round win probabilities for my future pairs against an opponent whose average q is oppAvg. */
function roundProbs(myQs, oppAvg, kappa) {
  return myQs.map((q) => clamp(0.5 + kappa * (q - oppAvg), 0.03, 0.97));
}

/**
 * P(win game) + 0.5 * P(draw) from score difference d with independent future rounds.
 * probs[i] = P(win round i); a lost round is the complement (draws in future rounds are rare and
 * folded into losses/wins symmetrically by ignoring them).
 */
function gameWin(d, probs) {
  const n = probs.length;
  // dist over final difference, offset by n
  let dist = new Float64Array(2 * n + 1); dist[n] = 1;
  for (const p of probs) {
    const next = new Float64Array(2 * n + 1);
    for (let x = 0; x <= 2 * n; x++) {
      const v = dist[x]; if (!v) continue;
      if (x + 1 <= 2 * n) next[x + 1] += v * p;
      if (x - 1 >= 0) next[x - 1] += v * (1 - p);
    }
    dist = next;
  }
  let w = 0;
  for (let x = 0; x <= 2 * n; x++) {
    const fd = d + (x - n);
    if (fd > 0) w += dist[x]; else if (fd === 0) w += dist[x] * 0.5;
  }
  return w;
}

/** Whether the game is already decided after a round with score diff d and `left` rounds left. */
const decided = (d, left) => Math.abs(d) > left || left === 0;

module.exports = { HandTable, roundProbs, gameWin, decided, clamp };
