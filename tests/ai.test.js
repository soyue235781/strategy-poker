'use strict';
/* AI engine: exact evaluation, legal play at every level, information boundaries, determinism,
 * time limits, the worker pool and concurrent AI games on a live server. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const Game = require('../server/game/Game');
const bot = require('../server/ai/bot');
const core = require('../server/ai/engine/core');
const { fromView } = require('../server/ai/engine/knowledge');
const { oracleFor } = require('../server/ai/oracle');
const { AiPool } = require('../server/ai/pool');
const { playGame, seededShuffle } = require('../tools/simlib');
const { evaluateSubmission } = require('../shared/pokerEvaluator');
const { createAllCards } = require('../shared/cards');
const { createServer } = require('../server/index');
const { MemoryStore } = require('../server/accounts/store');

const LEVELS = ['easy', 'normal', 'hard', 'master', 'joker'];

test('fast evaluator gives exactly the shared evaluator\'s result (incl. Joker / Mirror)', () => {
  const all = createAllCards();
  const normals = all.filter((c) => c.type === 'normal');
  const J = all.find((c) => c.type === 'joker'); const M = all.find((c) => c.type === 'mirror');
  const rng = core.mulberry32(99);
  for (let i = 0; i < 4000; i++) {
    const d = core.shuffleInPlace(normals.slice(), rng);
    const pers = [[d[0], d[1]], [J, d[1]], [M, d[1]], [J, M]][i % 4];
    const comm = d.slice(2, 5);
    const ref = core.packResult(evaluateSubmission(pers, comm));
    assert.equal(core.evalPairRaw(core.codeOf(pers[0]), core.codeOf(pers[1]), ...comm.map(core.codeOf)), ref);
  }
});

test('every difficulty bans a current community card and submits only cards it holds, to the end', () => {
  for (const a of LEVELS) {
    const g = new Game({ shuffle: seededShuffle(5) });
    const rng = core.mulberry32(3);
    while (!g.isOver()) {
      for (const seat of [0, 1]) {
        const out = bot.decide(g.viewFor(seat), { difficulty: seat ? 'normal' : a, rng, oracle: a === 'joker' && !seat ? oracleFor(g, 0, 100, rng) : null });
        assert.equal(out.action, 'ban');
        assert.ok(g.currentCommunity().some((c) => c.id === out.cardId), `${a}: ban must be a current community card`);
        g.ban(seat, out.cardId);
      }
      for (const seat of [0, 1]) {
        const out = bot.decide(g.viewFor(seat), { difficulty: seat ? 'normal' : a, rng, oracle: a === 'joker' && !seat ? oracleFor(g, 0, 100, rng) : null });
        assert.equal(out.action, 'submit');
        assert.equal(new Set(out.cardIds).size, 2);
        assert.ok(out.cardIds.every((id) => g.hands[seat].some((c) => c.id === id)), `${a}: submits only owned cards`);
        g.submit(seat, out.cardIds);
      }
      if (!g.isOver()) { g.nextRound(0); g.nextRound(1); }
    }
    assert.ok(g.history.length >= 4 && g.history.length <= 7);
    const [s0, s1] = g.scores;
    const left = 7 - g.history.length;
    assert.ok(left === 0 || Math.abs(s0 - s1) > left, 'ends only by the last round or the early-end rule');
  }
});

test('simulator: legacy baselines and all styles play full games; same seed → same game', () => {
  for (const d of ['legacy-easy', 'legacy-normal', 'legacy-hard']) {
    const r = playGame({ seed: 11, sides: [{ difficulty: d, style: 'adaptive' }, { difficulty: 'hard', style: 'adaptive' }] });
    assert.ok(r.rounds.length >= 4);
  }
  for (const style of bot.STYLE_KEYS) {
    const r = playGame({ seed: 12, sides: [{ difficulty: 'master', style }, { difficulty: 'hard', style: 'adaptive' }] });
    assert.ok(r.rounds.length >= 4, style);
  }
  const strip = (r) => JSON.stringify({ ...r, times: null });
  const x = playGame({ seed: 77, sides: [{ difficulty: 'master', style: 'chaotic' }, { difficulty: 'joker', style: 'adaptive' }], peek: 50 });
  const y = playGame({ seed: 77, sides: [{ difficulty: 'master', style: 'chaotic' }, { difficulty: 'joker', style: 'adaptive' }], peek: 50 });
  assert.equal(strip(x), strip(y));
});

test('normal AIs decide from the seat view only: hidden state changes do not change the decision', () => {
  const g = new Game({ shuffle: seededShuffle(21) });
  g.ban(0, g.currentCommunity()[0].id); g.ban(1, g.currentCommunity()[1].id);
  const view = g.viewFor(1);
  // Same view, different hidden world: swap seat 0's hand with future community cards.
  const g2 = new Game({ shuffle: seededShuffle(21) });
  g2.ban(0, g2.currentCommunity()[0].id); g2.ban(1, g2.currentCommunity()[1].id);
  const hidden0 = g2.hands[0].filter((c) => c.type === 'normal').slice(0, 6);
  const future = g2.communityDeck.slice(8, 14);
  g2.hands[0] = g2.hands[0].map((c) => { const i = hidden0.indexOf(c); return i >= 0 ? future[i] : c; });
  g2.communityDeck = g2.communityDeck.map((c) => { const i = future.indexOf(c); return i >= 0 ? hidden0[i] : c; });
  assert.deepEqual(g2.viewFor(1), view, 'view is identical');
  for (const d of ['normal', 'hard', 'master']) {
    const a = bot.decide(g.viewFor(1), { difficulty: d, rng: core.mulberry32(4) });
    const b = bot.decide(g2.viewFor(1), { difficulty: d, rng: core.mulberry32(4) });
    assert.deepEqual(a.cardIds, b.cardIds, d);
  }
  // an oracle handed to a non-Joker level is ignored
  const withOracle = bot.decide(g.viewFor(1), { difficulty: 'master', rng: core.mulberry32(4), oracle: oracleFor(g, 1, 100) });
  assert.deepEqual(withOracle.cardIds, bot.decide(g.viewFor(1), { difficulty: 'master', rng: core.mulberry32(4) }).cardIds);
  assert.equal(withOracle.meta.peek, 0);
});

test('Joker peek: fixed subset of the right size, hand cards only, never re-drawn', () => {
  for (const ratio of [0, 25, 50, 100]) {
    const g = new Game({ shuffle: seededShuffle(31) });
    const first = oracleFor(g, 1, ratio, core.mulberry32(1)).oppKnown;
    assert.equal(first.length, Math.round((ratio / 100) * 12));
    assert.ok(first.every((id) => g.hands[0].some((c) => c.id === id && c.type === 'normal')));
    // play a round; the subset only shrinks by what was played, never changes
    g.ban(0, g.currentCommunity()[0].id); g.ban(1, g.currentCommunity()[0].id);
    const played = g.hands[0].slice(0, 2).map((c) => c.id);
    g.submit(0, played); g.submit(1, g.hands[1].slice(0, 2).map((c) => c.id));
    const again = oracleFor(g, 1, ratio, core.mulberry32(999)).oppKnown;
    assert.deepEqual(again, first.filter((id) => !played.includes(id)));
  }
  // knowledge only accepts oracle cards that are still possible (no future community / own cards)
  const g = new Game({ shuffle: seededShuffle(32) });
  const k = fromView(g.viewFor(1), { oppKnown: [g.communityDeck[10].id, g.hands[1][0].id, g.hands[0][0].id] });
  assert.equal(k.oppKnown.length, 2, 'unseen cards are accepted (the AI cannot tell), own cards are dropped');
  // the oracle never carries the opponent's unrevealed ban or submission
  g.ban(0, g.currentCommunity()[2].id);
  const o = oracleFor(g, 1, 100);
  assert.deepEqual(Object.keys(o), ['oppKnown']);
  assert.ok(!o.oppKnown.includes(g.currentCommunity()[2].id));
});

test('time limit: a zero budget still returns a legal decision', () => {
  const g = new Game({ shuffle: seededShuffle(41) });
  const ban = bot.decide(g.viewFor(0), { difficulty: 'joker', budgetMs: 0, rng: core.mulberry32(1) });
  assert.ok(g.currentCommunity().some((c) => c.id === ban.cardId));
  g.ban(0, ban.cardId); g.ban(1, g.currentCommunity()[0].id);
  const sub = bot.decide(g.viewFor(0), { difficulty: 'master', budgetMs: 0, rng: core.mulberry32(1) });
  assert.ok(sub.meta.timedOut || sub.meta.rollouts === 0 || sub.meta.worlds <= 4);
  g.submit(0, sub.cardIds);
});

test('AI pool: worker decisions, hard-timeout fallback, cancelled jobs dropped', async () => {
  const g = new Game({ shuffle: seededShuffle(51) });
  const pool = new AiPool({ size: 1 });
  const out = await pool.decide(g.viewFor(0), { difficulty: 'master', style: 'analytic' }, () => false);
  assert.equal(out.action, 'ban');
  const cancelled = pool.decide(g.viewFor(0), { difficulty: 'master' }, () => true);
  assert.equal(await cancelled, null);
  pool.close();

  const slow = new AiPool({ size: 1, hardTimeoutMs: 1 });
  const fb = await slow.decide(g.viewFor(0), { difficulty: 'joker' }, () => false);
  assert.equal(fb.action, 'ban');
  assert.ok(g.currentCommunity().some((c) => c.id === fb.cardId));
  assert.ok(slow.stats.fallback >= 1);
  slow.close();
});

test('live server: several Master/Joker games at once, server stays responsive, bot info never sent', async () => {
  const srv = createServer({ store: new MemoryStore(), verifyGoogle: async () => ({ sub: 'x' }), botDelay: [5, 10], aiWorkers: 1 });
  await srv.ready;
  await new Promise((res) => srv.server.listen(0, res));
  const port = srv.server.address().port;
  const clients = [];
  try {
    for (let i = 0; i < 4; i++) {
      const s = connect(`http://localhost:${port}`, { forceNew: true, reconnection: false });
      const c = { s, view: null, raw: [] };
      s.on('room:state', (v) => { c.view = v; c.raw.push(JSON.stringify(v)); });
      await new Promise((r) => s.once('connect', r));
      const r = await new Promise((res) => s.emit('ai:start', { nickname: `P${i}`, difficulty: i % 2 ? 'joker' : 'master' }, res));
      assert.equal(r.ok, true);
      clients.push(c);
    }
    const lat = [];
    const deadline = Date.now() + 20000;
    while (clients.some((c) => !c.view || !c.view.game || c.view.game.state !== 'GAME_OVER') && Date.now() < deadline) {
      for (const c of clients) {
        const g = c.view && c.view.game; if (!g) continue;
        if (g.state === 'BAN_SELECTION' && !g.ban.mine) c.s.emit('game:ban', { cardId: g.community[0].id }, () => {});
        else if ((g.state === 'CARD_SELECTION' || g.state === 'WAITING_FOR_OPPONENT') && !g.mySubmission) c.s.emit('game:submit', { cardIds: g.hand.slice(0, 2).map((x) => x.id) }, () => {});
        else if (g.state === 'ROUND_RESULT' && !g.nextReady.me) c.s.emit('game:next', {}, () => {});
      }
      const t0 = Date.now();
      await new Promise((res) => clients[0].s.emit('rank:board', {}, res));
      lat.push(Date.now() - t0);
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(clients.every((c) => c.view.game.state === 'GAME_OVER'), 'all AI games finished');
    lat.sort((a, b) => a - b);
    assert.ok(lat[Math.floor(lat.length * 0.95)] < 250, `p95 latency ${lat[Math.floor(lat.length * 0.95)]}ms`);
    for (const c of clients) {
      const all = c.raw.join('\n');
      assert.ok(!/oppKnown|difficulty|"style"/.test(all), 'no AI internals in room:state');
    }
  } finally {
    clients.forEach((c) => c.s.close());
    await srv.close();
  }
});

test('joker ban: equal-value bans (game lost anyway) still ban the card that hurts the opponent most', () => {
  // Reported game: AI 1 : player 3 in round 5/7. Community J♠ A♣ 4♦ 4♠; the Joker sees the
  // player's A♥ A♦ 8♠ 8♦ 6♠ + Joker. Every ban had game value 0, and the ban was picked at random
  // (even J♠ = full house for the player). Banning A♣ leaves trips only via the Joker.
  const { decideBan } = require('../server/ai/engine/search');
  const { DIFFICULTY } = require('../server/ai/engine/config');
  const { SUITS } = require('../shared/constants');
  const { JOKER, ALL_NORMAL_CODES, mulberry32 } = require('../server/ai/engine/core');
  const R = { A: 14, J: 11, T: 10 };
  const S = { s: 'S', h: 'H', d: 'D', c: 'C' };
  const c = (x) => (R[x[0]] || Number(x[0])) * 4 + SUITS.indexOf(S[x[1]]);
  const comm = ['Js', 'Ac', '4d', '4s'].map(c);
  const myHand = ['2s', '2h', '7c', '9d', '3h', 'Tc'].map(c);
  const seen = new Set([...myHand, ...comm]);
  const k = { round: 5, totalRounds: 7, roundsAfter: 2, d: -2, scores: { me: 1, opponent: 3 }, myHand, comm, myBan: null, oppBan: null,
    pool: ALL_NORMAL_CODES.filter((x) => !seen.has(x)), oppSpecials: [JOKER], oppNormals: 5, oppKnown: ['Ah', 'Ad', '8s', '8d', '6s'].map(c), history: [] };
  for (let s = 1; s <= 10; s++) assert.equal(decideBan(k, DIFFICULTY.joker, 'adaptive', mulberry32(s), Infinity).ban, c('Ac'));
});