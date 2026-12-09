'use strict';
/* Joker Challenge: statistics, anonymous records, claim on login, hall of fame. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const { io: connect } = require('socket.io-client');
const { createServer } = require('../server/index');
const { MemoryStore } = require('../server/accounts/store');
const { summarizeStats } = require('../server/accounts/challengeStore');
const { AI_VERSION } = require('../server/ai/engine/config');

const verifyGoogle = async (cred) => {
  if (typeof cred === 'string' && cred.startsWith('ok:')) return { sub: cred.slice(3) };
  throw new Error('invalid');
};
const newGuest = () => crypto.randomBytes(32).toString('hex');

// ------------------------------------------------------------------------------ store level
test('store: counts, anonymous win reserves a number, claim registers it, no double counting', async () => {
  const s = new MemoryStore();
  const u1 = await s.findOrCreateGoogleUser('a'); await s.setNickname(u1.id, 'Alice');
  const u2 = await s.findOrCreateGoogleUser('b');
  const base = { aiVersion: 'v1', peek: 100 };
  await s.challengeStart({ id: 'c1', guestHash: 'G', ...base });
  await s.challengeFinish({ id: 'c1', result: 'loss', scores: [1, 4], rounds: 5 });
  await s.challengeStart({ id: 'c2', guestHash: 'G', ...base });
  const w = await s.challengeFinish({ id: 'c2', result: 'win', scores: [4, 2], rounds: 6 });
  assert.equal(w.anonymous, true);
  assert.equal(await s.challengeFinish({ id: 'c2', result: 'win', scores: [4, 2], rounds: 6 }), null, 'finish is once');
  await s.challengeStart({ id: 'c3', guestHash: 'G', ...base }); // still running
  let st = summarizeStats(await s.challengeStats(), 'v1', 100);
  assert.deepEqual([st.all.attempts, st.all.wins, st.all.failures, st.all.finished], [3, 1, 1, 2]);
  assert.equal(st.all.rate, 0.5);
  assert.equal((await s.challengeSummary({ guestHash: 'G' })).unclaimedWins, 1);

  const claim = await s.claimGuest('G', u1.id);
  assert.equal(claim.moved, 3);
  assert.equal(claim.hof.isNew, true);
  assert.equal(claim.hof.seq, 1);
  assert.equal(claim.hof.attemptsToFirst, 2, 'loss + the win itself (counted up to the first win)');
  assert.equal(claim.hof.nickname, 'Alice');
  assert.deepEqual(claim.hof.firstScore, [4, 2]);
  const after = summarizeStats(await s.challengeStats(), 'v1', 100);
  assert.deepEqual(after.all, st.all, 'moving records never changes the totals');
  assert.equal(after.hofCount, 1);

  // the same guest cannot be moved to another account
  assert.equal((await s.claimGuest('G', u2.id)).refused, true);
  assert.equal(await s.hofEntry(u2.id), null);
  // the running one finishes later as a win of the account: wins update, number stays
  const again = await s.challengeFinish({ id: 'c3', result: 'win', scores: [4, 0], rounds: 4 });
  assert.equal(again.hof.seq, 1); assert.equal(again.hof.wins, 2); assert.equal(again.hof.bestRounds, 4);
  assert.equal(again.hof.isNew, false);
  st = summarizeStats(await s.challengeStats(), 'v1', 100);
  assert.equal(st.all.wins, 2);
});

test('store: numbers follow win time; gaps allowed; versions counted separately; void excluded', async () => {
  const s = new MemoryStore();
  const ua = await s.findOrCreateGoogleUser('x'); const ub = await s.findOrCreateGoogleUser('y');
  await s.challengeStart({ id: 'a', guestHash: 'GA', aiVersion: 'v1', peek: 100 }); // anonymous, never registered → gap
  await s.challengeFinish({ id: 'a', result: 'win', scores: [4, 1], rounds: 5 });
  await s.challengeStart({ id: 'b', userId: ua.id, aiVersion: 'v2', peek: 50 });
  const rb = await s.challengeFinish({ id: 'b', result: 'win', scores: [4, 3], rounds: 7 });
  await s.challengeStart({ id: 'c', userId: ub.id, aiVersion: 'v2', peek: 50 });
  const rc = await s.challengeFinish({ id: 'c', result: 'win', scores: [3, 2], rounds: 7 });
  assert.deepEqual([rb.hof.seq, rc.hof.seq], [2, 3]);
  await s.challengeStart({ id: 'd', userId: ub.id, aiVersion: 'v2', peek: 50 });
  await s.challengeVoid('d', 'server_error');
  const st = summarizeStats(await s.challengeStats(), 'v2', 50);
  assert.equal(st.current.attempts, 2); assert.equal(st.all.attempts, 3);
  const hof = await s.hallOfFame(100, ub.id);
  assert.deepEqual(hof.map((h) => h.seq), [2, 3]);
  assert.deepEqual(hof.map((h) => h.isMe), [false, true]);
});

// ------------------------------------------------------------------------------ live server
let srv; let port; const sockets = [];
test.before(async () => {
  srv = createServer({ store: new MemoryStore(), verifyGoogle, botDelay: [5, 10], forfeitGraceMs: 200, aiWorkers: 0 });
  await srv.ready;
  await new Promise((res) => srv.server.listen(0, res));
  port = srv.server.address().port;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.close(); });

class Client {
  constructor(guest) {
    this.guest = guest;
    this.socket = connect(`http://localhost:${port}`, { forceNew: true, reconnection: false, extraHeaders: guest ? { cookie: `sp_guest=${guest}` } : {} });
    this.view = null; this.raw = [];
    this.socket.on('room:state', (v) => { this.view = v; this.raw.push(JSON.stringify(v)); });
    sockets.push(this.socket);
  }
  ready() { return new Promise((res) => (this.socket.connected ? res() : this.socket.once('connect', res))); }
  emit(ev, p) { return new Promise((res) => this.socket.emit(ev, p || {}, res)); }
  async until(pred, ms = 4000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (pred(this)) return; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('timeout');
  }
}
const mk = async (guest = newGuest()) => { const c = new Client(guest); await c.ready(); return c; };
const info = async (c) => (await c.emit('challenge:info')).stats.current;
const roomOf = (c) => srv.manager.get(c.view.code);

/** End the running challenge as a human win (the bot forfeits) — server-side test hook. */
async function botForfeits(c) {
  const room = roomOf(c);
  room.game.forfeit(room.seatOf(room.bot.pid));
  srv.hooks.recordIfOver(room);
  srv.hooks.broadcast(room);
  await c.until((x) => x.view.challenge && x.view.challenge.result && x.view.challenge.result.status !== undefined);
}

test('http: the page sets an HttpOnly guest cookie; rotate issues a new one', async () => {
  const get = (path, opts = {}) => new Promise((res, rej) => {
    const req = http.request({ port, path, method: opts.method || 'GET', headers: opts.headers || {} }, (r) => { r.resume(); r.on('end', () => res(r)); });
    req.on('error', rej); req.end(opts.body);
  });
  const r = await get('/api/config');
  const c = r.headers['set-cookie'].join(';');
  assert.match(c, /sp_guest=[0-9a-f]{64}/); assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Lax/);
  const again = await get('/api/config', { headers: { cookie: c.split(';')[0] } });
  assert.equal(again.headers['set-cookie'], undefined, 'kept while valid');
  assert.equal((await get('/api/guest/rotate', { method: 'POST' })).statusCode, 415);
  const rot = await get('/api/guest/rotate', { method: 'POST', headers: { 'content-type': 'application/json', cookie: c.split(';')[0] } });
  assert.notEqual(rot.headers['set-cookie'][0].split(';')[0], c.split(';')[0]);
});

test('anonymous: a start counts once (rejoin does not), leaving is a failure', async () => {
  const before = await info(await mk());
  const a = await mk();
  const r = await a.emit('ai:start', { nickname: 'Anon', difficulty: 'joker' });
  assert.equal(r.ok, true);
  await a.until((x) => x.view && x.view.game);
  assert.equal(a.view.challenge.active, true);
  // refresh: a new socket with the same cookie rejoins the seat
  const a2 = await mk(a.guest);
  assert.equal((await a2.emit('room:rejoin', { code: r.code, token: r.token })).ok, true);
  assert.equal((await info(a2)).attempts, before.attempts + 1);
  // one live challenge per identity
  const a3 = await mk(a.guest);
  assert.equal((await a3.emit('ai:start', { nickname: 'Anon', difficulty: 'joker' })).error, 'CHALLENGE_ACTIVE');
  await a2.emit('room:leave');
  await new Promise((res) => setTimeout(res, 50));
  const now = await info(a2);
  assert.equal(now.failures, before.failures + 1);
  assert.equal(now.attempts, before.attempts + 1);
  // no internal ids in the room state
  assert.ok(!a.raw.some((m) => /guest|"id":"[0-9a-f-]{36}"/i.test(m)));
});

test('anonymous: disconnecting past the grace period is a failure; returning in time is not', async () => {
  const base = await info(await mk());
  const a = await mk();
  const r = await a.emit('ai:start', { nickname: 'Gone', difficulty: 'joker' });
  await a.until((x) => x.view && x.view.game);
  a.socket.close();
  await new Promise((res) => setTimeout(res, 400));
  assert.equal((await info(await mk())).failures, base.failures + 1);

  const b = await mk();
  const rb = await b.emit('ai:start', { nickname: 'Back', difficulty: 'joker' });
  await b.until((x) => x.view && x.view.game);
  b.socket.close();
  const b2 = await mk(b.guest);
  assert.equal((await b2.emit('room:rejoin', { code: rb.code, token: rb.token })).ok, true);
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(srv.manager.get(rb.code).game.isOver(), false, 'still playing');
  assert.ok(r.ok);
});

test('anonymous win → login (after a failed attempt) registers it; totals not increased again', async () => {
  const a = await mk();
  await a.emit('ai:start', { nickname: 'Winner', difficulty: 'joker' });
  await a.until((x) => x.view && x.view.game);
  await botForfeits(a);
  assert.equal(a.view.challenge.result.result, 'win');
  assert.equal(a.view.challenge.result.status, 'anonymous');
  const s1 = await info(a);
  // refresh: the record is server-side and tied to the cookie
  const a2 = await mk(a.guest);
  assert.equal((await a2.emit('challenge:info')).me.summary.unclaimedWins, 1);
  // OAuth fails, user retries
  assert.equal((await a2.emit('auth:google', { credential: 'bad' })).error, 'AUTH_FAILED');
  const login = await a2.emit('auth:google', { credential: 'ok:winner-1' });
  assert.equal(login.ok, true);
  assert.equal(login.profile.claim.hof.isNew, true);
  const seq = login.profile.claim.hof.seq;
  assert.ok(seq >= 1);
  const s2 = await info(a2);
  assert.deepEqual(s2, s1, 'claim does not count the win again');
  const inf = await a2.emit('challenge:info');
  assert.equal(inf.me.hof.seq, seq);
  assert.ok(inf.hof.some((h) => h.seq === seq && h.isMe && h.nickname === 'Winner'));
  // a different account in the same browser cannot take it over
  const a3 = await mk(a.guest);
  const other = await a3.emit('auth:google', { credential: 'ok:thief' });
  assert.equal(other.profile.claim.refused, true);
  assert.equal((await a3.emit('challenge:info')).me.hof, null);
});

test('logged-in wins: auto registration, one entry per account, number kept; concurrent winners unique', async () => {
  const u = await mk();
  await u.emit('auth:google', { credential: 'ok:repeat' });
  for (let i = 0; i < 2; i++) {
    await u.emit('ai:start', { nickname: 'Rep', difficulty: 'joker' });
    await u.until((x) => x.view && x.view.game && x.view.challenge && x.view.challenge.active);
    await botForfeits(u);
    await u.until((x) => x.view.challenge.result.status === 'registered');
    await u.emit('room:leave');
    u.view = null;
  }
  const me = (await u.emit('challenge:info')).me;
  assert.equal(me.hof.wins, 2);
  const hof = (await u.emit('challenge:info')).hof.filter((h) => h.isMe);
  assert.equal(hof.length, 1);

  const many = await Promise.all([0, 1, 2, 3, 4].map(async (i) => {
    const c = await mk();
    await c.emit('auth:google', { credential: `ok:racer-${i}` });
    await c.emit('ai:start', { nickname: `R${i}`, difficulty: 'joker' });
    await c.until((x) => x.view && x.view.game);
    return c;
  }));
  await Promise.all(many.map((c) => botForfeits(c)));
  await Promise.all(many.map((c) => c.until((x) => x.view.challenge.result.status === 'registered')));
  const seqs = many.map((c) => c.view.challenge.result.hof.seq);
  assert.equal(new Set(seqs).size, 5);
});

test('rate limit and closing an unfinished challenge (void)', async () => {
  const before = await info(await mk());
  const g = newGuest();
  const c = await mk(g);
  await c.emit('ai:start', { nickname: 'V', difficulty: 'joker' });
  await c.until((x) => x.view && x.view.game);
  srv.manager.remove(c.view.code); // e.g. server shutting the room down mid-game
  await new Promise((res) => setTimeout(res, 30));
  const after = await info(c);
  assert.equal(after.attempts, before.attempts, 'void attempts are not counted');
  // limit: 20 starts per identity per 10 minutes (the void one above counted as a start)
  let last;
  for (let i = 0; i < 20; i++) {
    const x = await mk(g);
    last = await x.emit('ai:start', { nickname: 'L', difficulty: 'joker' });
    if (!last.ok) break;
    await x.emit('room:leave');
  }
  assert.equal(last.error, 'CHALLENGE_LIMIT');
  // other AI levels are not limited
  assert.equal((await (await mk(g)).emit('ai:start', { nickname: 'L', difficulty: 'easy' })).ok, true);
});
