'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../shared/pokerEvaluator');
const { cards, rs, card } = require('./helpers');

const five = (ids) => E.evaluateFive(rs(ids));
const sub = (personal, community) => E.evaluateSubmission(cards(personal), cards(community));

test('all 11 hand categories are detected', () => {
  const cases = {
    FIVE_OF_A_KIND: 'SK HK DK CK SK', // duplicate suit/rank allowed via copies
    ROYAL_FLUSH: 'S10 SJ SQ SK SA',
    STRAIGHT_FLUSH: 'H5 H6 H7 H8 H9',
    FOUR_OF_A_KIND: 'S9 H9 D9 C9 S2',
    FULL_HOUSE: 'S9 H9 D9 C4 S4',
    FLUSH: 'S2 S5 S9 SJ SK',
    STRAIGHT: 'S5 H6 D7 C8 S9',
    THREE_OF_A_KIND: 'S9 H9 D9 C4 S2',
    TWO_PAIR: 'S9 H9 D4 C4 S2',
    ONE_PAIR: 'S9 H9 D4 C3 S2',
    HIGH_CARD: 'S9 H7 D4 C3 S2',
  };
  const order = Object.keys(cases);
  const cats = order.map((k) => E.evaluateFive(rs(cases[k])).category);
  order.forEach((k, i) => assert.equal(E.HAND_RANKS[i].key, k));
  assert.deepEqual(cats, E.HAND_RANKS.map((h) => h.category));
});

test('wheel A-2-3-4-5 is a straight with high card 5', () => {
  const v = five('SA H2 D3 C4 S5');
  assert.equal(v.category, 4);
  assert.deepEqual(v.tiebreak, [5]);
});

test('10-J-Q-K-A is a straight with high card A; same suit is Royal Flush', () => {
  assert.deepEqual(five('S10 HJ DQ CK SA'), { category: 4, tiebreak: [14] });
  assert.equal(five('S10 SJ SQ SK SA').category, 9);
});

test('wrap-around K-A-2-3-4 is NOT a straight', () => {
  assert.equal(five('SK HA D2 C3 S4').category, 0);
});

test('wheel loses to 6-high straight; straight flush wheel compares by 5', () => {
  assert.ok(E.compareValues(five('S2 H3 D4 C5 S6'), five('SA H2 D3 C4 S5')) > 0);
  assert.deepEqual(five('SA S2 S3 S4 S5'), { category: 8, tiebreak: [5] });
});

test('kicker comparison within the same category', () => {
  assert.ok(E.compareValues(five('S9 H9 DA C3 S2'), five('D9 C9 SK H3 H2')) > 0); // pair 9 kicker A vs K
  assert.ok(E.compareValues(five('S9 H9 D9 CK S2'), five('D9 C9 H9 CQ H2')) > 0);
  assert.ok(E.compareValues(five('SK HK D4 C4 S2'), five('SQ HQ DJ CJ S2')) > 0); // two pair
  assert.ok(E.compareValues(five('S9 H9 D9 C4 S4'), five('S8 H8 D8 CA SA')) > 0); // full house by triple
  assert.ok(E.compareValues(five('S2 S5 S9 SJ SA'), five('H2 H5 H9 HJ HK')) > 0); // flush high card
  assert.ok(E.compareValues(five('S9 H5 D4 C3 S2'), five('S8 H5 D4 C3 S2')) > 0); // high card
});

test('identical hands tie regardless of suit', () => {
  assert.equal(E.compareValues(five('S9 H9 DA C3 S2'), five('D9 C9 HA S3 H2')), 0);
});

test('best 5 of 6 is chosen', () => {
  const res = sub('S2 H2', 'D2 C2 SK H7'); // four 2s
  assert.equal(res.key, 'FOUR_OF_A_KIND');
  assert.deepEqual(res.tiebreak, [2, 13]);
  assert.equal(res.cards.length, 5);
  assert.equal(res.unused.length, 1);
  assert.equal(res.unused[0].id, 'H7');
});

test('joker is converted optimally (example from the spec: four Kings)', () => {
  const res = sub('DK JOKER1', 'SK HK D7 C3');
  assert.equal(res.key, 'FOUR_OF_A_KIND');
  assert.deepEqual(res.transforms.joker.as.rank, 13);
});

test('joker can complete five of a kind via mirror (Joker + Mirror)', () => {
  const res = sub('JOKER1 MIRROR1', 'SK HK DK C3');
  assert.equal(res.key, 'FIVE_OF_A_KIND');
  assert.deepEqual(res.tiebreak, [13]);
  assert.equal(res.transforms.joker.as.rank, 13);
  assert.equal(res.transforms.mirror.as.rank, 13);
  assert.equal(res.transforms.mirror.as.suit, res.transforms.joker.as.suit);
  assert.equal(res.transforms.mirror.copyOf, 'JOKER1');
});

test('joker picks the best possible hand including royal flush', () => {
  const res = sub('JOKER1 S2', 'SA SK SQ SJ');
  assert.equal(res.key, 'ROYAL_FLUSH');
  assert.deepEqual(res.transforms.joker.as, { suit: 'S', rank: 10 });
});

test('joker may become a card identical to one already on the table', () => {
  const res = sub('JOKER1 S2', 'SK HK DK CK');
  assert.equal(res.key, 'FIVE_OF_A_KIND');
});

test('mirror copies rank and suit of the other personal card, ids stay distinct', () => {
  const res = sub('SA MIRROR1', 'S2 S3 S4 H9');
  const aces = res.cards.filter((c) => c.rank === 14);
  assert.equal(aces.length, 2);
  assert.ok(aces.every((c) => c.suit === 'S'));
  assert.deepEqual(aces.map((c) => c.id).sort(), ['MIRROR1', 'SA']);
  assert.equal(res.transforms.mirror.copyOf, 'SA');
  assert.equal(res.key, 'FLUSH');
});

test('duplicate (copied) cards count as independent cards, e.g. pair of identical cards', () => {
  const res = sub('SA MIRROR1', 'D2 C5 H8 DJ');
  assert.equal(res.key, 'ONE_PAIR');
});

test('mirror cannot copy community cards (resolves only from the personal card)', () => {
  const res = sub('S2 MIRROR1', 'SA SK SQ SJ'); // copy of S2, not of any community card
  assert.deepEqual(res.transforms.mirror.as, { suit: 'S', rank: 2 });
});

test('evaluation is deterministic and does not mutate inputs', () => {
  const p = cards('JOKER1 MIRROR1');
  const c = cards('S4 H9 D9 C2');
  const before = JSON.stringify([p, c]);
  const a = E.evaluateSubmission(p, c);
  const b = E.evaluateSubmission(p, c);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify([p, c]), before);
  assert.equal(card('JOKER1').rank, null);
});

test('result exposes original ids and transformation info', () => {
  const res = sub('JOKER2 H3', 'S3 D3 C9 C2');
  assert.ok(res.cardIds.every((id) => typeof id === 'string'));
  assert.ok(res.order >= 1 && res.order <= 11);
  assert.ok('joker' in res.transforms && 'mirror' in res.transforms);
});
