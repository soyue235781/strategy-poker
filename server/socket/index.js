'use strict';
/*
 * Socket.IO layer. Authority rules:
 *  - The room/player a socket acts on comes from socket.data (set by the server
 *    on create/join/rejoin/match) — NEVER from client-supplied room codes after joining.
 *  - The account a socket acts as (socket.data.userId) is set only after the server verified
 *    a Google ID token or a stored login session.
 *  - Clients only send intentions (card ids, ready flag). All results are computed here.
 */
const { GameError } = require('../utils/errors');
const { cleanNickname, normalizeRoomCode } = require('../utils/validate');
const Matchmaker = require('../game/Matchmaker');

function attach(io, manager, { store, verifyGoogle }) {
  const matchmaker = new Matchmaker();

  function broadcast(room) {
    for (const p of room.players) {
      if (p.connected && p.socketId) io.to(p.socketId).emit('room:state', room.viewFor(p.pid));
    }
  }

  function bind(socket, room, player) {
    // Kick a stale socket still holding this seat (e.g. second tab / reconnect race).
    if (player.socketId && player.socketId !== socket.id) {
      const old = io.sockets.sockets.get(player.socketId);
      if (old) { old.data = {}; old.emit('room:kicked'); old.disconnect(true); }
    }
    player.socketId = socket.id;
    player.connected = true;
    if (socket.data.userId && !player.userId) player.userId = socket.data.userId;
    socket.data.code = room.code;
    socket.data.pid = player.pid;
    socket.join(room.code);
  }

  async function profileOf(userId) { return { stats: await store.stats(userId) }; }

  function pushProfile(socketId, userId) {
    profileOf(userId)
      .then((profile) => io.to(socketId).emit('account:profile', profile))
      .catch((err) => console.error('[db] profile', err.message));
  }

  /** Save a finished game's result for the logged-in players, exactly once per game. */
  function recordIfOver(room) {
    const g = room.game;
    if (!g || !g.isOver() || g.recorded) return;
    g.recorded = true;
    const userIds = room.players.map((p) => p.userId || null);
    if (!userIds.some(Boolean)) return;
    if (userIds[0] && userIds[0] === userIds[1]) return; // same account on both seats: not counted
    const seats = room.players.map((p) => ({ socketId: p.socketId, userId: p.userId }));
    store.recordGame({ userIds, scores: [...g.scores], winnerSeat: g.winner })
      .then(() => seats.forEach((s) => { if (s.userId && s.socketId) pushProfile(s.socketId, s.userId); }))
      .catch((err) => console.error('[db] recordGame', err.message));
  }

  function rememberNickname(socket, nickname) {
    if (socket.data.userId) store.setNickname(socket.data.userId, nickname).catch((err) => console.error('[db] nickname', err.message));
  }

  /** Pair up waiting players: create a room, seat both, mark ready and start immediately. */
  function runMatches() {
    for (;;) {
      const pair = matchmaker.takePair((id) => {
        const s = io.sockets.sockets.get(id);
        return !!(s && s.connected && s.data.queued && !s.data.code);
      });
      if (!pair) return;
      const room = manager.create();
      const sockets = pair.map((e) => io.sockets.sockets.get(e.socketId));
      pair.forEach((e, i) => {
        const player = room.addPlayer(e.nickname);
        sockets[i].data.queued = false;
        bind(sockets[i], room, player);
      });
      room.players.forEach((p) => room.setReady(p.pid, true));
      room.startGame(room.players[0].pid);
      sockets.forEach((s, i) => s.emit('match:found', { code: room.code, token: room.players[i].token }));
      broadcast(room);
    }
  }

  io.on('connection', (socket) => {
    socket.data = {};
    let bucket = { t: Date.now(), n: 0 };

    const reply = (ack, payload) => { if (typeof ack === 'function') ack(payload); };
    const on = (event, handler, { needRoom = true } = {}) => {
      socket.on(event, async (payload, ack) => {
        try {
          const now = Date.now();
          if (now - bucket.t > 5000) bucket = { t: now, n: 0 };
          if (++bucket.n > 60) throw new GameError('RATE_LIMIT', 'Too many requests');
          if (payload === null || (payload !== undefined && typeof payload !== 'object')) throw new GameError('BAD_INPUT', 'Invalid payload');
          payload = payload || {};
          let ctx = {};
          if (needRoom) {
            const room = manager.get(socket.data.code);
            const player = room && room.playerByPid(socket.data.pid);
            if (!room || !player || player.socketId !== socket.id) throw new GameError('NOT_IN_ROOM', 'You are not in a room');
            ctx = { room, player };
          }
          const result = (await handler(payload, ctx)) || {};
          reply(ack, { ok: true, ...result });
          if (ctx.room && manager.get(ctx.room.code)) { broadcast(ctx.room); recordIfOver(ctx.room); }
        } catch (err) {
          if (!(err instanceof GameError)) console.error('[socket error]', event, err);
          reply(ack, { ok: false, error: err instanceof GameError ? err.code : 'SERVER_ERROR', message: err instanceof GameError ? err.message : 'Server error' });
        }
      });
    };

    const requireFree = () => {
      if (socket.data.code) throw new GameError('ALREADY_IN_ROOM', 'Leave your current room first');
      if (socket.data.queued) throw new GameError('IN_QUEUE', 'Cancel matchmaking first');
    };
    const nicknameFrom = (p) => {
      const nickname = cleanNickname(p.nickname);
      if (!nickname) throw new GameError('BAD_NICKNAME', 'Invalid nickname');
      return nickname;
    };

    // ----- account -----
    async function signedIn(user) {
      socket.data.userId = user.id;
      // Link a seat this socket already holds (e.g. login restored after a reconnect).
      const room = manager.get(socket.data.code);
      const player = room && room.playerByPid(socket.data.pid);
      if (player && !player.userId) player.userId = user.id;
      return { nickname: user.nickname, stats: await store.stats(user.id) };
    }

    on('auth:google', async (p) => {
      let sub;
      try { ({ sub } = await verifyGoogle(p.credential)); } catch (e) { throw new GameError('AUTH_FAILED', 'Google sign-in failed'); }
      const user = await store.findOrCreateGoogleUser(sub);
      const accountToken = await store.createSession(user.id);
      return { accountToken, profile: await signedIn(user) };
    }, { needRoom: false });

    on('auth:resume', async (p) => {
      const user = await store.userBySession(p.accountToken);
      if (!user) throw new GameError('AUTH_EXPIRED', 'Login expired');
      return { profile: await signedIn(user) };
    }, { needRoom: false });

    on('auth:logout', async (p) => {
      await store.deleteSession(p.accountToken);
      socket.data.userId = null;
    }, { needRoom: false });

    on('account:profile', async () => {
      if (!socket.data.userId) throw new GameError('NOT_LOGGED_IN', 'Not logged in');
      return { profile: await profileOf(socket.data.userId) };
    }, { needRoom: false });

    // ----- rooms -----
    on('room:create', (p) => {
      requireFree();
      const nickname = nicknameFrom(p);
      const room = manager.create();
      const player = room.addPlayer(nickname);
      bind(socket, room, player);
      rememberNickname(socket, nickname);
      broadcast(room);
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    on('room:join', (p) => {
      requireFree();
      const nickname = nicknameFrom(p);
      const room = manager.get(normalizeRoomCode(p.code));
      if (!room) throw new GameError('ROOM_NOT_FOUND', 'Room not found');
      const player = room.addPlayer(nickname);
      bind(socket, room, player);
      rememberNickname(socket, nickname);
      broadcast(room);
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    on('room:rejoin', (p) => {
      requireFree();
      const room = manager.get(p.code);
      const player = room && room.playerByToken(p.token);
      if (!room || !player) throw new GameError('SESSION_INVALID', 'Session expired');
      bind(socket, room, player);
      room.touch();
      broadcast(room);
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    // ----- quick match -----
    on('match:join', (p) => {
      requireFree();
      const nickname = nicknameFrom(p);
      matchmaker.enqueue({ socketId: socket.id, nickname });
      socket.data.queued = true;
      rememberNickname(socket, nickname);
      setImmediate(runMatches); // after the ack, so the client sees "searching" before "found"
      return { queued: true };
    }, { needRoom: false });

    on('match:cancel', () => {
      matchmaker.remove(socket.id);
      const wasQueued = !!socket.data.queued;
      socket.data.queued = false;
      return { cancelled: wasQueued };
    }, { needRoom: false });

    // ----- game -----
    on('room:ready', (p, { room, player }) => room.setReady(player.pid, p.ready !== false));
    on('room:start', (p, { room, player }) => room.startGame(player.pid));
    on('game:submit', (p, { room, player }) => room.submit(player.pid, p.cardIds));
    on('game:next', (p, { room, player }) => room.nextRound(player.pid));
    on('game:rematch', (p, { room, player }) => room.rematch(player.pid));

    on('room:leave', (p, { room, player }) => {
      const code = room.code;
      room.removePlayer(player.pid);
      socket.leave(code);
      delete socket.data.code;
      delete socket.data.pid;
      if (room.isEmpty()) manager.remove(code);
      else broadcast(room);
    });

    socket.on('disconnect', () => {
      matchmaker.remove(socket.id);
      const room = manager.get(socket.data.code);
      const player = room && room.playerByPid(socket.data.pid);
      if (room && player && player.socketId === socket.id) {
        player.connected = false;
        player.socketId = null;
        room.touch();
        broadcast(room);
      }
    });
  });

  return { matchmaker };
}

module.exports = { attach };
