'use strict';
/* Google login (with a fake verifier), quick match and stat recording, over real sockets. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createServer } = require('../server/index');
const { MemoryStore } = require('../server/accounts/store');
const Matchmaker = require('../server/game/Matchmaker');

// Fake Google: "ok:<sub>" is a valid credential for account <sub>, anything else fails.
const verifyGoogle = async (cred) => {
  if (typeof cred === 'string' && cred.startsWith('ok:')) return { sub: cred.slice(3) };
  throw new Error('invalid');
};

let srv; let port; const sockets = [];
test.before(async () => {
  srv = createServer({ store: new MemoryStore(), verifyGoogle });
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
  async until(pred, ms = 3000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (pred(this)) return; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('timeout');
  }
}
const mk = async () => { const c = new Client(); await c.ready(); return c; };

/** Play a whole game where seat 0 submits first; returns when both see GAME_OVER. */
async function playOut(a, b) {
  for (let guard = 0; guard < 20; guard++) {
    const g = a.view.game;
    if (g.state === 'GAME_OVER') break;
    if (g.state === 'BAN_SELECTION') {
      if (!g.ban.mine) await a.emit('game:ban', { cardId: g.community[0].id });
      await b.until((c) => c.view.game.state === 'BAN_SELECTION' || c.view.game.state === 'CARD_SELECTION');
      if (b.view.game.state === 'BAN_SELECTION' && !b.view.game.ban.mine) await b.emit('game:ban', { cardId: b.view.game.community[1].id });
      await a.until((c) => c.view.game.state === 'CARD_SELECTION');
    } else if (g.state === 'CARD_SELECTION') {
      await a.emit('game:submit', { cardIds: a.view.game.hand.slice(0, 2).map((c) => c.id) });
      await b.until((c) => c.view.game.state === 'CARD_SELECTION' || c.view.game.state === 'WAITING_FOR_OPPONENT');
      await b.emit('game:submit', { cardIds: b.view.game.hand.slice(0, 2).map((c) => c.id) });
      await a.until((c) => ['ROUND_RESULT', 'GAME_OVER'].includes(c.view.game.state));
    } else if (g.state === 'ROUND_RESULT') {
      const r = a.view.game.round;
      await a.emit('game:next', {}); await b.emit('game:next', {});
      await a.until((c) => c.view.game.round !== r || c.view.game.state === 'GAME_OVER');
    } else {
      await a.until((c) => c.view.game.state !== g.state);
    }
  }
  await b.until((c) => c.view.game.state === 'GAME_OVER');
}

test('store: sessions are hashed, expire-checked and per account', async () => {
  const s = new MemoryStore();
  const u = await s.findOrCreateGoogleUser('sub-1');
  assert.deepEqual(await s.findOrCreateGoogleUser('sub-1'), u);
  const t = await s.createSession(u.id);
  assert.match(t, /^[0-9a-f]{64}$/);
  assert.ok(![...s.sessions.keys()].includes(t), 'raw token must not be stored');
  assert.equal((await s.userBySession(t)).id, u.id);
  assert.equal(await s.userBySession('nope'), null);
  await s.deleteSession(t);
  assert.equal(await s.userBySession(t), null);
});

test('matchmaker: pairs the two oldest valid entries', () => {
  const m = new Matchmaker();
  m.enqueue({ socketId: 'a' }); m.enqueue({ socketId: 'a' }); m.enqueue({ socketId: 'b' }); m.enqueue({ socketId: 'c' });
  assert.equal(m.size, 3);
  const pair = m.takePair((id) => id !== 'a');
  assert.deepEqual(pair.map((e) => e.socketId), ['b', 'c']);
  assert.equal(m.size, 0);
});

test('google login: bad credential rejected, good one gives a resumable session', async () => {
  const a = await mk();
  assert.equal((await a.emit('auth:google', { credential: 'forged' })).error, 'AUTH_FAILED');
  assert.equal((await a.emit('account:profile', {})).error, 'NOT_LOGGED_IN');
  const r = await a.emit('auth:google', { credential: 'ok:alice' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.profile.stats, { games: 0, wins: 0, losses: 0, draws: 0, vsAi: { games: 0, wins: 0, losses: 0, draws: 0 } });

  const b = await mk();
  assert.equal((await b.emit('auth:resume', { accountToken: 'f'.repeat(64) })).error, 'AUTH_EXPIRED');
  assert.equal((await b.emit('auth:resume', { accountToken: r.accountToken })).ok, true);
  assert.equal((await b.emit('auth:logout', { accountToken: r.accountToken })).ok, true);
  assert.equal((await mk().then((c) => c.emit('auth:resume', { accountToken: r.accountToken }))).error, 'AUTH_EXPIRED');
});

test('quick match: two queued players are seated and the game starts; cancel works', async () => {
  const a = await mk(); const b = await mk(); const c = await mk();
  assert.equal((await c.emit('match:join', { nickname: '' })).error, 'BAD_NICKNAME');
  assert.equal((await c.emit('match:join', { nickname: 'Cee' })).ok, true);
  assert.equal((await c.emit('room:create', { nickname: 'Cee' })).error, 'IN_QUEUE');
  assert.equal((await c.emit('match:cancel', {})).cancelled, true);

  assert.equal((await a.emit('match:join', { nickname: 'Ann' })).queued, true);
  assert.equal((await b.emit('match:join', { nickname: 'Ben' })).queued, true);
  await a.until((x) => x.found && x.view && x.view.game);
  await b.until((x) => x.found && x.view && x.view.game);
  assert.equal(a.found.code, b.found.code);
  assert.notEqual(a.found.token, b.found.token);
  assert.equal(a.view.state, 'BAN_SELECTION');
  assert.deepEqual(a.view.players.map((p) => p.nickname).sort(), ['Ann', 'Ben']);
  // Tokens are private: neither client ever received the other's.
  assert.ok(!a.raw.some((m) => m.includes(b.found.token)));
  assert.ok(!b.raw.some((m) => m.includes(a.found.token)));
  // c cancelled, so it was not matched.
  assert.equal(c.found, null);

  // A matched seat can be restored with the token like any room.
  const a2 = await mk();
  assert.equal((await a2.emit('room:rejoin', a.found)).ok, true);
});

test('stats: a finished game is recorded once for logged-in players only', async () => {
  const a = await mk(); const b = await mk();
  const la = await a.emit('auth:google', { credential: 'ok:stat-a' });
  assert.equal(la.ok, true);
  // b plays as a guest
  await a.emit('match:join', { nickname: 'StatA' });
  await b.emit('match:join', { nickname: 'Guest' });
  await a.until((x) => x.view && x.view.game);
  await b.until((x) => x.view && x.view.game);
  await playOut(a, b);
  await a.until((x) => x.profile && x.profile.stats.games === 1);
  const st = a.profile.stats;
  assert.equal(st.wins + st.losses + st.draws, 1);
  // Opponent/state payloads never carry account ids or login tokens.
  assert.ok(!b.raw.some((m) => m.includes(la.accountToken)));
  assert.ok(!b.raw.some((m) => /userId/.test(m)));

  // Rematch → second game counted separately, first one not double-counted.
  await a.emit('game:rematch', {}); await b.emit('game:rematch', {});
  await a.until((x) => x.view.game.state === 'BAN_SELECTION');
  assert.equal((await a.emit('account:profile', {})).profile.stats.games, 1);
  await playOut(a, b);
  await a.until((x) => x.profile && x.profile.stats.games === 2);
  assert.equal(srv.store.games.length, 2);
});

test('one account cannot queue twice (two tabs) or queue while its matched game runs', async () => {
  const a = await mk(); const b = await mk(); const c = await mk();
  await a.emit('auth:google', { credential: 'ok:twin' });
  await b.emit('auth:google', { credential: 'ok:twin' });
  assert.equal((await a.emit('match:join', { nickname: 'T1' })).ok, true);
  assert.equal((await b.emit('match:join', { nickname: 'T2' })).error, 'ALREADY_QUEUED');
  assert.equal((await b.emit('match:join', { nickname: 'T2', mode: 'ranked' })).error, 'ALREADY_QUEUED', 'not in another mode either');
  assert.equal((await a.emit('match:join', { nickname: 'T1' })).error, 'IN_QUEUE', 'repeated click');
  assert.equal((await c.emit('match:join', { nickname: 'Other' })).ok, true);
  await a.until((x) => x.view && x.view.game);
  assert.equal((await b.emit('match:join', { nickname: 'T2' })).error, 'ALREADY_IN_GAME');
  assert.equal((await a.emit('match:join', { nickname: 'T1' })).error, 'ALREADY_IN_ROOM');
});
