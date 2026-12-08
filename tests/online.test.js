'use strict';
/* End-to-end tests with real Socket.IO clients against an in-process server. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createServer } = require('../server/index');

let srv;
let port;
const clients = [];

test.before(async () => {
  srv = createServer();
  await new Promise((res) => srv.server.listen(0, res));
  port = srv.server.address().port;
});
test.after(async () => {
  clients.forEach((c) => c.close());
  await srv.close();
});

class Client {
  constructor() {
    this.socket = connect(`http://localhost:${port}`, { forceNew: true, reconnection: false });
    this.view = null;
    this.rawMessages = []; // every payload received, for leak scanning
    this.socket.on('room:state', (v) => { this.view = v; });
    this.socket.onAny((ev, payload) => this.rawMessages.push(JSON.stringify(payload)));
    clients.push(this.socket);
  }
  ready() { return new Promise((res) => (this.socket.connected ? res() : this.socket.once('connect', res))); }
  emit(ev, payload) { return new Promise((res) => this.socket.emit(ev, payload, res)); }
  async waitFor(pred, ms = 2000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (this.view && pred(this.view)) return this.view; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('timeout waiting for state; last=' + JSON.stringify(this.view && this.view.state));
  }
}
const mk = async () => { const c = new Client(); await c.ready(); return c; };

async function startedGame() {
  const a = await mk(); const b = await mk();
  const ra = await a.emit('room:create', { nickname: 'Alice' });
  assert.equal(ra.ok, true);
  assert.match(ra.code, /^[A-HJ-NP-Z2-9]{6}$/);
  const rb = await b.emit('room:join', { code: ra.code.toLowerCase(), nickname: 'Bob' });
  assert.equal(rb.ok, true);
  await a.emit('room:ready', { ready: true });
  await b.emit('room:ready', { ready: true });
  const s = await a.emit('room:start', {});
  assert.equal(s.ok, true);
  await a.waitFor((v) => v.game); await b.waitFor((v) => v.game);
  return { a, b, ra, rb, code: ra.code };
}
/** Both players confirm a ban (default: both ban the first community card). */
async function banBoth(a, b, ia = 0, ib = ia) {
  await a.waitFor((v) => v.state === 'BAN_SELECTION'); await b.waitFor((v) => v.state === 'BAN_SELECTION');
  assert.equal((await a.emit('game:ban', { cardId: a.view.game.community[ia].id })).ok, true);
  assert.equal((await b.emit('game:ban', { cardId: b.view.game.community[ib].id })).ok, true);
  await a.waitFor((v) => v.state === 'CARD_SELECTION'); await b.waitFor((v) => v.state === 'CARD_SELECTION');
}
async function startedGameBanned() { const g = await startedGame(); await banBoth(g.a, g.b); return g; }
const pick = (c) => c.view.game.hand.slice(0, 2).map((x) => x.id);

test('lobby flow: join, ready, host-only start, full room', async () => {
  const a = await mk(); const b = await mk(); const c = await mk();
  const { code } = await a.emit('room:create', { nickname: 'A' });
  assert.equal((await c.emit('room:join', { code: 'ZZZZZZ', nickname: 'X' })).error, 'ROOM_NOT_FOUND');
  assert.equal((await c.emit('room:join', { code: 'nope', nickname: 'X' })).error, 'ROOM_NOT_FOUND');
  assert.equal((await b.emit('room:join', { code, nickname: 'x'.repeat(30) })).error, 'BAD_NICKNAME');
  assert.equal((await b.emit('room:join', { code, nickname: 'B' })).ok, true);
  assert.equal((await c.emit('room:join', { code, nickname: 'C' })).error, 'ROOM_FULL');
  assert.equal((await a.emit('room:start', {})).error, 'NOT_READY');
  await a.emit('room:ready', { ready: true });
  await b.emit('room:ready', { ready: true });
  assert.equal((await b.emit('room:start', {})).error, 'NOT_HOST');
  assert.equal((await a.emit('room:start', {})).ok, true);
  await b.waitFor((v) => v.state === 'BAN_SELECTION');
});

test('full online game: simultaneous submit, hidden until both submitted, then reveal', async () => {
  const { a, b } = await startedGameBanned();
  assert.equal(a.view.game.hand.length, 14);
  assert.equal(a.view.game.community.length, 4);

  const sa = await a.emit('game:submit', { cardIds: pick(a) });
  assert.equal(sa.ok, true);
  await b.waitFor((v) => v.game.opponent.submitted);
  // Bob must learn only "submitted", nothing about Alice's cards.
  const aliceIds = new Set(a.view.game.hand.map((x) => x.id));
  const bobJson = JSON.stringify(b.view);
  for (const id of aliceIds) assert.ok(!bobJson.includes(`"${id}"`), 'leaked ' + id);
  assert.equal(b.view.game.history.length, 0);
  assert.equal((await a.emit('game:submit', { cardIds: pick(a) })).error, 'ALREADY_SUBMITTED');

  await b.emit('game:submit', { cardIds: pick(b) });
  const va = await a.waitFor((v) => v.game.history.length === 1);
  await b.waitFor((v) => v.game.history.length === 1);
  assert.ok(['ROUND_RESULT', 'GAME_OVER'].includes(va.state));
  assert.equal(va.game.hand.length, 12);
  assert.equal(va.game.history[0].me.cards.length, 2);
  assert.equal(va.game.history[0].opponent.cards.length, 2);
});

test('plays a whole match to completion over sockets, then rematch resets', async () => {
  const { a, b } = await startedGame();
  for (let r = 1; r <= 7; r++) {
    await a.waitFor((v) => v.game.round === r && v.state === 'BAN_SELECTION');
    await banBoth(a, b, r % 4, (r + 1) % 4);
    assert.equal((await a.emit('game:submit', { cardIds: pick(a) })).ok, true);
    assert.equal((await b.emit('game:submit', { cardIds: pick(b) })).ok, true);
    await a.waitFor((v) => v.game.history.length === r);
    if (a.view.state === 'GAME_OVER') break;
    await a.emit('game:next', {}); await a.emit('game:next', {}); // duplicate must be harmless
    await b.emit('game:next', {});
  }
  await a.waitFor((v) => v.state === 'GAME_OVER');
  await b.waitFor((v) => v.state === 'GAME_OVER');
  const res = a.view.game.result;
  assert.ok(['me', 'opponent', 'draw'].includes(res.winner));
  assert.equal(a.view.game.scores.me, b.view.game.scores.opponent);
  assert.equal((await a.emit('game:next', {})).ok, false);

  await a.emit('game:rematch', {});
  await a.waitFor((v) => v.players.find((p) => p.seat === 0).rematch);
  assert.equal(a.view.state, 'GAME_OVER');
  await b.emit('game:rematch', {});
  const v = await a.waitFor((x) => x.state === 'BAN_SELECTION' && x.game.round === 1);
  assert.deepEqual(v.game.ban, { mine: null, opponentConfirmed: false, opponent: null });
  assert.equal(v.game.history.length, 0);
  assert.deepEqual(v.game.scores, { me: 0, opponent: 0 });
  assert.equal(v.game.hand.length, 14);
});

test('security: no tokens, no opponent hand, no future community in any message', async () => {
  const { a, b, ra, rb } = await startedGame();
  await a.waitFor((v) => v.game);
  for (const [me, other, otherSession] of [[a, b, rb], [b, a, ra]]) {
    const all = me.rawMessages.join('\n');
    assert.ok(!all.includes(otherSession.token), 'opponent token leaked');
    for (const c of other.view.game.hand) assert.ok(!all.includes(`"${c.id}"`), 'opponent card leaked: ' + c.id);
    assert.ok(!/communityDeck|socketId/.test(all));
  }
  // views never contain the viewer-agnostic secrets
  assert.ok(!JSON.stringify(a.view).includes('token'));
  assert.ok(!JSON.stringify(a.view).includes('socketId'));
  // only the current round's 4 community cards are visible
  assert.equal(a.view.game.community.length, 4);
});

test('security: forged scores/hands and cross-room actions are ignored or rejected', async () => {
  const g1 = await startedGameBanned();
  const g2 = await startedGameBanned();
  // client-supplied extras are ignored
  const forged = await g1.a.emit('game:submit', { cardIds: pick(g1.a), scores: { me: 99 }, hand: 'x', roomCode: g2.code, winner: 'me' });
  assert.equal(forged.ok, true);
  assert.deepEqual(g1.a.view.game.scores, { me: 0, opponent: 0 });
  // cards from another room's player are not in my hand
  const foreign = g2.a.view.game.hand.filter((c) => !g1.b.view.game.hand.some((h) => h.id === c.id));
  if (foreign.length >= 2) {
    const r = await g1.b.emit('game:submit', { cardIds: [foreign[0].id, foreign[1].id] });
    assert.equal(r.ok, false);
  }
  // game 2 is untouched by game 1 traffic
  assert.equal(g2.b.view.game.opponent.submitted, false);
  // a socket outside any room cannot act
  const lone = await mk();
  assert.equal((await lone.emit('game:submit', { cardIds: ['SA', 'S2'] })).error, 'NOT_IN_ROOM');
  assert.equal((await lone.emit('room:start', {})).error, 'NOT_IN_ROOM');
  assert.equal((await lone.emit('game:next', null)).ok, false);
  // wrong-phase actions
  assert.equal((await g1.a.emit('game:next', {})).ok, false);
  assert.equal((await g1.a.emit('game:rematch', {})).ok, false);
  assert.equal((await g1.a.emit('room:ready', { ready: false })).ok, false);
});

test('reconnect: disconnect is shown, rejoin with token restores full state; bad token rejected', async () => {
  const { a, b, ra, code } = await startedGameBanned();
  await a.emit('game:submit', { cardIds: pick(a) });
  const submitted = pick(a);
  const handBefore = a.view.game.hand.map((c) => c.id).sort().join();
  a.socket.close();
  const v = await b.waitFor((x) => x.players.some((p) => p.seat === 0 && !p.connected));
  assert.equal(v.state, 'WAITING_FOR_OPPONENT'); // no forfeit on disconnect

  const a2 = await mk();
  assert.equal((await a2.emit('room:rejoin', { code, token: 'deadbeef' })).error, 'SESSION_INVALID');
  assert.equal((await a2.emit('room:rejoin', { code, token: b.view && 'x'.repeat(48) })).ok, false);
  const re = await a2.emit('room:rejoin', { code, token: ra.token });
  assert.equal(re.ok, true);
  const restored = await a2.waitFor((x) => x.game);
  assert.equal(restored.you, 0);
  assert.deepEqual(restored.game.mySubmission, submitted);
  assert.equal(restored.game.hand.map((c) => c.id).sort().join(), handBefore);
  assert.equal(restored.game.round, 1);
  await b.waitFor((x) => x.players.every((p) => p.connected));
  // game continues normally
  await b.emit('game:submit', { cardIds: pick(b) });
  await a2.waitFor((x) => x.game.history.length === 1);
});

test('leaving a room returns the other player to the lobby; empty rooms are removed', async () => {
  const { a, b, code } = await startedGame();
  assert.equal((await b.emit('room:leave', {})).ok, true);
  const v = await a.waitFor((x) => x.state === 'LOBBY' && x.players.length === 1);
  assert.equal(v.game, null);
  assert.equal(v.notice, 'OPPONENT_LEFT_GAME');
  assert.equal((await a.emit('room:leave', {})).ok, true);
  assert.equal(srv.manager.get(code), null);
});

// ---------- Community card BAN over sockets ----------
test('ban online: opponent target hidden until both confirm, then revealed to both at once', async () => {
  const { a, b } = await startedGame();
  await a.waitFor((v) => v.state === 'BAN_SELECTION'); await b.waitFor((v) => v.state === 'BAN_SELECTION');
  const comm = a.view.game.community.map((c) => c.id);
  assert.equal((await a.emit('game:submit', { cardIds: pick(a) })).error, 'BAN_PHASE');
  assert.equal((await a.emit('game:ban', { cardId: a.view.game.hand[0].id })).error, 'BAD_BAN');
  const before = b.rawMessages.length;
  assert.equal((await a.emit('game:ban', { cardId: comm[2] })).ok, true);
  assert.equal((await a.emit('game:ban', { cardId: comm[3] })).error, 'ALREADY_BANNED');
  await b.waitFor((v) => v.game.ban.opponentConfirmed);
  assert.equal(b.view.game.ban.opponent, null);
  assert.equal(a.view.game.ban.mine, comm[2]);
  // Nothing sent to B so far names A's choice in any ban field.
  for (const m of b.rawMessages.slice(before)) {
    const msg = JSON.parse(m);
    if (msg && msg.game) assert.equal(msg.game.ban.opponent, null);
  }
  assert.equal((await b.emit('game:ban', { cardId: comm[2] })).ok, true); // same card is allowed
  await a.waitFor((v) => v.state === 'CARD_SELECTION'); await b.waitFor((v) => v.state === 'CARD_SELECTION');
  assert.equal(a.view.game.ban.opponent, comm[2]);
  assert.equal(b.view.game.ban.opponent, comm[2]);
  await a.emit('game:submit', { cardIds: pick(a) }); await b.emit('game:submit', { cardIds: pick(b) });
  await a.waitFor((v) => v.game.history.length === 1);
  const h = a.view.game.history[0];
  assert.equal(h.me.banned, comm[2]); assert.equal(h.opponent.banned, comm[2]);
  assert.ok(!h.me.eval.cardIds.includes(comm[2]) && !h.opponent.eval.cardIds.includes(comm[2]));
});

test('ban online: reconnect during ban selection and after confirming restores the ban state', async () => {
  const { a, b, ra, code } = await startedGame();
  await a.waitFor((v) => v.state === 'BAN_SELECTION');
  const comm = a.view.game.community.map((c) => c.id);
  // 1) reconnect before confirming: still in ban selection, nothing confirmed
  a.socket.close();
  await b.waitFor((x) => x.players.some((p) => p.seat === 0 && !p.connected));
  const a2 = await mk();
  assert.equal((await a2.emit('room:rejoin', { code, token: ra.token })).ok, true);
  const r1 = await a2.waitFor((x) => x.game);
  assert.equal(r1.state, 'BAN_SELECTION');
  assert.deepEqual(r1.game.ban, { mine: null, opponentConfirmed: false, opponent: null });
  // 2) A confirms, then reconnects while B is still choosing
  assert.equal((await a2.emit('game:ban', { cardId: comm[1] })).ok, true);
  a2.socket.close();
  await b.waitFor((x) => x.players.some((p) => p.seat === 0 && !p.connected));
  const a3 = await mk();
  assert.equal((await a3.emit('room:rejoin', { code, token: ra.token })).ok, true);
  const r2 = await a3.waitFor((x) => x.game);
  assert.equal(r2.state, 'BAN_SELECTION');
  assert.equal(r2.game.ban.mine, comm[1]);
  assert.equal((await a3.emit('game:ban', { cardId: comm[0] })).error, 'ALREADY_BANNED');
  // B's view after A's reconnect: knows A confirmed, not what
  await b.waitFor((x) => x.game.ban.opponentConfirmed);
  assert.equal(b.view.game.ban.opponent, null);
  // 3) B confirms → both revealed to the reconnected A
  assert.equal((await b.emit('game:ban', { cardId: comm[3] })).ok, true);
  const r3 = await a3.waitFor((x) => x.state === 'CARD_SELECTION');
  assert.deepEqual(r3.game.ban, { mine: comm[1], opponentConfirmed: true, opponent: comm[3] });
});
