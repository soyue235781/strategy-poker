'use strict';
/* Rivotal matchmaking: AI fallback (quick / ranked), settings, Joker tier, idempotent recording, turn timers. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createServer } = require('../server/index');
const { MemoryStore } = require('../server/accounts/store');
const { loadMatchConfig, rankedAiFor, pickQuickDifficulty } = require('../server/game/matchConfig');
const R = require('../shared/ranked');

// ---------- settings ----------
test('settings: defaults match the milestone table; env and JSON overrides; validation', () => {
  const c = loadMatchConfig({});
  assert.equal(c.quickAi.enabled, true); assert.equal(c.quickAi.waitMs, 20000);
  assert.deepEqual(c.quickAi.weights, { easy: 0.2, normal: 0.6, hard: 0.2 });
  assert.equal(c.rankedAi.maxMmr, 1500); assert.equal(c.ranked.jokerTierSize, 5); assert.equal(c.ranked.boardSize, 50);
  assert.deepEqual([c.turn.banMs, c.turn.submitMs, c.turn.maxTimeouts], [30000, 120000, 3]);
  // band table: placement 30 s; 0–899 easy/800/20 s; 900–1099 normal/1000/30 s; 1100–1299 hard/1200/45 s; 1300–1499 master/1400/60 s; 1500+ none
  assert.deepEqual(rankedAiFor(c, 1000, false), { difficulty: 'normal', mmr: 1000, waitMs: 30000 });
  assert.deepEqual(rankedAiFor(c, 850, false), { difficulty: 'easy', mmr: 800, waitMs: 30000 }, 'placement: band of the current MMR, 30 s');
  assert.deepEqual(rankedAiFor(c, 0, true), { difficulty: 'easy', mmr: 800, waitMs: 20000 });
  assert.deepEqual(rankedAiFor(c, 899, true), { difficulty: 'easy', mmr: 800, waitMs: 20000 });
  assert.deepEqual(rankedAiFor(c, 900, true), { difficulty: 'normal', mmr: 1000, waitMs: 30000 });
  assert.deepEqual(rankedAiFor(c, 1100, true), { difficulty: 'hard', mmr: 1200, waitMs: 45000 });
  assert.deepEqual(rankedAiFor(c, 1499, true), { difficulty: 'master', mmr: 1400, waitMs: 60000 });
  assert.equal(rankedAiFor(c, 1500, true), null, 'diamond MMR: real players only');
  assert.equal(rankedAiFor(c, 1550, false), null, 'placement does not lift the cap');
  // narrowing / disabling without code changes
  const narrow = loadMatchConfig({ AI_MATCH_RANKED_MAX_MMR: '1300' });
  assert.equal(rankedAiFor(narrow, 1299, true).difficulty, 'hard');
  assert.equal(rankedAiFor(narrow, 1300, true), null);
  assert.equal(rankedAiFor(loadMatchConfig({ AI_MATCH_RANKED: '0' }), 1000, true), null);
  assert.equal(loadMatchConfig({ AI_MATCH_QUICK: 'off' }).quickAi.enabled, false);
  const j = loadMatchConfig({ MATCH_CONFIG: '{"quickAi":{"waitMs":15000,"weights":{"normal":1,"joker":5}},"ranked":{"jokerTierSize":10}}', TURN_BAN_SEC: '45' });
  assert.equal(j.quickAi.waitMs, 15000); assert.deepEqual(j.quickAi.weights, { normal: 1 }, 'joker / master are never auto-matched in quick');
  assert.equal(j.ranked.jokerTierSize, 10); assert.equal(j.turn.banMs, 45000); assert.equal(j.turn.submitMs, 120000);
  assert.throws(() => { c.turn.banMs = 1; }, 'frozen');
  // 20 / 60 / 20 split
  const n = { easy: 0, normal: 0, hard: 0 }; let s = 1;
  const rng = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  for (let i = 0; i < 10000; i++) n[pickQuickDifficulty(c, rng)]++;
  assert.ok(Math.abs(n.easy - 2000) < 250 && Math.abs(n.normal - 6000) < 300 && Math.abs(n.hard - 2000) < 250, JSON.stringify(n));
});

// ---------- store ----------
test('store: a game id is recorded once; AI games move only the player; AIs never reach the leaderboard', async () => {
  const s = new MemoryStore();
  const a = (await s.findOrCreateGoogleUser('a')).id;
  const ai = { difficulty: 'normal', style: 'pragmatic', version: 'v', mmr: 1000 };
  const m = { gameId: 'g-1', mode: 'ranked', season: '2026-12', scores: [4, 1], winnerSeat: 0, seats: [{ userId: a }, { ai }] };
  const first = await s.recordMatch(m);
  assert.equal(first.ranked[0].delta, 32, 'placement K 64 vs equal virtual MMR');
  assert.equal(first.ranked[0].placement, true);
  assert.equal(first.ranked[1], null, 'no row for the AI');
  assert.deepEqual(await s.recordMatch(m), { duplicate: true });
  assert.equal((await s.ranked(a, '2026-12')).mmr, 1032, 'MMR moved once');
  assert.equal((await s.stats(a)).games, 1);
  assert.deepEqual(await s.vsAiStats(a), { games: 1, wins: 1, losses: 0, draws: 0 });
  for (let i = 2; i <= 5; i++) await s.recordMatch({ ...m, gameId: 'g-' + i, winnerSeat: 1 });
  const row = await s.ranked(a, '2026-12');
  assert.equal(row.games, 5); assert.equal(row.placed, true, 'AI games count for placement');
  const board = await s.leaderboard('2026-12');
  assert.deepEqual(board.map((r) => r.userId), [a], 'only the account, never the AI');
});

test('Joker tier: top N placed players by the leaderboard order, ties broken by account id, max N', async () => {
  const s = new MemoryStore();
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await s.findOrCreateGoogleUser('u' + i)).id);
  const put = (id, mmr, games) => { const u = s.users.get(id); u.seasons = { '2026-12': { mmr, games, wins: 0, losses: 0, draws: 0, peak: mmr } }; };
  put(ids[0], 1400, 5); put(ids[1], 1100, 9); put(ids[2], 1100, 9); put(ids[3], 1100, 9); put(ids[4], 1100, 9);
  put(ids[5], 1100, 9); put(ids[6], 1600, 4); /* not placed */ put(ids[7], 1090, 5);
  const board = await s.leaderboard('2026-12', 50);
  const tiers = board.map((r, i) => [r.userId, R.displayTier(r.mmr, i + 1, 5).key]);
  assert.deepEqual(tiers.slice(0, 5).map((t) => t[1]), ['JOKER', 'JOKER', 'JOKER', 'JOKER', 'JOKER']);
  assert.deepEqual(tiers.slice(0, 5).map((t) => t[0]), [ids[0], ids[1], ids[2], ids[3], ids[4]], 'equal MMR and games → lower account id first');
  assert.equal(tiers[5][1], 'GOLD', '6th place, 1100 MMR → back to the MMR tier');
  assert.ok(!board.some((r) => r.userId === ids[6]), 'placement not finished → no rank, no Joker');
  assert.equal(await s.rankOf(ids[5], '2026-12'), 6);
  // rank changes → tier follows
  put(ids[7], 1500, 6);
  assert.equal(await s.rankOf(ids[7], '2026-12'), 1);
  assert.equal(await s.rankOf(ids[4], '2026-12'), 6, 'pushed out of the top 5');
  // fewer placed players than N → each of them is Joker
  const t = new MemoryStore(); const x = (await t.findOrCreateGoogleUser('x')).id;
  t.users.get(x).seasons = { '2026-12': { mmr: 950, games: 5, wins: 0, losses: 0, draws: 0, peak: 950 } };
  assert.equal(R.displayTier(950, await t.rankOf(x, '2026-12'), 5).key, 'JOKER');
  // new season → no rank until placed again
  assert.equal(await t.rankOf(x, '2027-01'), null);
});

// ---------- live server ----------
const FAST = {
  quickAi: { waitMs: 300 },
  rankedAi: { placementWaitMs: 300, bands: [
    { min: 0, waitMs: 300, difficulty: 'easy', mmr: 800 }, { min: 900, waitMs: 300, difficulty: 'normal', mmr: 1000 },
    { min: 1100, waitMs: 300, difficulty: 'hard', mmr: 1200 }, { min: 1300, waitMs: 300, difficulty: 'master', mmr: 1400 }] },
  turn: { banMs: 1000, submitMs: 1000, resultMs: 1000, maxTimeouts: 3 },
};
const verifyGoogle = async (cred) => { if (String(cred).startsWith('ok:')) return { sub: cred.slice(3) }; throw new Error('x'); };
const servers = []; const sockets = [];
async function start(matchConfig) {
  const srv = createServer({ store: new MemoryStore(), verifyGoogle, forfeitGraceMs: 60000, botDelay: [5, 15], aiWorkers: 0, matchConfig, matchTickMs: 50 });
  await srv.ready;
  await new Promise((res) => srv.server.listen(0, res));
  srv.port = srv.server.address().port;
  servers.push(srv);
  return srv;
}
test.after(async () => { sockets.forEach((s) => s.close()); for (const s of servers) await s.close(); });

class Client {
  constructor(srv) {
    this.socket = connect(`http://localhost:${srv.port}`, { forceNew: true, reconnection: false });
    this.view = null; this.found = null; this.profile = null;
    this.socket.on('room:state', (v) => { this.view = v; });
    this.socket.on('match:found', (m) => { this.found = m; });
    this.socket.on('account:profile', (p) => { this.profile = p; });
    sockets.push(this.socket);
  }
  ready() { return new Promise((res) => (this.socket.connected ? res() : this.socket.once('connect', res))); }
  emit(ev, payload) { return new Promise((res) => this.socket.emit(ev, payload, res)); }
  async until(pred, ms = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (pred(this)) return; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('timeout; view=' + JSON.stringify(this.view && this.view.game && { s: this.view.game.state, r: this.view.game.round, res: this.view.game.result }));
  }
}
const mk = async (srv, login) => {
  const c = new Client(srv); await c.ready();
  if (login) assert.equal((await c.emit('auth:google', { credential: 'ok:' + login })).ok, true);
  return c;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Play as the human against whatever is seated opposite until the game ends. */
async function playVsBot(c) {
  for (let guard = 0; guard < 60 && c.view.game.state !== 'GAME_OVER'; guard++) {
    const g = c.view.game;
    if (g.state === 'BAN_SELECTION' && !g.ban.mine) await c.emit('game:ban', { cardId: g.community[0].id });
    else if ((g.state === 'CARD_SELECTION' || g.state === 'WAITING_FOR_OPPONENT') && !g.mySubmission) await c.emit('game:submit', { cardIds: g.hand.slice(0, 2).map((x) => x.id) });
    else if (g.state === 'ROUND_RESULT' && !g.nextReady.me) await c.emit('game:next', {});
    await sleep(20);
  }
}

test('quick: real players first; a lone guest gets an AI after the wait, labelled as AI', async () => {
  const srv = await start(FAST);
  const a = await mk(srv); const b = await mk(srv);
  await a.emit('match:join', { nickname: 'A' }); await b.emit('match:join', { nickname: 'B' });
  await a.until((x) => x.view && x.view.game);
  assert.equal(a.found.vsAi, false);
  assert.ok(a.view.players.every((p) => !p.isBot), 'two waiting players are paired with each other');

  const g = await mk(srv); // anonymous
  const t0 = Date.now();
  assert.equal((await g.emit('match:join', { nickname: 'Guest' })).ok, true);
  await g.until((x) => x.view && x.view.game);
  assert.ok(Date.now() - t0 >= 250, 'not before the wait');
  assert.equal(g.found.vsAi, true);
  assert.equal(g.view.mode, 'quick');
  const opp = g.view.players[1 - g.view.you];
  assert.equal(opp.isBot, true); assert.doesNotMatch(opp.nickname, /AI/, 'matchmade AI gets a random nickname'); assert.notEqual(opp.nickname, 'Guest');
  assert.ok(['easy', 'normal', 'hard'].includes(opp.aiLevel), 'never master / joker in quick');
  await playVsBot(g);
  await sleep(100);
  const rec = srv.store.games.find((x) => x.vsAi && x.mode === 'quick');
  assert.ok(rec, 'quick vs AI recorded, flagged as an AI game');
  assert.ok(rec.seats[1].ai.style, 'AI style recorded');
  assert.ok(srv.store.matchLog.some((e) => e.outcome === 'ai' && e.mode === 'quick'));
});

test('quick: cancelling before the AI arrives leaves no match', async () => {
  const srv = await start(FAST);
  const c = await mk(srv);
  await c.emit('match:join', { nickname: 'C' });
  assert.equal((await c.emit('match:cancel', {})).cancelled, true);
  await sleep(500);
  assert.equal(c.found, null);
  assert.ok(srv.store.matchLog.some((e) => e.outcome === 'cancel'));
});

test('ranked: placement player gets the band AI; MMR moves vs the virtual MMR; AI shown with its tier', async () => {
  const srv = await start(FAST);
  const a = await mk(srv, 'rk-1');
  await a.emit('match:join', { nickname: 'Rk', mode: 'ranked' });
  await a.until((x) => x.view && x.view.game);
  assert.equal(a.found.vsAi, true);
  const bot = a.view.players.find((p) => p.isBot);
  assert.equal(bot.aiLevel, 'normal'); assert.equal(bot.tier, 'SILVER', 'virtual MMR 1000 → silver');
  assert.ok(a.view.turn && a.view.turn.deadline > a.view.serverNow, 'ranked is timed');
  await playVsBot(a);
  await a.until((x) => x.view.ranked);
  const r = a.view.ranked;
  assert.equal(r.vsAi, true); assert.equal(r.placement, true);
  assert.equal(r.before, 1000);
  assert.equal(r.after - r.before, r.delta);
  const res = a.view.game.result.winner;
  if (res === 'me') assert.equal(r.delta, 32); else if (res === 'opponent') assert.equal(r.delta, -32); else assert.equal(r.delta, 0);
  const rec = srv.store.games.find((x) => x.mode === 'ranked');
  assert.equal(rec.seats[1].ai.mmr, 1000); assert.equal(rec.season, R.seasonKey());
  assert.equal((await srv.store.leaderboard(R.seasonKey(), 50)).length, 0, 'not placed yet; AI never listed');
});

test('ranked: MMR 1500+ never gets an AI (even in placement); 1499 gets the master AI', async () => {
  const srv = await start(FAST);
  const d = await mk(srv, 'dia'); const p = await mk(srv, 'plat');
  const season = R.seasonKey();
  const setMmr = async (sub, mmr, games) => { const u = await srv.store.findOrCreateGoogleUser(sub); srv.store.users.get(u.id).seasons = { [season]: { mmr, games, wins: 0, losses: 0, draws: 0, peak: mmr } }; };
  await setMmr('dia', 1500, 2); await setMmr('plat', 1499, 9);
  await d.emit('match:join', { nickname: 'Dia', mode: 'ranked' });
  await sleep(700);
  assert.equal(d.found, null, 'still searching for a real player');
  await p.emit('match:join', { nickname: 'Plat', mode: 'ranked' });
  await p.until((x) => x.view && x.view.game);
  // 1499 vs 1500 is inside the MMR window: real players are preferred
  assert.equal(p.found.vsAi, false); await d.until((x) => x.found);
  await d.emit('room:leave', {}); await p.emit('room:leave', {});
  const p2 = await mk(srv, 'plat2'); await setMmr('plat2', 1450, 9);
  await p2.emit('match:join', { nickname: 'Plat2', mode: 'ranked' });
  await p2.until((x) => x.view && x.view.game);
  assert.equal(p2.view.players.find((x) => x.isBot).aiLevel, 'master');
});

test('settings: AI matching switched off → players keep waiting for real opponents', async () => {
  const srv = await start({ ...FAST, quickAi: { enabled: false, waitMs: 100 }, rankedAi: { ...FAST.rankedAi, enabled: false } });
  const q = await mk(srv); const r = await mk(srv, 'off-r');
  await q.emit('match:join', { nickname: 'Q' }); await r.emit('match:join', { nickname: 'R', mode: 'ranked' });
  await sleep(600);
  assert.equal(q.found, null); assert.equal(r.found, null);
});

// ---------- turn timer ----------
async function quickPair(srv) {
  const a = await mk(srv); const b = await mk(srv);
  await a.emit('match:join', { nickname: 'TA' }); await b.emit('match:join', { nickname: 'TB' });
  await a.until((x) => x.view && x.view.game); await b.until((x) => x.view && x.view.game);
  return { a, b };
}

test('timer: both sides get the same deadline; both acting moves on at once; refresh keeps the deadline', async () => {
  const srv = await start({ ...FAST, turn: { banMs: 5000, submitMs: 5000, resultMs: 5000, maxTimeouts: 3 } });
  const { a, b } = await quickPair(srv);
  assert.equal(a.view.turn.phase, 'ban');
  assert.equal(a.view.turn.deadline, b.view.turn.deadline);
  // refresh (rejoin with the seat token from another socket) does not reset the clock
  const dl = a.view.turn.deadline;
  const a2 = await mk(srv);
  await sleep(50);
  assert.equal((await a2.emit('room:rejoin', a.found)).ok, true);
  await a2.until((x) => x.view && x.view.turn);
  assert.equal(a2.view.turn.deadline, dl);
  const t0 = Date.now();
  await a2.emit('game:ban', { cardId: a2.view.game.community[0].id });
  await b.emit('game:ban', { cardId: b.view.game.community[1].id });
  await b.until((x) => x.view.game.state === 'CARD_SELECTION');
  assert.ok(Date.now() - t0 < 1000, 'no waiting for the clock once both chose');
  assert.equal(b.view.turn.phase, 'submit');
  assert.ok(b.view.turn.deadline > dl);
});

test('timer: timeout uses the tentative pick, fills the rest legally; 3 timeouts in a row = forfeit (once)', async () => {
  const srv = await start({ ...FAST, turn: { banMs: 400, submitMs: 400, resultMs: 300, maxTimeouts: 3 } });
  const { a, b } = await quickPair(srv);
  const pick = a.view.game.community[2].id;
  assert.equal((await a.emit('game:tentative', { ban: pick })).ok, true);
  assert.equal((await a.emit('game:tentative', { ban: 'S99' })).error, 'BAD_BAN');
  // b acts every time; a never confirms anything
  await b.emit('game:ban', { cardId: b.view.game.community[0].id });
  await a.until((x) => x.view.game.state === 'CARD_SELECTION' || x.view.game.state === 'WAITING_FOR_OPPONENT');
  assert.equal(a.view.game.ban.mine, pick, 'timeout confirmed the tentative ban');
  assert.equal(a.view.turn.streak.me, 1);
  const one = a.view.game.hand.find((c) => c.type === 'normal').id;
  await a.emit('game:tentative', { cardIds: [one] });
  await b.emit('game:submit', { cardIds: b.view.game.hand.slice(0, 2).map((x) => x.id) });
  await a.until((x) => x.view.game.history.length === 1);
  const mine = a.view.game.history[0].me.cards.map((c) => c.id);
  assert.ok(mine.includes(one), 'tentative card kept'); assert.equal(mine.length, 2);
  assert.equal(a.view.turn ? a.view.turn.streak.me : 2, 2);
  await b.until((x) => x.view.game.state === 'BAN_SELECTION' && x.view.game.round === 2, 4000); // result screen moves on by itself
  await b.emit('game:ban', { cardId: b.view.game.community[0].id });
  await b.until((x) => x.view.game.state === 'GAME_OVER', 4000);
  assert.equal(b.view.game.result.forfeit, 'opponent');
  assert.equal(b.view.game.result.reason, 'timeout');
  assert.equal(b.view.game.result.winner, 'me');
  await sleep(100);
  const recs = srv.store.games.filter((x) => x.endReason === 'timeout');
  assert.equal(recs.length, 1, 'recorded once');
  const exp = [0, 0]; exp[a.view.you] = 3;
  assert.deepEqual(recs[0].timeouts, exp);
  // a disconnect after the forfeit cannot end it again
  a.socket.disconnect(); await sleep(100);
  assert.equal(srv.store.games.filter((x) => x.gameId === recs[0].gameId).length, 1);
});

test('timer: a direct choice resets the timeout streak; friend rooms are untimed', async () => {
  const srv = await start({ ...FAST, turn: { banMs: 400, submitMs: 3000, resultMs: 3000, maxTimeouts: 2 } });
  const { a, b } = await quickPair(srv);
  await b.emit('game:ban', { cardId: b.view.game.community[0].id });
  await a.until((x) => x.view.turn && x.view.turn.streak.me === 1);
  await a.emit('game:submit', { cardIds: a.view.game.hand.slice(0, 2).map((x) => x.id) });
  await a.until((x) => x.view.turn && x.view.turn.streak.me === 0);
  // friend room
  const h = await mk(srv); const g = await mk(srv);
  const room = await h.emit('room:create', { nickname: 'H' });
  await g.emit('room:join', { nickname: 'G', code: room.code });
  await h.emit('room:ready', { ready: true }); await g.emit('room:ready', { ready: true });
  await h.emit('room:start', {});
  await h.until((x) => x.view && x.view.game);
  assert.equal(h.view.turn, null);
  await sleep(600);
  assert.equal(h.view.game.state, 'BAN_SELECTION', 'nothing happens by itself');
});

test('timer: the Joker Challenge is timed (3 timeouts = challenge forfeit); practice AI is not', async () => {
  const srv = await start({ ...FAST, turn: { banMs: 300, submitMs: 300, resultMs: 300, maxTimeouts: 3 } });
  const p = await mk(srv);
  assert.ok((await p.emit('ai:start', { nickname: 'P', difficulty: 'hard' })).code);
  await p.until((x) => x.view && x.view.game);
  assert.equal(p.view.turn, null, 'practice AI has no time limit');
  await sleep(500);
  assert.equal(p.view.game.state, 'BAN_SELECTION');
  const j = await mk(srv, 'jc');
  assert.ok((await j.emit('ai:start', { nickname: 'J', difficulty: 'joker' })).code);
  await j.until((x) => x.view && x.view.game && x.view.turn);
  assert.equal(j.view.turn.phase, 'ban');
  // never act: the AI plays, the player times out three times in a row
  await j.until((x) => x.view.game.state === 'GAME_OVER', 8000);
  assert.equal(j.view.game.result.forfeit, 'me');
  assert.equal(j.view.game.result.reason, 'timeout');
  await j.until((x) => x.view.challenge && x.view.challenge.result, 3000);
  assert.equal(j.view.challenge.result.result, 'forfeit');
});