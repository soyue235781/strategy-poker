'use strict';
/* Ranked rules, season MMR storage, ranked matches over sockets, forfeits and AI rooms. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createServer } = require('../server/index');
const { MemoryStore } = require('../server/accounts/store');
const R = require('../shared/ranked');
const bot = require('../server/ai/bot');
const Game = require('../server/game/Game');
const Matchmaker = require('../server/game/Matchmaker');

// ---------- pure rules ----------
test('tiers: bronze → silver → gold → platinum → diamond by MMR; Joker only by season rank', () => {
  assert.deepEqual(R.TIERS.map((t) => t.key), ['BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND']);
  assert.equal(R.tierFor(0).key, 'BRONZE');
  assert.equal(R.tierFor(899).key, 'BRONZE');
  assert.equal(R.tierFor(900).key, 'SILVER');
  assert.equal(R.tierFor(R.RANKED.START_MMR).key, 'SILVER');
  assert.equal(R.tierFor(1100).key, 'GOLD');
  assert.equal(R.tierFor(1300).key, 'PLATINUM');
  assert.equal(R.tierFor(1499).key, 'PLATINUM');
  assert.equal(R.tierFor(1500).key, 'DIAMOND');
  assert.equal(R.tierFor(9999).key, 'DIAMOND', 'MMR alone never gives the Joker tier');
  // The milestone's examples (Joker size 5)
  assert.equal(R.displayTier(1400, 1, 5).key, 'JOKER');
  assert.equal(R.displayTier(1100, 5, 5).key, 'JOKER');
  assert.equal(R.displayTier(1090, 6, 5).key, 'SILVER');
  assert.equal(R.displayTier(1600, 6, 5).key, 'DIAMOND');
  assert.equal(R.displayTier(1600, null, 5).key, 'DIAMOND', 'no rank (not placed) → MMR tier');
  assert.equal(R.displayTier(1100, 7, 10).key, 'JOKER', 'size is a setting');
  assert.equal(R.displayTier(1100, 1, 0).key, 'GOLD', 'size 0 = no Joker tier');
});

test('elo: equal players move by K/2, upsets move more, draws between equals move 0', () => {
  assert.equal(R.eloDelta(1000, 1000, 1), 16);
  assert.equal(R.eloDelta(1000, 1000, 0), -16);
  assert.equal(R.eloDelta(1000, 1000, 0.5), 0);
  assert.ok(R.eloDelta(900, 1200, 1) > 16);
  assert.ok(R.eloDelta(1200, 900, 1) < 16);
  assert.equal(R.kFor(0), R.RANKED.K_PLACEMENT);
  assert.equal(R.kFor(R.RANKED.PLACEMENT_GAMES), R.RANKED.K);
});

test('seasons: monthly in KST, soft reset halves the distance to the start MMR', () => {
  // 2026-11-30 15:00 UTC = 2026-12-01 00:00 KST
  assert.equal(R.seasonKey(Date.UTC(2026, 10, 30, 14, 59)), '2026-11');
  assert.equal(R.seasonKey(Date.UTC(2026, 10, 30, 15, 0)), '2026-12');
  assert.equal(R.seasonEnd(Date.UTC(2026, 10, 10)), Date.UTC(2026, 10, 30, 15, 0));
  assert.equal(R.previousSeason('2027-01'), '2026-12');
  assert.equal(R.softReset(1400), 1200);
  assert.equal(R.softReset(800), 900);
});

test('store: placement, leaderboard and next-season soft reset', async () => {
  const s = new MemoryStore();
  const a = (await s.findOrCreateGoogleUser('a')).id; const b = (await s.findOrCreateGoogleUser('b')).id;
  await s.setNickname(a, 'Ace'); await s.setNickname(b, 'Bee');
  const first = await s.recordRanked({ season: '2026-12', userIds: [a, b], winnerSeat: 0 });
  assert.deepEqual(first.map((x) => x.delta), [32, -32]); // placement K = 64
  assert.equal((await s.leaderboard('2026-12')).length, 0, 'not placed yet');
  for (let i = 0; i < 4; i++) await s.recordRanked({ season: '2026-12', userIds: [a, b], winnerSeat: 0 });
  const ra = await s.ranked(a, '2026-12');
  assert.equal(ra.games, 5); assert.equal(ra.wins, 5); assert.equal(ra.placed, true);
  const board = await s.leaderboard('2026-12');
  assert.deepEqual(board.map((r) => r.nickname), ['Ace', 'Bee']);
  assert.equal(await s.rankOf(b, '2026-12'), 2);
  // New season: no row yet → soft reset from last season, placement again.
  const next = await s.ranked(a, '2027-01');
  assert.equal(next.mmr, R.softReset(ra.mmr));
  assert.equal(next.games, 0); assert.equal(next.placed, false);
  assert.equal(next.prev.season, '2026-12');
});

test('matchmaker: ranked pairs only close MMR at first, wider after waiting, never same account', () => {
  const m = new Matchmaker();
  const t0 = 1e6;
  m.enqueue({ socketId: 'a', mode: 'ranked', userId: 1, mmr: 1000 }, t0);
  m.enqueue({ socketId: 'q', mode: 'quick' }, t0);
  m.enqueue({ socketId: 'b', mode: 'ranked', userId: 2, mmr: 1600 }, t0);
  m.enqueue({ socketId: 'c', mode: 'ranked', userId: 1, mmr: 1000 }, t0);
  assert.equal(m.takePair(() => true, t0), null, 'gap 600 too wide right away; same user never pairs');
  const pair = m.takePair(() => true, t0 + 30000); // window 150 + 25*30 = 900
  assert.deepEqual(pair.map((e) => e.socketId).sort(), ['a', 'b']);
});

// ---------- AI ----------
test('bot: every difficulty returns two distinct owned cards, quickly', () => {
  const g = new Game();
  for (const d of ['easy', 'normal', 'hard']) {
    const v = g.viewFor(1);
    const t = Date.now();
    const ids = bot.choose(v, d);
    assert.ok(Date.now() - t < 2000, `${d} too slow`);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    ids.forEach((id) => assert.ok(v.hand.some((c) => c.id === id)));
  }
  // Ban choice: always one of this round's community cards.
  for (const d of ['easy', 'normal', 'hard']) {
    const v = g.viewFor(1);
    const banId = bot.chooseBan(v, d);
    assert.ok(v.community.some((c) => c.id === banId), `${d} banned ${banId}`);
  }
  // The pool the bot reasons over excludes everything it has seen.
  const pool = bot.unseenPool(g.viewFor(1));
  const seen = new Set(g.viewFor(1).hand.concat(g.viewFor(1).community).map((c) => c.id));
  assert.ok(pool.every((c) => !seen.has(c.id)));
});

// ---------- online ----------
const verifyGoogle = async (cred) => { if (String(cred).startsWith('ok:')) return { sub: cred.slice(3) }; throw new Error('x'); };
let srv; let port; const sockets = [];
test.before(async () => {
  srv = createServer({ store: new MemoryStore(), verifyGoogle, forfeitGraceMs: 150, botDelay: [5, 15] });
  await srv.ready;
  await new Promise((res) => srv.server.listen(0, res));
  port = srv.server.address().port;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.close(); });

class Client {
  constructor() {
    this.socket = connect(`http://localhost:${port}`, { forceNew: true, reconnection: false });
    this.view = null; this.found = null; this.profile = null; this.raw = [];
    this.socket.on('room:state', (v) => { this.view = v; });
    this.socket.on('match:found', (m) => { this.found = m; });
    this.socket.on('account:profile', (p) => { this.profile = p; });
    this.socket.onAny((ev, p) => this.raw.push(JSON.stringify(p)));
    sockets.push(this.socket);
  }
  ready() { return new Promise((res) => (this.socket.connected ? res() : this.socket.once('connect', res))); }
  emit(ev, payload) { return new Promise((res) => this.socket.emit(ev, payload, res)); }
  async until(pred, ms = 5000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (pred(this)) return; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('timeout; state=' + JSON.stringify(this.view && this.view.game && this.view.game.state));
  }
}
const mk = async (login) => {
  const c = new Client(); await c.ready();
  if (login) { const r = await c.emit('auth:google', { credential: 'ok:' + login }); assert.equal(r.ok, true); c.login = r; }
  return c;
};
const pick2 = (c) => c.view.game.hand.slice(0, 2).map((x) => x.id);

async function rankedPair(na, nb) {
  const a = await mk(na); const b = await mk(nb);
  assert.equal((await a.emit('match:join', { nickname: na, mode: 'ranked' })).ok, true);
  assert.equal((await b.emit('match:join', { nickname: nb, mode: 'ranked' })).ok, true);
  await a.until((x) => x.view && x.view.game); await b.until((x) => x.view && x.view.game);
  return { a, b };
}
async function playHuman(a, b) {
  for (let guard = 0; guard < 30 && a.view.game.state !== 'GAME_OVER'; guard++) {
    const st = a.view.game.state;
    if (st === 'BAN_SELECTION') {
      if (!a.view.game.ban.mine) await a.emit('game:ban', { cardId: a.view.game.community[0].id });
      await b.until((x) => x.view.game.state === 'BAN_SELECTION' || x.view.game.state === 'CARD_SELECTION');
      if (b.view.game.state === 'BAN_SELECTION' && !b.view.game.ban.mine) await b.emit('game:ban', { cardId: b.view.game.community[2].id });
      await a.until((x) => x.view.game.state !== 'BAN_SELECTION');
    } else if (st === 'CARD_SELECTION' || st === 'WAITING_FOR_OPPONENT') {
      if (!a.view.game.mySubmission) await a.emit('game:submit', { cardIds: pick2(a) });
      await b.until((x) => x.view.game.opponent.submitted || x.view.game.state === 'ROUND_RESULT');
      if (!b.view.game.mySubmission && b.view.game.state !== 'ROUND_RESULT' && b.view.game.state !== 'GAME_OVER') await b.emit('game:submit', { cardIds: pick2(b) });
      await a.until((x) => ['ROUND_RESULT', 'GAME_OVER'].includes(x.view.game.state));
    } else if (st === 'ROUND_RESULT') {
      const r = a.view.game.round;
      await a.emit('game:next', {}); await b.emit('game:next', {});
      await a.until((x) => x.view.game.round !== r || x.view.game.state === 'GAME_OVER');
    }
  }
}

test('ranked: login required; matched game updates MMR once; no rematch', async () => {
  const g = await mk(null);
  assert.equal((await g.emit('match:join', { nickname: 'Guest', mode: 'ranked' })).error, 'LOGIN_REQUIRED');
  assert.equal((await g.emit('match:join', { nickname: 'Guest', mode: 'bogus' })).error, 'BAD_INPUT');

  const { a, b } = await rankedPair('r1', 'r2');
  assert.equal(a.view.mode, 'ranked');
  assert.equal(a.found.mode, 'ranked');
  await playHuman(a, b);
  await a.until((x) => x.view.ranked);
  await b.until((x) => x.view.ranked);
  const res = a.view.game.result.winner;
  const d = a.view.ranked.delta;
  if (res === 'me') assert.ok(d > 0); else if (res === 'opponent') assert.ok(d < 0); else assert.equal(d, 0);
  assert.equal(a.view.ranked.delta + b.view.ranked.delta, 0);
  await a.until((x) => x.profile && x.profile.ranked.games === 1);
  assert.equal(a.profile.ranked.mmr, a.view.ranked.after);
  assert.equal((await a.emit('game:rematch', {})).error, 'NO_REMATCH');
  // Ranked rooms cannot be joined by code.
  const c = await mk(null);
  assert.equal((await c.emit('room:join', { code: a.view.code, nickname: 'X' })).error, 'ROOM_NOT_FOUND');
  // No account ids or login tokens leak to the opponent.
  assert.ok(!b.raw.some((m) => m.includes(a.login.accountToken) || /userId/.test(m)));
});

test('ranked: leaving mid-game forfeits (opponent wins), disconnecting past the grace period too', async () => {
  const { a, b } = await rankedPair('f1', 'f2');
  await a.emit('room:leave', {});
  await b.until((x) => x.view.game.state === 'GAME_OVER');
  assert.equal(b.view.game.result.winner, 'me');
  assert.equal(b.view.game.result.forfeit, 'opponent');
  await b.until((x) => x.view.ranked && x.view.ranked.delta > 0);
  assert.equal(b.view.players.find((p) => p.seat !== b.view.you).left, true);

  const p = await rankedPair('d1', 'd2');
  p.a.socket.disconnect();
  await p.b.until((x) => x.view.game.state === 'GAME_OVER', 3000);
  assert.equal(p.b.view.game.result.forfeit, 'opponent');
});

test('ranked: reconnecting inside the grace period cancels the forfeit', async () => {
  const { a, b } = await rankedPair('g1', 'g2');
  const seat = { code: a.found.code, token: a.found.token };
  a.socket.disconnect();
  const a2 = await mk(null);
  assert.equal((await a2.emit('room:rejoin', seat)).ok, true);
  await new Promise((r) => setTimeout(r, 300));
  assert.notEqual(b.view.game.state, 'GAME_OVER');
});

test('AI match: bot plays a whole game by itself, accepts rematch, nothing is recorded', async () => {
  const before = srv.store.games.length;
  const a = await mk('ai-user');
  assert.equal((await a.emit('ai:start', { nickname: 'Me', difficulty: 'impossible' })).error, 'BAD_INPUT');
  const r = await a.emit('ai:start', { nickname: 'Me', difficulty: 'hard' });
  assert.equal(r.ok, true);
  await a.until((x) => x.view && x.view.game);
  assert.equal(a.view.mode, 'ai');
  assert.equal(a.view.players[1].isBot, true);
  assert.match(a.view.players[1].nickname, /어려움/);
  // A "practice" flag is not a separate mode any more: it is just ignored.
  const b = await mk(null);
  assert.equal((await b.emit('ai:start', { nickname: 'P', practice: true })).error, 'BAD_INPUT');
  for (let guard = 0; guard < 30 && a.view.game.state !== 'GAME_OVER'; guard++) {
    const st = a.view.game.state;
    if (st === 'BAN_SELECTION') { if (!a.view.game.ban.mine) await a.emit('game:ban', { cardId: a.view.game.community[3].id }); await a.until((x) => x.view.game.state !== 'BAN_SELECTION'); continue; }
    if ((st === 'CARD_SELECTION' || st === 'WAITING_FOR_OPPONENT') && !a.view.game.mySubmission) await a.emit('game:submit', { cardIds: pick2(a) });
    else if (st === 'ROUND_RESULT') { const rd = a.view.game.round; await a.emit('game:next', {}); await a.until((x) => x.view.game.round !== rd || x.view.game.state === 'GAME_OVER'); continue; }
    await a.until((x) => ['ROUND_RESULT', 'GAME_OVER'].includes(x.view.game.state));
  }
  assert.equal(a.view.game.state, 'GAME_OVER');
  await a.until((x) => x.view.players[1].rematch);
  await a.emit('game:rematch', {});
  await a.until((x) => x.view.game.state === 'BAN_SELECTION' && x.view.game.round === 1);
  assert.equal(srv.store.games.length, before);
  await a.emit('room:leave', {});
  assert.equal(srv.manager.get(r.code), null, 'AI room removed when the human leaves');
});
