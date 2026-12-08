'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAllCards, createNormalCards, createSpecialCards } = require('../shared/cards');
const { dealGame, secureShuffle } = require('../server/game/Deck');
const E = require('../shared/pokerEvaluator');
const { cards } = require('./helpers');

test('56 cards: 52 normal + 2 joker + 2 mirror, all ids unique', () => {
  const all = createAllCards();
  assert.equal(all.length, 56);
  assert.equal(createNormalCards().length, 52);
  const sp = createSpecialCards();
  assert.equal(sp.filter((c) => c.type === 'joker').length, 2);
  assert.equal(sp.filter((c) => c.type === 'mirror').length, 2);
  assert.equal(new Set(all.map((c) => c.id)).size, 56);
  const combos = new Set(createNormalCards().map((c) => c.suit + c.rank));
  assert.equal(combos.size, 52);
});

test('deal: 14 cards each, 1 joker + 1 mirror each, 28 community, no overlap, specials not in deck', () => {
  for (let i = 0; i < 20; i++) {
    const { hands, communityDeck } = dealGame(secureShuffle);
    assert.equal(hands[0].length, 14);
    assert.equal(hands[1].length, 14);
    for (const h of hands) {
      assert.equal(h.filter((c) => c.type === 'joker').length, 1);
      assert.equal(h.filter((c) => c.type === 'mirror').length, 1);
      assert.equal(h.filter((c) => c.type === 'normal').length, 12);
    }
    assert.equal(communityDeck.length, 28);
    assert.ok(communityDeck.every((c) => c.type === 'normal'));
    const ids = [...hands[0], ...hands[1], ...communityDeck].map((c) => c.id);
    assert.equal(new Set(ids).size, 56);
    assert.notEqual(hands[0].find((c) => c.type === 'joker').id, hands[1].find((c) => c.type === 'joker').id);
  }
});

test('shuffle actually randomizes', () => {
  const a = dealGame(secureShuffle).communityDeck.map((c) => c.id).join();
  const b = dealGame(secureShuffle).communityDeck.map((c) => c.id).join();
  assert.notEqual(a, b);
});

test('special-card evaluation never mutates cards or the deck', () => {
  const { hands, communityDeck } = dealGame();
  const snapshot = JSON.stringify([hands, communityDeck]);
  const joker = hands[0].find((c) => c.type === 'joker');
  const mirror = hands[0].find((c) => c.type === 'mirror');
  E.evaluateSubmission([joker, mirror], communityDeck.slice(0, 4));
  assert.equal(JSON.stringify([hands, communityDeck]), snapshot);
  assert.equal(joker.id, 'JOKER1');
  assert.equal(cards('JOKER1')[0].rank, null);
});
