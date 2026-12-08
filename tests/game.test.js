'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Game = require('../server/game/Game');
const Room = require('../server/game/Room');
const { GameError } = require('../server/utils/errors');
const { cards } = require('./helpers');

/** Overwrite the current round's community cards and both hands (white-box). */
function rig(game, comm, h0, h1) {
  const n = (game.round - 1) * 4;
  game.communityDeck.splice(n, 4, ...cards(comm));
  game.hands[0] = cards(h0);
  game.hands[1] = cards(h1);
}
// Fixed scenarios: seat0 pair of aces beats seat1's high card; and vice versa.
const SCEN = {
  W: ['S2 H5 D9 CJ', 'SA HA SK HK', 'D3 C7 D4 C8'],
  L: ['S2 H5 D9 CJ', 'D3 C7 D4 C8', 'SA HA SK HK'],
  D: ['S2 H5 D9 CJ', 'SA HA SK HK', 'DA CA DK CK'],
};
const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof GameError && e.code === code);

/** Play a W/L/D sequence from seat 0's perspective; returns the game. */
function playSeq(seq) {
  const g = new Game();
  for (const ch of seq) {
    if (g.isOver()) break;
    const [comm, h0, h1] = SCEN[ch];
    rig(g, comm, h0, h1);
    g.submit(0, [g.hands[0][0].id, g.hands[0][1].id]);
    g.submit(1, [g.hands[1][0].id, g.hands[1][1].id]);
    if (!g.isOver()) { g.nextRound(0); g.nextRound(1); }
  }
  return g;
}

test('initial state: round 1 in CARD_SELECTION with 14-card hands', () => {
  const g = new Game();
  assert.equal(g.state, 'CARD_SELECTION');
  assert.equal(g.round, 1);
  assert.equal(g.hands[0].length, 14);
  assert.equal(g.currentCommunity().length, 4);
});

test('seven draw rounds -> plays all 7 rounds and ends in a draw', () => {
  const g = playSeq('DDDDDDD');
  assert.equal(g.state, 'GAME_OVER');
  assert.equal(g.round, 7);
  assert.deepEqual(g.scores, [0, 0]);
  assert.equal(g.winner, null);
  assert.equal(g.viewFor(0).result.winner, 'draw');
});

test('early termination follows (score diff > remaining rounds)', () => {
  const cases = [
    ['WWWW', true, 4, 0], // 4:0 after 4
    ['DDWWW', true, 5, 0], // 3:0 after 5
    ['WWWLD', false, 6, null], // 3:1 after 5 -> continues (round 6 now open)
    ['WLWLWW', true, 6, 0], // 4:2 after 6
    ['WWLLWD', false, 7, null], // 3:2 after 6 -> continues (round 7 now open)
    ['LLLL', true, 4, 1],
  ];
  for (const [seq, over, round, winner] of cases) {
    const g = playSeq(seq);
    assert.equal(g.isOver(), over, seq);
    assert.equal(g.round, round, seq);
    if (over) assert.equal(g.winner, winner, seq);
  }
});

test('final result by score at round 7 (win)', () => {
  const g = playSeq('WLWLWLW'); // 4:3, never decided early
  assert.equal(g.round, 7);
  assert.equal(g.winner, 0);
  assert.deepEqual(g.scores, [4, 3]);
});

test('one round: winner gets exactly 1 point, loser 0, draw 0:0', () => {
  assert.deepEqual(playSeq('W').scores, [1, 0]);
  assert.deepEqual(playSeq('L').scores, [0, 1]);
  assert.deepEqual(playSeq('D').scores, [0, 0]);
});

test('first submit reveals nothing; reveal only after both submit', () => {
  const g = new Game();
  const a = g.submit(0, [g.hands[0][0].id, g.hands[0][1].id]);
  assert.equal(a.revealed, false);
  assert.equal(g.state, 'WAITING_FOR_OPPONENT');
  assert.equal(g.history.length, 0);
  const v1 = g.viewFor(1);
  assert.equal(v1.opponent.submitted, true);
  assert.equal(v1.history.length, 0);
  assert.equal(g.viewFor(0).mySubmission.length, 2);
  const b = g.submit(1, [g.hands[1][0].id, g.hands[1][1].id]);
  assert.equal(b.revealed, true);
  assert.equal(g.state === 'ROUND_RESULT' || g.state === 'GAME_OVER', true);
  assert.equal(g.history.length, 1);
});

test('hidden information is never in a player view', () => {
  const g = new Game();
  g.submit(1, [g.hands[1][0].id, g.hands[1][1].id]); // opponent committed but not revealed
  const json = JSON.stringify(g.viewFor(0));
  for (const c of g.hands[1]) assert.ok(!json.includes(`"${c.id}"`), 'leaked opponent card ' + c.id);
  for (const c of g.communityDeck.slice(4)) assert.ok(!json.includes(`"${c.id}"`), 'leaked future community card ' + c.id);
  assert.ok(!json.includes('pending') && !json.includes('communityDeck'));
  const view = g.viewFor(0);
  assert.deepEqual(Object.keys(view.opponent).sort(), ['cardsLeft', 'hasJoker', 'hasMirror', 'submitted']);
});

test('duplicate / invalid submissions are rejected without changing state', () => {
  const g = new Game();
  const mine = g.hands[0].map((c) => c.id);
  const theirs = g.hands[1].find((c) => c.type === 'normal').id;
  throwsCode(() => g.submit(0, [mine[0]]), 'BAD_SUBMISSION');
  throwsCode(() => g.submit(0, [mine[0], mine[1], mine[2]]), 'BAD_SUBMISSION');
  throwsCode(() => g.submit(0, [mine[0], mine[0]]), 'BAD_SUBMISSION');
  throwsCode(() => g.submit(0, [mine[0], theirs]), 'CARD_NOT_OWNED');
  throwsCode(() => g.submit(0, [mine[0], 'ZZ']), 'CARD_NOT_OWNED');
  throwsCode(() => g.submit(0, [mine[0], 5]), 'BAD_SUBMISSION');
  throwsCode(() => g.submit(0, 'SA'), 'BAD_SUBMISSION');
  assert.equal(g.state, 'CARD_SELECTION');
  g.submit(0, [mine[0], mine[1]]);
  throwsCode(() => g.submit(0, [mine[2], mine[3]]), 'ALREADY_SUBMITTED');
  assert.deepEqual(g.pending[0], [mine[0], mine[1]]);
});

test('used cards are removed and cannot be reused; scores are not duplicated', () => {
  const g = new Game();
  const used0 = [g.hands[0][0].id, g.hands[0][1].id];
  g.submit(0, used0);
  g.submit(1, [g.hands[1][0].id, g.hands[1][1].id]);
  const scoresAfter = g.scores.slice();
  assert.equal(g.hands[0].length, 12);
  assert.ok(g.hands[0].every((c) => !used0.includes(c.id)));
  throwsCode(() => g.submit(0, used0), 'BAD_PHASE'); // round already resolved
  if (!g.isOver()) {
    g.nextRound(0); g.nextRound(1);
    throwsCode(() => g.submit(0, used0), 'CARD_NOT_OWNED');
  }
  assert.deepEqual(g.scores.length === 2 && scoresAfter, scoresAfter);
});

test('nextRound is idempotent and requires both players', () => {
  const g = new Game();
  rig(g, ...SCEN.D);
  g.submit(0, [g.hands[0][0].id, g.hands[0][1].id]);
  g.submit(1, [g.hands[1][0].id, g.hands[1][1].id]);
  g.nextRound(0); g.nextRound(0); g.nextRound(0);
  assert.equal(g.round, 1);
  assert.equal(g.state, 'ROUND_RESULT');
  g.nextRound(1);
  assert.equal(g.round, 2);
  assert.equal(g.state, 'CARD_SELECTION');
  throwsCode(() => g.nextRound(0), 'BAD_PHASE'); // stale / duplicate request after advancing
  assert.equal(g.round, 2);
});

test('using Joker/Mirror does not consume normal cards or alter the community deck', () => {
  const g = new Game();
  const deckBefore = g.communityDeck.map((c) => c.id).join();
  const j = g.hands[0].find((c) => c.type === 'joker').id;
  const m = g.hands[0].find((c) => c.type === 'mirror').id;
  g.submit(0, [j, m]);
  g.submit(1, [g.hands[1][0].id, g.hands[1][1].id]);
  assert.equal(g.communityDeck.map((c) => c.id).join(), deckBefore);
  assert.equal(g.hands[0].length, 12);
  assert.equal(g.hands[0].filter((c) => c.type === 'normal').length, 12);
  const rec = g.viewFor(0).specialsUsed.filter((s) => s.who === 'me');
  assert.equal(rec.length, 2);
});

test('property: random full games always obey round limit, scoring and early end', () => {
  for (let n = 0; n < 200; n++) {
    const g = new Game();
    const seen = new Set();
    while (!g.isOver()) {
      assert.ok(g.round <= 7);
      for (const c of g.currentCommunity()) { assert.ok(!seen.has(c.id)); seen.add(c.id); }
      for (const seat of [0, 1]) {
        const hand = g.hands[seat];
        const i = Math.floor(Math.random() * hand.length);
        let j = Math.floor(Math.random() * (hand.length - 1));
        if (j >= i) j++;
        g.submit(seat, [hand[i].id, hand[j].id]);
      }
      const total = g.scores[0] + g.scores[1];
      assert.ok(total <= g.round);
      if (!g.isOver()) { g.nextRound(0); g.nextRound(1); }
    }
    const diff = Math.abs(g.scores[0] - g.scores[1]);
    assert.ok(g.round === 7 || diff > 7 - g.round);
    assert.equal(g.history.length, g.round);
  }
});

test('Room: ready/start rules and rematch resets everything', () => {
  const room = new Room('ABC234');
  const a = room.addPlayer('A');
  assert.throws(() => room.startGame(a.pid), (e) => e.code === 'NEED_OPPONENT');
  const b = room.addPlayer('B');
  assert.throws(() => room.addPlayer('C'), (e) => e.code === 'ROOM_FULL');
  room.setReady(a.pid, true);
  assert.throws(() => room.startGame(a.pid), (e) => e.code === 'NOT_READY');
  room.setReady(b.pid, true);
  assert.equal(room.state, 'READY');
  assert.throws(() => room.startGame(b.pid), (e) => e.code === 'NOT_HOST');
  room.startGame(a.pid);
  assert.equal(room.state, 'CARD_SELECTION');
  assert.throws(() => room.rematch(a.pid), (e) => e.code === 'BAD_PHASE');

  // finish quickly with rigged 4-0
  const g = room.game;
  for (let i = 0; i < 4; i++) {
    rig(g, ...SCEN.W);
    room.submit(a.pid, [g.hands[0][0].id, g.hands[0][1].id]);
    room.submit(b.pid, [g.hands[1][0].id, g.hands[1][1].id]);
    if (!g.isOver()) { room.nextRound(a.pid); room.nextRound(b.pid); }
  }
  assert.equal(room.state, 'GAME_OVER');
  room.rematch(a.pid);
  assert.equal(room.game, g); // one vote is not enough
  room.rematch(b.pid);
  assert.notEqual(room.game, g);
  assert.equal(room.game.round, 1);
  assert.deepEqual(room.game.scores, [0, 0]);
  assert.equal(room.game.history.length, 0);
  assert.equal(room.game.hands[0].length, 14);
});
