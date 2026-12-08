/* Card data structures. Cards are immutable plain objects with a unique, stable id. */
(function (root) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;
  const C = isNode ? require('./constants') : root.SP.constants;

  function rankLabel(rank) { return C.RANK_LABEL[rank] || String(rank); }
  function normalId(suit, rank) { return suit + rankLabel(rank); }

  function createNormalCards() {
    const cards = [];
    for (const suit of C.SUITS) {
      for (const rank of C.RANKS) {
        cards.push(Object.freeze({ id: normalId(suit, rank), type: 'normal', suit, rank }));
      }
    }
    return cards;
  }

  function createSpecialCards() {
    const cards = [];
    for (let i = 1; i <= C.RULES.JOKER_COUNT; i++) cards.push(Object.freeze({ id: 'JOKER' + i, type: 'joker', suit: null, rank: null }));
    for (let i = 1; i <= C.RULES.MIRROR_COUNT; i++) cards.push(Object.freeze({ id: 'MIRROR' + i, type: 'mirror', suit: null, rank: null }));
    return cards;
  }

  const createAllCards = () => createNormalCards().concat(createSpecialCards());
  const isSpecial = (card) => card.type !== 'normal';
  const cardLabel = (card) => (card.type === 'normal' ? C.SUIT_SYMBOL[card.suit] + rankLabel(card.rank) : card.type === 'joker' ? 'Joker' : 'Mirror');
  /** Key used by the card asset map (images). Specials share one image per type. */
  const assetKey = (card) => (card.type === 'normal' ? card.id : card.type.toUpperCase());

  const api = { rankLabel, normalId, createNormalCards, createSpecialCards, createAllCards, isSpecial, cardLabel, assetKey };
  if (isNode) module.exports = api;
  else { root.SP = root.SP || {}; root.SP.cards = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
