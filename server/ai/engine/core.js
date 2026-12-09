'use strict';
/*
 * AI engine core: compact card codes, a fast exact hand evaluator for the ban rule
 * (2 personal + 3 usable community = exactly 5 cards), a seeded RNG and the reference
 * strength distribution used to turn hand strength into a 0..1 percentile.
 *
 * The fast evaluator gives the SAME ordering as shared/pokerEvaluator.js (verified in
 * tests/ai.test.js); it only exists because the AI evaluates hundreds of thousands of hands
 * per decision and the shared evaluator builds objects for every Joker variant.
 */
const { createNormalCards } = require('../../../shared/cards');
const { SUITS, RANKS } = require('../../../shared/constants');

// ---- card codes ---------------------------------------------------------------
// normal card = rank * 4 + suitIndex (rank 2..14 → codes 8..59); specials are 1 and 2.
const JOKER = 1;
const MIRROR = 2;
const SUIT_INDEX = { S: 0, H: 1, D: 2, C: 3 };
const NORMALS = createNormalCards();
const ID_OF = new Map(); // code -> normal card id
const CODE_OF = new Map(); // id -> code (normals)
for (const c of NORMALS) { const code = c.rank * 4 + SUIT_INDEX[c.suit]; ID_OF.set(code, c.id); CODE_OF.set(c.id, code); }
const ALL_NORMAL_CODES = NORMALS.map((c) => CODE_OF.get(c.id));

const codeOf = (card) => (card.type === 'joker' ? JOKER : card.type === 'mirror' ? MIRROR : CODE_OF.get(card.id));
const rankOf = (code) => code >> 2;
const suitOf = (code) => code & 3;
const isSpecial = (code) => code < 8;

// ---- 5-card scoring -------------------------------------------------------------
// value = category * 16^5 + tiebreak[0] * 16^4 + ... (same order as compareValues)
const CNT = new Int8Array(15);
const R = new Int8Array(5);
const S = new Int8Array(5);
function pack(cat, a = 0, b = 0, c = 0, d = 0, e = 0) { return ((((cat * 16 + a) * 16 + b) * 16 + c) * 16 + d) * 16 + e; }

/** Score the 5 cards currently in R / S (ranks / suits). */
function scoreRS() {
  // sort ranks descending (insertion sort on 5)
  for (let i = 1; i < 5; i++) { const v = R[i]; let j = i - 1; while (j >= 0 && R[j] < v) { R[j + 1] = R[j]; j--; } R[j + 1] = v; }
  const flush = S[0] === S[1] && S[0] === S[2] && S[0] === S[3] && S[0] === S[4];
  for (let i = 0; i < 5; i++) CNT[R[i]]++;
  // groups: (count, rank) sorted count desc, rank desc — ranks already desc, so a stable pass works
  let g1r = 0, g1n = 0, g2r = 0, g2n = 0, distinct = 0;
  const ks = [];
  for (let i = 0; i < 5; i++) {
    const r = R[i];
    if (i > 0 && R[i - 1] === r) continue;
    distinct++;
    const n = CNT[r];
    if (n > g1n) { g2r = g1r; g2n = g1n; g1r = r; g1n = n; } else if (n > g2n) { g2r = r; g2n = n; }
    if (n === 1) ks.push(r);
  }
  for (let i = 0; i < 5; i++) CNT[R[i]] = 0;
  let straightHigh = 0;
  if (distinct === 5) {
    if (R[0] - R[4] === 4) straightHigh = R[0];
    else if (R[0] === 14 && R[1] === 5 && R[2] === 4 && R[3] === 3 && R[4] === 2) straightHigh = 5;
  }
  if (g1n === 5) return pack(10, g1r);
  if (straightHigh && flush) return pack(straightHigh === 14 ? 9 : 8, straightHigh);
  if (g1n === 4) return pack(7, g1r, ks[0] || g2r);
  if (g1n === 3 && g2n === 2) return pack(6, g1r, g2r);
  if (flush) return pack(5, R[0], R[1], R[2], R[3], R[4]);
  if (straightHigh) return pack(4, straightHigh);
  if (g1n === 3) return pack(3, g1r, ks[0], ks[1]);
  if (g1n === 2 && g2n === 2) return pack(2, g1r, g2r, ks[0]);
  if (g1n === 2) return pack(1, g1r, ks[0], ks[1], ks[2]);
  return pack(0, R[0], R[1], R[2], R[3], R[4]);
}

function score5(c0, c1, c2, c3, c4) {
  R[0] = c0 >> 2; R[1] = c1 >> 2; R[2] = c2 >> 2; R[3] = c3 >> 2; R[4] = c4 >> 2;
  S[0] = c0 & 3; S[1] = c1 & 3; S[2] = c2 & 3; S[3] = c3 & 3; S[4] = c4 & 3;
  return scoreRS();
}

/**
 * Strength of personal pair (a, b) with exactly 3 usable community cards.
 * Joker: tries every rank; the suit only matters when every other normal card shares one
 * suit (otherwise no flush is possible), so 13 tries are exact (the shared evaluator tries 52).
 */
function evalPairRaw(a, b, x, y, z) {
  if (a > b) { const t = a; a = b; b = t; } // specials first
  if (a === JOKER) {
    const mirror = b === MIRROR;
    const s0 = y & 3;
    let suit = 0;
    if ((x & 3) === s0 && (z & 3) === s0 && (mirror || (b & 3) === s0)) suit = s0;
    let best = -1;
    for (let r = 2; r <= 14; r++) {
      const t = r * 4 + suit;
      const v = score5(t, mirror ? t : b, x, y, z);
      if (v > best) best = v;
    }
    return best;
  }
  if (a === MIRROR) return score5(b, b, x, y, z); // mirror copies the other card
  return score5(a, b, x, y, z);
}

/** Per-decision memo of pair strengths. comm must be 3 codes. */
class Evaluator {
  constructor() { this.cache = new Map(); this.calls = 0; }
  pair(a, b, comm) {
    let x = comm[0], y = comm[1], z = comm[2], t;
    if (x > y) { t = x; x = y; y = t; }
    if (y > z) { t = y; y = z; z = t; }
    if (x > y) { t = x; x = y; y = t; }
    const lo = a < b ? a : b, hi = a < b ? b : a;
    const key = (((lo * 64 + hi) * 64 + x) * 64 + y) * 64 + z;
    let v = this.cache.get(key);
    if (v === undefined) { v = evalPairRaw(lo, hi, x, y, z); this.cache.set(key, v); this.calls++; }
    return v;
  }
}

/** Value of a shared-evaluator result in the same packed scale (for verification). */
const packResult = (res) => pack(res.category, ...res.tiebreak);
const categoryOf = (v) => Math.floor(v / 1048576);

// ---- RNG ------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffleInPlace(a, rng) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
function pairsOf(arr) {
  const out = [];
  for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) out.push([arr[i], arr[j]]);
  return out;
}

// ---- reference strength distribution ---------------------------------------------
// "Typical good submission": best pair of 8 random normal cards with 3 random community cards.
// Built once with a fixed seed. pct(v) maps any strength to 0..1 against it.
const REF = (() => {
  const rng = mulberry32(20261209);
  const out = [];
  for (let i = 0; i < 3000; i++) {
    const deck = shuffleInPlace(ALL_NORMAL_CODES.slice(), rng);
    const hand = deck.slice(0, 8); const comm = deck.slice(8, 11);
    let best = -1;
    for (let a = 0; a < 8; a++) for (let b = a + 1; b < 8; b++) { const v = evalPairRaw(hand[a], hand[b], comm[0], comm[1], comm[2]); if (v > best) best = v; }
    out.push(best);
  }
  return Float64Array.from(out).sort();
})();
function pct(v) {
  let lo = 0, hi = REF.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (REF[m] < v) lo = m + 1; else hi = m; }
  let eq = lo; while (eq < REF.length && REF[eq] === v) eq++;
  return (lo + (eq - lo) / 2) / REF.length;
}

module.exports = {
  JOKER, MIRROR, SUITS, RANKS, ID_OF, CODE_OF, ALL_NORMAL_CODES,
  codeOf, rankOf, suitOf, isSpecial, score5, evalPairRaw, Evaluator, pack, packResult, categoryOf,
  mulberry32, shuffleInPlace, pairsOf, pct,
};
