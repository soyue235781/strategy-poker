/*
 * Special card (Joker / Mirror) resolution.
 * Produces every possible "resolved" form of a 2-card personal submission.
 * Resolved cards keep the ORIGINAL card id; originals are never mutated.
 */
(function (root) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;
  const C = isNode ? require('./constants') : root.SP.constants;

  const resolvedNormal = (c) => ({ id: c.id, suit: c.suit, rank: c.rank, origin: 'normal' });

  /** All 52 targets a Joker may become, in a fixed deterministic order. */
  function jokerTargets() {
    const out = [];
    for (const suit of C.SUITS) for (let i = C.RANKS.length - 1; i >= 0; i--) out.push({ suit, rank: C.RANKS[i] });
    return out;
  }

  /**
   * @param {Array} personal exactly the submitted personal cards (original card objects)
   * @returns {Array<{cards: Array, transforms: {joker: ?object, mirror: ?object}}>}
   */
  function resolveVariants(personal) {
    const jokers = personal.filter((c) => c.type === 'joker');
    const mirrors = personal.filter((c) => c.type === 'mirror');
    const normals = personal.filter((c) => c.type === 'normal');
    if (jokers.length > 1 || mirrors.length > 1) throw new Error('Unsupported special card combination');

    if (!jokers.length && !mirrors.length) {
      return [{ cards: normals.map(resolvedNormal), transforms: { joker: null, mirror: null } }];
    }
    const joker = jokers[0];
    const mirror = mirrors[0];

    if (mirror && !joker) {
      const src = normals[0];
      if (!src) throw new Error('Mirror needs another personal card to copy');
      return [{
        cards: [resolvedNormal(src), { id: mirror.id, suit: src.suit, rank: src.rank, origin: 'mirror', copyOf: src.id }],
        transforms: { joker: null, mirror: { id: mirror.id, copyOf: src.id, as: { suit: src.suit, rank: src.rank } } },
      }];
    }

    const variants = [];
    for (const t of jokerTargets()) {
      const cards = [{ id: joker.id, suit: t.suit, rank: t.rank, origin: 'joker' }];
      const transforms = { joker: { id: joker.id, as: { suit: t.suit, rank: t.rank } }, mirror: null };
      if (mirror) {
        cards.push({ id: mirror.id, suit: t.suit, rank: t.rank, origin: 'mirror', copyOf: joker.id });
        transforms.mirror = { id: mirror.id, copyOf: joker.id, as: { suit: t.suit, rank: t.rank } };
      } else {
        cards.push(resolvedNormal(normals[0]));
      }
      variants.push({ cards, transforms });
    }
    return variants;
  }

  const api = { resolveVariants, jokerTargets };
  if (isNode) module.exports = api;
  else { root.SP = root.SP || {}; root.SP.specialCards = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
