/*
 * Poker hand evaluator — pure, deterministic, no UI / network dependencies.
 * Used by the server (authoritative) and the browser (preview only).
 */
(function (root) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;
  const C = isNode ? require('./constants') : root.SP.constants;
  const S = isNode ? require('./specialCards') : root.SP.specialCards;

  const CAT = Object.fromEntries(C.HAND_RANKS.map((h) => [h.key, h.category]));
  const BY_CATEGORY = Object.fromEntries(C.HAND_RANKS.map((h) => [h.category, h]));

  /** Evaluate exactly 5 resolved cards -> { category, tiebreak:number[] }. */
  function evaluateFive(cards) {
    if (cards.length !== 5) throw new Error('evaluateFive needs exactly 5 cards');
    const ranks = cards.map((c) => c.rank).sort((a, b) => b - a);
    const counts = new Map();
    for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
    // groups sorted by count desc, then rank desc
    const groups = [...counts.entries()].map(([rank, n]) => ({ rank, n })).sort((a, b) => b.n - a.n || b.rank - a.rank);

    const flush = cards.every((c) => c.suit === cards[0].suit);
    let straightHigh = 0;
    if (groups.length === 5) {
      if (ranks[0] - ranks[4] === 4) straightHigh = ranks[0];
      else if (ranks[0] === 14 && ranks[1] === 5 && ranks[2] === 4 && ranks[3] === 3 && ranks[4] === 2) straightHigh = 5; // wheel
    }
    const top = groups[0];
    if (top.n === 5) return { category: CAT.FIVE_OF_A_KIND, tiebreak: [top.rank] };
    if (straightHigh && flush) return { category: straightHigh === 14 ? CAT.ROYAL_FLUSH : CAT.STRAIGHT_FLUSH, tiebreak: [straightHigh] };
    if (top.n === 4) return { category: CAT.FOUR_OF_A_KIND, tiebreak: [top.rank, groups[1].rank] };
    if (top.n === 3 && groups[1].n === 2) return { category: CAT.FULL_HOUSE, tiebreak: [top.rank, groups[1].rank] };
    if (flush) return { category: CAT.FLUSH, tiebreak: ranks };
    if (straightHigh) return { category: CAT.STRAIGHT, tiebreak: [straightHigh] };
    if (top.n === 3) return { category: CAT.THREE_OF_A_KIND, tiebreak: [top.rank, groups[1].rank, groups[2].rank] };
    if (top.n === 2 && groups[1].n === 2) return { category: CAT.TWO_PAIR, tiebreak: [top.rank, groups[1].rank, groups[2].rank] };
    if (top.n === 2) return { category: CAT.ONE_PAIR, tiebreak: [top.rank, groups[1].rank, groups[2].rank, groups[3].rank] };
    return { category: CAT.HIGH_CARD, tiebreak: ranks };
  }

  /** Compare two evaluation values. >0 a wins, <0 b wins, 0 tie. */
  function compareValues(a, b) {
    if (a.category !== b.category) return a.category - b.category;
    const n = Math.max(a.tiebreak.length, b.tiebreak.length);
    for (let i = 0; i < n; i++) {
      const d = (a.tiebreak[i] || 0) - (b.tiebreak[i] || 0);
      if (d !== 0) return d;
    }
    return 0;
  }

  /** Every 5-card subset of `cards`, in a fixed order. */
  function combinations5(cards) {
    const out = [];
    const n = cards.length;
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++)
      for (let d = c + 1; d < n; d++) for (let e = d + 1; e < n; e++) out.push([cards[a], cards[b], cards[c], cards[d], cards[e]]);
    return out;
  }

  /**
   * Full evaluation of a personal submission against the community cards.
   * Brute force over every Joker transformation and every 5-card combination.
   * @param {Array} personal submitted personal cards (normal / joker / mirror)
   * @param {Array} community community cards (normal)
   */
  function evaluateSubmission(personal, community) {
    const comm = community.map((c) => ({ id: c.id, suit: c.suit, rank: c.rank, origin: 'normal', from: 'community' }));
    let best = null;
    for (const variant of S.resolveVariants(personal)) {
      const all = variant.cards.map((c) => Object.assign({ from: 'personal' }, c)).concat(comm);
      for (const five of combinations5(all)) {
        const value = evaluateFive(five);
        if (!best || compareValues(value, best.value) > 0) best = { value, five, all, transforms: variant.transforms };
      }
    }
    const ids = new Set(best.five.map((c) => c.id));
    const t = best.transforms;
    const transforms = {
      joker: t.joker ? Object.assign({ used: ids.has(t.joker.id) }, t.joker) : null,
      mirror: t.mirror ? Object.assign({ used: ids.has(t.mirror.id) }, t.mirror) : null,
    };
    const meta = BY_CATEGORY[best.value.category];
    return {
      category: best.value.category,
      key: meta.key,
      name: meta.name,
      nameKo: meta.nameKo,
      order: C.HAND_RANKS.indexOf(meta) + 1, // 1 = strongest, 11 = weakest
      total: C.HAND_RANKS.length,
      tiebreak: best.value.tiebreak.slice(),
      cards: best.five.map((c) => Object.assign({}, c)),
      cardIds: best.five.map((c) => c.id),
      unused: best.all.filter((c) => !ids.has(c.id)).map((c) => Object.assign({}, c)),
      transforms,
    };
  }

  /** Compare two evaluateSubmission results. */
  const compareResults = (a, b) => compareValues(a, b);

  /**
   * Ban rule: the community cards a player may use = this round's 4 minus the one the
   * OPPONENT banned (a card I banned myself stays usable for me). Always 3 cards.
   */
  function usableCommunity(community, bannedByOpponent) {
    return community.filter((c) => c.id !== bannedByOpponent);
  }

  /** Round evaluation under the ban rule: usable community (3) + personal (2) = exactly 5 cards. */
  function evaluateWithBan(personal, community, bannedByOpponent) {
    return evaluateSubmission(personal, usableCommunity(community, bannedByOpponent));
  }

  const api = { evaluateFive, evaluateSubmission, evaluateWithBan, usableCommunity, compareValues, compareResults, combinations5, HAND_RANKS: C.HAND_RANKS };
  if (isNode) module.exports = api;
  else { root.SP = root.SP || {}; root.SP.pokerEvaluator = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
