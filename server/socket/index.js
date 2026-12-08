'use strict';
/*
 * Socket.IO layer. Authority rules:
 *  - The room/player a socket acts on comes from socket.data (set by the server
 *    on create/join/rejoin) — NEVER from client-supplied room codes after joining.
 *  - Clients only send intentions (card ids, ready flag). All results are computed here.
 */
const { GameError } = require('../utils/errors');
const { cleanNickname, normalizeRoomCode } = require('../utils/validate');

function attach(io, manager) {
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
    socket.data = { code: room.code, pid: player.pid };
    socket.join(room.code);
  }

  io.on('connection', (socket) => {
    socket.data = {};
    let bucket = { t: Date.now(), n: 0 };

    const reply = (ack, payload) => { if (typeof ack === 'function') ack(payload); };
    const on = (event, handler, { needRoom = true } = {}) => {
      socket.on(event, (payload, ack) => {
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
          const result = handler(payload, ctx) || {};
          reply(ack, { ok: true, ...result });
          if (ctx.room && manager.get(ctx.room.code)) broadcast(ctx.room);
        } catch (err) {
          if (!(err instanceof GameError)) console.error('[socket error]', event, err);
          reply(ack, { ok: false, error: err instanceof GameError ? err.code : 'SERVER_ERROR', message: err instanceof GameError ? err.message : 'Server error' });
        }
      });
    };

    const requireFree = () => { if (socket.data.code) throw new GameError('ALREADY_IN_ROOM', 'Leave your current room first'); };

    on('room:create', (p) => {
      requireFree();
      const nickname = cleanNickname(p.nickname);
      if (!nickname) throw new GameError('BAD_NICKNAME', 'Invalid nickname');
      const room = manager.create();
      const player = room.addPlayer(nickname);
      bind(socket, room, player);
      broadcast(room);
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    on('room:join', (p) => {
      requireFree();
      const nickname = cleanNickname(p.nickname);
      if (!nickname) throw new GameError('BAD_NICKNAME', 'Invalid nickname');
      const room = manager.get(normalizeRoomCode(p.code));
      if (!room) throw new GameError('ROOM_NOT_FOUND', 'Room not found');
      const player = room.addPlayer(nickname);
      bind(socket, room, player);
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

    on('room:ready', (p, { room, player }) => room.setReady(player.pid, p.ready !== false));
    on('room:start', (p, { room, player }) => room.startGame(player.pid));
    on('game:submit', (p, { room, player }) => room.submit(player.pid, p.cardIds));
    on('game:next', (p, { room, player }) => room.nextRound(player.pid));
    on('game:rematch', (p, { room, player }) => room.rematch(player.pid));

    on('room:leave', (p, { room, player }) => {
      const code = room.code;
      room.removePlayer(player.pid);
      socket.leave(code);
      socket.data = {};
      if (room.isEmpty()) manager.remove(code);
      else broadcast(room);
    });

    socket.on('disconnect', () => {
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
}

module.exports = { attach };
