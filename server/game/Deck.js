'use strict';
const crypto = require('crypto');
const { createNormalCards, createSpecialCards } = require('../../shared/cards');
const { RULES } = require('../../shared/constants');

/** Fisher–Yates shuffle using a CSPRNG. Returns a new array. */
function secureShuffle(items) {
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Deal a new game.
 * Each player: NORMAL_PER_PLAYER random normal cards + 1 Joker + 1 Mirror.
 * Remaining normal cards form the shared community deck. Specials never enter it.
 * @param {(arr:Array)=>Array} shuffle injectable for deterministic tests
 */
function dealGame(shuffle = secureShuffle) {
  const normals = shuffle(createNormalCards());
  const specials = createSpecialCards();
  const jokers = specials.filter((c) => c.type === 'joker');
  const mirrors = specials.filter((c) => c.type === 'mirror');
  const n = RULES.NORMAL_PER_PLAYER;
  const hands = [0, 1].map((seat) => normals.slice(seat * n, (seat + 1) * n).concat([jokers[seat], mirrors[seat]]));
  const communityDeck = normals.slice(2 * n);
  return { hands, communityDeck };
}

module.exports = { secureShuffle, dealGame };
