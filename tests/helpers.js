'use strict';
const { createAllCards } = require('../shared/cards');

const ALL = new Map(createAllCards().map((c) => [c.id, c]));
/** card('SA') -> the real card object. */
const card = (id) => { if (!ALL.has(id)) throw new Error('unknown card ' + id); return ALL.get(id); };
const cards = (ids) => ids.split(/\s+/).filter(Boolean).map(card);
/** Plain resolved card for evaluateFive: r('SA') */
const r = (id) => { const c = card(id); return { id: c.id, suit: c.suit, rank: c.rank }; };
const rs = (ids) => ids.split(/\s+/).filter(Boolean).map(r);

module.exports = { card, cards, r, rs };
