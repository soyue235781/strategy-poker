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
const bot = require('../ai/bot');
const { oracleFor } = require('../ai/oracle');
const { RANKED, tierFor, seasonKey, seasonEnd } = require('../../shared/ranked');

const MATCH_MODES = ['quick', 'ranked'];
const AI_LEVELS = bot.AI_LEVELS; // easy normal hard master joker

function attach(io, manager, { store, verifyGoogle, forfeitGraceMs = RANKED.FORFEIT_GRACE_MS, botDelay = [900, 2100], aiPool, aiJokerPeek = 100 }) {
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
    clearTimeout(player.forfeitTimer);
    player.socketId = socket.id;
    player.connected = true;
    if (socket.data.userId && !player.userId) player.userId = socket.data.userId;
    socket.data.code = room.code;
    socket.data.pid = player.pid;
    socket.join(room.code);
  }

  // ---------- accounts / ranked ----------
  async function profileOf(userId) {
    const season = seasonKey();
    const [stats, ranked, rank] = await Promise.all([store.stats(userId), store.ranked(userId, season), store.rankOf(userId, season)]);
    return { stats, ranked: { ...ranked, rank, seasonEnd: seasonEnd() } };
  }

  function pushProfile(socketId, userId) {
    profileOf(userId)
      .then((profile) => io.to(socketId).emit('account:profile', profile))
      .catch((err) => console.error('[db] profile', err.message));
  }

  /** Save a finished game's result, exactly once per game. AI games are not recorded. */
  function recordIfOver(room) {
    const g = room.game;
    if (!g || !g.isOver() || g.recorded) return;
    g.recorded = true;
    if (room.mode === 'ai') return;
    const userIds = room.players.map((p) => p.userId || null);
    if (!userIds.some(Boolean)) return;
    if (userIds[0] && userIds[0] === userIds[1]) return; // same account on both seats: not counted
    const seats = room.players.map((p) => ({ player: p, userId: p.userId }));
    const ranked = room.mode === 'ranked' && userIds[0] && userIds[1];
    const job = store.recordGame({ userIds, scores: [...g.scores], winnerSeat: g.winner, mode: room.mode })
      .then(() => (ranked ? store.recordRanked({ season: room.season, userIds, winnerSeat: g.winner }) : null))
      .then((result) => {
        if (result && manager.get(room.code) === room && room.game === g) { room.rankedResult = result; broadcast(room); }
        seats.forEach((s) => { if (s.userId && s.player.socketId) pushProfile(s.player.socketId, s.userId); });
      });
    job.catch((err) => console.error('[db] record', err.message));
  }

  function rememberNickname(socket, nickname) {
    if (socket.data.userId) store.setNickname(socket.data.userId, nickname).catch((err) => console.error('[db] nickname', err.message));
  }

  // ---------- AI ----------
  /** Ask the AI pool for this bot's decision, then apply it if the game is still where it was. */
  function thinkAndAct(room, b, g, seat) {
    const phaseOf = (s) => (s === 'BAN_SELECTION' ? 'ban' : s === 'CARD_SELECTION' || s === 'WAITING_FOR_OPPONENT' ? 'submit' : s);
    const phase = phaseOf(g.state); const round = g.round;
    // stale = room closed, new game, or we moved past this decision (the human acting meanwhile is fine)
    const gone = () => manager.get(room.code) !== room || room.game !== g;
    const stale = () => gone() || g.round !== round || phaseOf(g.state) !== phase;
    const opts = { difficulty: b.difficulty, style: b.style, budgetMs: (bot.DIFFICULTY[b.difficulty] || {}).budgetMs };
    // Joker only: fixed partial view of the opponent hand, computed here and passed as data.
    if (b.difficulty === 'joker') opts.oracle = oracleFor(g, seat, aiJokerPeek);
    room.botBusy = true;
    aiPool.decide(g.viewFor(seat), opts, stale).then((out) => {
      room.botBusy = false;
      if (!out || stale()) { if (!gone()) scheduleBot(room); return; }
      try {
        if (out.action === 'ban') room.ban(b.pid, out.cardId); else room.submit(b.pid, out.cardIds);
      } catch (err) { if (!(err instanceof GameError)) console.error('[bot]', err); }
      broadcast(room);
      scheduleBot(room);
    });
  }

  function scheduleBot(room) {
    const b = room.bot;
    const g = room.game;
    if (!b || !g || room.botTimer || room.botBusy || manager.get(room.code) !== room) return;
    const seat = room.seatOf(b.pid);
    let action = null; let delay = 0;
    if (g.state === 'BAN_SELECTION' && !g.bans[seat]) {
      action = () => thinkAndAct(room, b, g, seat);
      delay = botDelay[0] * 0.6 + Math.random() * (botDelay[1] - botDelay[0]) * 0.5;
    } else if ((g.state === 'CARD_SELECTION' || g.state === 'WAITING_FOR_OPPONENT') && !g.pending[seat]) {
      action = () => thinkAndAct(room, b, g, seat);
      delay = botDelay[0] + Math.random() * (botDelay[1] - botDelay[0]);
    } else if (g.state === 'ROUND_RESULT' && !g.nextReady[seat]) {
      action = () => room.nextRound(b.pid); delay = 200;
    } else if (g.isOver() && !b.rematch) {
      action = () => room.rematch(b.pid); delay = 600;
    }
    if (!action) return;
    const isDecision = g.state === 'BAN_SELECTION' || g.state === 'CARD_SELECTION' || g.state === 'WAITING_FOR_OPPONENT';
    room.botTimer = setTimeout(() => {
      room.botTimer = null;
      if (manager.get(room.code) !== room || room.game !== g) return;
      if (isDecision) { action(); return; } // thinkAndAct applies, broadcasts and reschedules itself
      try { action(); } catch (err) { if (!(err instanceof GameError)) console.error('[bot]', err); }
      broadcast(room);
      scheduleBot(room);
    }, delay);
  }

  // ---------- ranked forfeit ----------
  function forfeit(room, player) {
    const g = room.game;
    if (!g || g.isOver()) return;
    g.forfeit(room.seatOf(player.pid));
    broadcast(room);
    recordIfOver(room);
  }
  function armForfeit(room, player) {
    if (room.mode !== 'ranked' || !room.game || room.game.isOver()) return;
    clearTimeout(player.forfeitTimer);
    player.forfeitTimer = setTimeout(() => {
      if (manager.get(room.code) === room && !player.connected) forfeit(room, player);
    }, forfeitGraceMs);
  }

  // ---------- matchmaking ----------
  function runMatches() {
    for (;;) {
      const pair = matchmaker.takePair((id) => {
        const s = io.sockets.sockets.get(id);
        return !!(s && s.connected && s.data.queued && !s.data.code);
      });
      if (!pair) return;
      const mode = pair[0].mode;
      const room = manager.create({ mode, season: mode === 'ranked' ? seasonKey() : null });
      const sockets = pair.map((e) => io.sockets.sockets.get(e.socketId));
      pair.forEach((e, i) => {
        const player = room.addPlayer(e.nickname);
        sockets[i].data.queued = false;
        bind(sockets[i], room, player);
      });
      room.players.forEach((p) => room.setReady(p.pid, true));
      room.startGame(room.players[0].pid);
      sockets.forEach((s, i) => s.emit('match:found', { code: room.code, token: room.players[i].token, mode }));
      broadcast(room);
    }
  }
  const matchTicker = setInterval(runMatches, 2000); // ranked windows widen over time
  matchTicker.unref();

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
          if (ctx.room && manager.get(ctx.room.code)) { broadcast(ctx.room); recordIfOver(ctx.room); scheduleBot(ctx.room); }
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
      return { nickname: user.nickname, ...(await profileOf(user.id)) };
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
      if (socket.data.queued) { matchmaker.remove(socket.id); socket.data.queued = false; }
      await store.deleteSession(p.accountToken);
      socket.data.userId = null;
    }, { needRoom: false });

    on('account:profile', async () => {
      if (!socket.data.userId) throw new GameError('NOT_LOGGED_IN', 'Not logged in');
      return { profile: await profileOf(socket.data.userId) };
    }, { needRoom: false });

    /** Season leaderboard. Only nicknames and ranked numbers — never account ids. */
    on('rank:board', async () => {
      const season = seasonKey();
      const rows = await store.leaderboard(season, 50);
      const top = rows.map((r, i) => ({
        rank: i + 1, nickname: r.nickname || '이름 없음', mmr: r.mmr, tier: tierFor(r.mmr).key,
        wins: r.wins, losses: r.losses, draws: r.draws, isMe: !!socket.data.userId && r.userId === socket.data.userId,
      }));
      return { season, seasonEnd: seasonEnd(), top };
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
      if (!room || room.mode !== 'custom') throw new GameError('ROOM_NOT_FOUND', 'Room not found');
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
      if (!room || !player || player.left) throw new GameError('SESSION_INVALID', 'Session expired');
      bind(socket, room, player);
      room.touch();
      broadcast(room);
      scheduleBot(room);
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    // ----- matchmaking: quick / ranked -----
    on('match:join', async (p) => {
      requireFree();
      const mode = p.mode === undefined ? 'quick' : p.mode;
      if (!MATCH_MODES.includes(mode)) throw new GameError('BAD_INPUT', 'Unknown mode');
      const nickname = nicknameFrom(p);
      const entry = { socketId: socket.id, nickname, mode, userId: socket.data.userId || null };
      if (mode === 'ranked') {
        if (!socket.data.userId) throw new GameError('LOGIN_REQUIRED', 'Ranked needs a Google login');
        if (matchmaker.hasUser('ranked', socket.data.userId)) throw new GameError('ALREADY_QUEUED', 'Already searching in another tab');
        entry.mmr = (await store.ranked(socket.data.userId, seasonKey())).mmr;
        if (socket.data.queued || socket.data.code) throw new GameError('IN_QUEUE', 'Already busy'); // changed while awaiting
      }
      matchmaker.enqueue(entry);
      socket.data.queued = true;
      rememberNickname(socket, nickname);
      setImmediate(runMatches); // after the ack, so the client sees "searching" before "found"
      return { queued: true, mode };
    }, { needRoom: false });

    on('match:cancel', () => {
      matchmaker.remove(socket.id);
      const wasQueued = !!socket.data.queued;
      socket.data.queued = false;
      return { cancelled: wasQueued };
    }, { needRoom: false });

    // ----- vs AI -----
    on('ai:start', (p) => {
      requireFree();
      const nickname = nicknameFrom(p);
      const difficulty = p.difficulty;
      if (!AI_LEVELS.includes(difficulty)) throw new GameError('BAD_INPUT', 'Unknown difficulty');
      const room = manager.create({ mode: 'ai' });
      const player = room.addPlayer(nickname);
      room.addBot(difficulty);
      bind(socket, room, player);
      room.players.forEach((x) => room.setReady(x.pid, true));
      room.startGame(player.pid);
      broadcast(room);
      scheduleBot(room);
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    // ----- game -----
    on('room:ready', (p, { room, player }) => room.setReady(player.pid, p.ready !== false));
    on('room:start', (p, { room, player }) => room.startGame(player.pid));
    on('game:ban', (p, { room, player }) => room.ban(player.pid, p.cardId));
    on('game:submit', (p, { room, player }) => room.submit(player.pid, p.cardIds));
    on('game:next', (p, { room, player }) => room.nextRound(player.pid));
    on('game:rematch', (p, { room, player }) => room.rematch(player.pid));

    on('room:leave', (p, { room, player }) => {
      const code = room.code;
      socket.leave(code);
      delete socket.data.code;
      delete socket.data.pid;
      if (room.mode === 'custom') {
        room.removePlayer(player.pid);
        if (room.isEmpty()) manager.remove(code);
        return;
      }
      // Matched / AI rooms are single-use: leaving a running matched game forfeits it.
      if (room.isMatched) forfeit(room, player);
      player.left = true;
      player.connected = false;
      player.socketId = null;
      clearTimeout(player.forfeitTimer);
      if (room.humans().every((x) => x.left)) manager.remove(code);
    });

    socket.on('disconnect', () => {
      matchmaker.remove(socket.id);
      const room = manager.get(socket.data.code);
      const player = room && room.playerByPid(socket.data.pid);
      if (room && player && player.socketId === socket.id) {
        player.connected = false;
        player.socketId = null;
        room.touch();
        armForfeit(room, player);
        broadcast(room);
      }
    });
  });

  return { matchmaker, stop: () => clearInterval(matchTicker) };
}

module.exports = { attach };
