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
const { randomBotName } = require('../ai/botNames');
const { cleanNickname, normalizeRoomCode } = require('../utils/validate');
const Matchmaker = require('../game/Matchmaker');
const bot = require('../ai/bot');
const { oracleFor } = require('../ai/oracle');
const { RANKED, tierFor, displayTier, seasonKey, seasonEnd } = require('../../shared/ranked');
const crypto = require('crypto');
const { CHALLENGE } = require('../../shared/challenge');
const { AI_VERSION } = require('../ai/engine/config');
const { guestHashOf } = require('../accounts/guest');
const { summarizeStats, SERVICE } = require('../accounts/challengeStore');
const { loadMatchConfig, pickQuickDifficulty, rankedAiFor } = require('../game/matchConfig');

const MATCH_MODES = ['quick', 'ranked'];
const AI_LEVELS = bot.AI_LEVELS; // easy normal hard master joker

function attach(io, manager, { store, verifyGoogle, forfeitGraceMs = RANKED.FORFEIT_GRACE_MS, botDelay = [900, 2100], aiPool, aiJokerPeek = 100, matchConfig = loadMatchConfig(), matchTickMs = 1000 }) {
  const matchmaker = new Matchmaker();
  const cfg = matchConfig;
  const jokerSize = cfg.ranked.jokerTierSize;

  function broadcast(room) {
    room.syncTurn(); // the deadline of a new phase is set before anyone sees the phase
    for (const p of room.players) {
      if (p.connected && p.socketId) io.to(p.socketId).emit('room:state', room.viewFor(p.pid));
    }
  }

  /** After anything changed in a room: tell the players, record a finished game, let the AI and the turn timer react. */
  function afterChange(room) {
    if (manager.get(room.code) !== room) return;
    broadcast(room);
    recordIfOver(room);
    scheduleBot(room);
    armTurn(room);
  }

  // ---------- turn timer (quick / ranked) ----------
  function armTurn(room) {
    clearTimeout(room.turnTimer); room.turnTimer = null;
    if (manager.get(room.code) !== room) return;
    const deadline = room.syncTurn();
    if (deadline == null) return;
    const g = room.game; const key = room.turnKey;
    room.turnTimer = setTimeout(() => {
      room.turnTimer = null;
      if (manager.get(room.code) !== room || room.game !== g || room.turnKey !== key) return;
      try { room.expireTurn(); } catch (err) {
        if (!(err instanceof GameError)) { console.error('[turn]', err); voidMatch(room, 'server_error'); }
      }
      afterChange(room);
    }, Math.max(0, deadline - Date.now()) + 30);
    room.turnTimer.unref?.();
  }

  /** Server / AI fault in a matched game: end it without a result (nothing is recorded). */
  function voidMatch(room, reason) {
    if (!room.isMatched || !room.game) return;
    if (room.game.voidGame(reason)) console.error(`[match] ${room.code} game voided: ${reason}`);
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
    if (!player.identity) player.identity = identityOf(socket); // account or anonymous browser
    socket.data.code = room.code;
    socket.data.pid = player.pid;
    socket.join(room.code);
  }

  // ---------- accounts / ranked ----------
  async function profileOf(userId) {
    const season = seasonKey();
    const [stats, vsAi, ranked, rank] = await Promise.all([store.stats(userId), store.vsAiStats(userId), store.ranked(userId, season), store.rankOf(userId, season)]);
    const prevTier = ranked.prev && ranked.prev.placed
      ? displayTier(ranked.prev.mmr, await store.rankOf(userId, ranked.prev.season), jokerSize).key : null;
    return {
      stats: { ...stats, vsAi },
      ranked: { ...ranked, rank, seasonEnd: seasonEnd(), tier: ranked.placed ? displayTier(ranked.mmr, rank, jokerSize).key : null, jokerTierSize: jokerSize, prevTier },
    };
  }
  /** Displayed tier of an account right now (Joker = current season rank 1..N). */
  async function currentTier(userId, season) {
    const [row, rank] = await Promise.all([store.ranked(userId, season), store.rankOf(userId, season)]);
    return { tier: row.placed ? displayTier(row.mmr, rank, jokerSize).key : null, rank, mmr: row.mmr, placed: row.placed };
  }

  function pushProfile(socketId, userId) {
    profileOf(userId)
      .then((profile) => io.to(socketId).emit('account:profile', profile))
      .catch((err) => console.error('[db] profile', err.message));
  }

  // ---------- Joker Challenge ----------
  // Every Joker game is one challenge attempt, recorded from the SERVER's game state only.
  const startLog = new Map(); // limit key -> [start timestamps]
  const activeChallenge = new Map(); // identity -> room code (one live challenge per identity)
  const identityOf = (socket) => (socket.data.userId ? `u:${socket.data.userId}` : socket.data.guestHash ? `g:${socket.data.guestHash}` : `s:${socket.id}`);
  const ipOf = (socket) => String(socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '').split(',')[0].trim();

  /** Sliding-window start limit per identity and per IP. Returns false when over the limit. */
  function allowStart(keys) {
    const now = Date.now();
    const lists = keys.map(([key, limit]) => {
      const l = (startLog.get(key) || []).filter((t) => now - t < CHALLENGE.START_WINDOW_MS);
      startLog.set(key, l);
      return [l, limit];
    });
    if (lists.some(([l, limit]) => l.length >= limit)) return false;
    lists.forEach(([l]) => l.push(now));
    return true;
  }
  const sweepLimits = setInterval(() => {
    const now = Date.now();
    for (const [k, l] of startLog) if (!l.some((t) => now - t < CHALLENGE.START_WINDOW_MS)) startLog.delete(k);
    for (const [k, code] of activeChallenge) { const r = manager.get(code); if (!r || !r.challenge || r.challenge.done) activeChallenge.delete(k); }
  }, 60000);
  sweepLimits.unref();

  const liveChallenge = (room) => !!(room.challenge && !room.challenge.done && room.game && !room.game.isOver());

  function beginChallenge(room, { limitKeys = null } = {}) {
    const human = room.humans()[0];
    const ch = { id: crypto.randomUUID(), game: room.game, done: false, counted: true, identity: room.challengeIdentity };
    room.challenge = ch; room.challengeResult = null;
    if (limitKeys && !allowStart(limitKeys)) { ch.counted = false; ch.ready = Promise.resolve(); return ch; } // rematch over the limit: plays, not counted
    ch.ready = store.challengeStart({ id: ch.id, userId: (human && human.userId) || null, guestHash: room.challengeGuest, aiVersion: AI_VERSION, peek: aiJokerPeek, nickname: human ? human.nickname : null })
      .catch((err) => { ch.counted = false; console.error('[db] challenge start', err.message); });
    return ch;
  }

  function finishChallenge(room) {
    const ch = room.challenge; const g = room.game;
    if (!ch || ch.done || ch.game !== g || !g.isOver()) return;
    ch.done = true;
    const human = room.humans()[0];
    const seat = room.seatOf(human.pid);
    const result = g.forfeitBy === seat ? 'forfeit' : g.winner === null ? 'draw' : g.winner === seat ? 'win' : 'loss';
    const scores = [g.scores[seat], g.scores[1 - seat]];
    ch.ready
      .then(() => (ch.counted ? store.challengeFinish({ id: ch.id, result, scores, rounds: g.history.length }) : null))
      .then((out) => {
        room.challengeResult = { result, status: !out ? 'not_counted' : out.hof ? 'registered' : out.anonymous ? 'anonymous' : 'recorded', hof: (out && out.hof) || null };
        if (manager.get(room.code) === room && room.game === g) broadcast(room);
      })
      .catch((err) => { console.error('[db] challenge finish', err.message); room.challengeResult = { result, status: 'error' }; broadcast(room); });
  }

  function voidChallenge(room, reason) {
    const ch = room.challenge;
    if (!ch || ch.done) return;
    ch.done = true;
    room.challengeResult = { result: null, status: 'void' };
    ch.ready.then(() => (ch.counted ? store.challengeVoid(ch.id, reason) : null)).catch((err) => console.error('[db] challenge void', err.message));
  }

  /**
   * Save a finished game's result, exactly once per game: in memory (g.recorded) and in the DB
   * (unique game id, one transaction for stats + MMR). Practice AI / Joker Challenge games are not
   * recorded as matches; voided games (server / AI fault) are never recorded.
   */
  function recordIfOver(room) {
    const g = room.game;
    if (!g || !g.isOver() || g.recorded) return;
    g.recorded = true;
    clearTimeout(room.turnTimer); room.turnTimer = null;
    if (room.challenge) finishChallenge(room);
    if (room.mode === 'ai' || g.voided) return;
    const seats = room.players.map((p) => ({
      userId: p.isBot ? null : p.userId || null,
      ai: p.isBot ? { difficulty: p.difficulty, style: p.style, version: AI_VERSION, mmr: p.virtualMmr ?? null } : null,
      player: p,
    }));
    if (room.mode === 'custom' && !seats.some((s) => s.userId)) return; // anonymous friend games: nothing to keep
    const human = seats.filter((s) => s.userId);
    const job = store.recordMatch({
      gameId: g.id, mode: room.mode, season: room.season, scores: [...g.scores], winnerSeat: g.winner,
      seats: seats.map(({ userId, ai }) => ({ userId, ai })), startedAt: g.startedAt, endedAt: Date.now(), rounds: g.history.length,
      endReason: g.endReason || 'normal', forfeitSeat: g.forfeitBy === undefined ? null : g.forfeitBy,
      timeouts: g.timeouts || null, timing: g.timing, source: SERVICE,
    }).then(async (out) => {
      if (out.duplicate || !out.ranked) return;
      // Tier after the game (the Joker tier depends on the new season rank).
      const result = await Promise.all(out.ranked.map(async (r, seat) => {
        if (!r) return null;
        const now = await currentTier(seats[seat].userId, room.season);
        return { ...r, tierBefore: (room.startTier && room.startTier[seat]) || null, tierAfter: now.tier, rank: now.rank, vsAi: !!seats[1 - seat].ai };
      }));
      if (manager.get(room.code) === room && room.game === g) { room.rankedResult = result; broadcast(room); }
    }).then(() => { human.forEach((s) => { if (s.player.socketId) pushProfile(s.player.socketId, s.userId); }); });
    job.catch((err) => console.error('[db] record', err.message));
  }

  // ---------- matchmaking statistics ----------
  function logQueue(entry, outcome, extra = {}) {
    store.logMatchmaking({
      mode: entry.mode, userId: entry.userId, mmr: entry.mmr, placement: entry.mode === 'ranked' ? !entry.placed : null,
      outcome, waitMs: Date.now() - entry.since, source: SERVICE, ...extra,
    }).catch((err) => console.error('[db] match log', err.message));
  }

  function rememberNickname(socket, nickname) {
    if (socket.data.userId) store.setNickname(socket.data.userId, nickname).catch((err) => console.error('[db] nickname', err.message));
  }

  // ---------- AI ----------
  // Developer log (env AI_DEBUG_LOG=1): why the AI played a high card although a pair or better
  // was possible, plus every slow-path decision (time budget hit / pool fallback to 'normal').
  const aiDebugLog = process.env.AI_DEBUG_LOG === '1';
  const CAT_KO = ['하이카드', '원페어', '투페어', '트리플', '스트레이트', '플러시', '풀하우스', '포카드', '스트레이트 플러시', '로열 플러시', '파이브카드'];
  function logAiDecision(room, b, out) {
    const m = out.meta || {};
    if (m.fallback) console.log(`[ai] ${room.code} ${b.difficulty} FALLBACK(normal) reason=${m.fallback}`);
    const dg = m.diag;
    if (!dg) return;
    if (dg.timedOut) console.log(`[ai] ${room.code} ${b.difficulty} R${dg.round} time budget reached (${Math.round(m.ms)}ms)`);
    if (dg.chosen.cat === 0 && dg.strongest.cat > 0) {
      console.log(`[ai] ${room.code} ${b.difficulty} R${dg.round} high card: best possible ${CAT_KO[dg.strongest.cat]} `
        + `(round win ${dg.strongest.win}, game value ${dg.strongest.U}, kept-hand value ${dg.strongest.fut}) vs chosen `
        + `(round win ${dg.chosen.win}, game value ${dg.chosen.U}, kept-hand value ${dg.chosen.fut}) `
        + `final score ${dg.chosen.score} vs ${dg.strongest.score}; reason=${dg.reason} d=${dg.d} roundsLeft=${dg.roundsAfter}${dg.mustWin ? ' MUST-WIN' : ''}`);
    }
  }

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
      if (aiDebugLog) logAiDecision(room, b, out);
      try {
        if (out.action === 'ban') room.ban(b.pid, out.cardId); else room.submit(b.pid, out.cardIds);
      } catch (err) {
        if (!(err instanceof GameError)) { console.error('[bot]', err); voidChallenge(room, 'server_error'); voidMatch(room, 'ai_error'); }
      }
      afterChange(room);
    }).catch((err) => { // never leave a game hanging on an AI failure; the turn timer also covers it
      room.botBusy = false; console.error('[bot] decide', err);
      if (!gone()) armTurn(room);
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
      afterChange(room);
    }, delay);
  }

  // ---------- forfeit ----------
  function forfeit(room, player, reason = 'leave') {
    const g = room.game;
    if (!g || g.isOver()) return; // already over (e.g. timeout forfeit first): never twice
    g.forfeit(room.seatOf(player.pid), reason);
    afterChange(room);
  }
  function armForfeit(room, player) {
    // ranked games and Joker Challenges: not back within the grace period → loss
    if (!(room.mode === 'ranked' || liveChallenge(room)) || !room.game || room.game.isOver()) return;
    clearTimeout(player.forfeitTimer);
    player.forfeitTimer = setTimeout(() => {
      if (manager.get(room.code) === room && !player.connected) forfeit(room, player, 'disconnect');
    }, forfeitGraceMs);
  }

  // ---------- matchmaking ----------
  /**
   * Is this account / anonymous browser in a running quick or ranked game (any tab)? A finished
   * game, or a seat the player left, does not count.
   */
  function identityBusy(identity) {
    if (!identity) return false;
    for (const room of manager.rooms.values()) {
      if (!room.isMatched || !room.game || room.game.isOver()) continue;
      if (room.players.some((p) => !p.isBot && !p.left && p.identity === identity)) return true;
    }
    return false;
  }
  const queuedSocket = (id) => {
    const s = io.sockets.sockets.get(id);
    return !!(s && s.connected && s.data.queued && !s.data.code);
  };

  /** Ranked entries queued in an older season get their MMR / AI band again before they can match. */
  function refreshSeason(entry) {
    if (entry.mode !== 'ranked' || entry.hold || entry.season === seasonKey()) return;
    entry.hold = true;
    const season = seasonKey();
    store.ranked(entry.userId, season).then((row) => {
      Object.assign(entry, { season, mmr: row.mmr, placed: row.placed, ai: rankedAiFor(cfg, row.mmr, row.placed), hold: false });
    }).catch((err) => { console.error('[db] season refresh', err.message); entry.hold = false; entry.season = season; });
  }

  function startMatchedRoom(room) {
    room.players.forEach((p) => room.setReady(p.pid, true));
    room.startGame(room.players[0].pid);
    // Ranked: tier shown for each human at the start (the Joker tier needs the season rank).
    if (room.mode === 'ranked') {
      room.startTier = [null, null];
      room.players.forEach((p, seat) => {
        if (p.isBot || !p.userId) return;
        currentTier(p.userId, room.season).then((t) => {
          room.startTier[seat] = t.tier; p.tier = t.tier || 'UNRANKED';
          if (manager.get(room.code) === room) broadcast(room);
        }).catch((err) => console.error('[db] start tier', err.message));
      });
    }
  }

  function runMatches() {
    for (const e of matchmaker.queue) refreshSeason(e);
    // 1) real players first
    for (;;) {
      const pair = matchmaker.takePair(queuedSocket);
      if (!pair) break;
      const mode = pair[0].mode;
      const room = manager.create({ mode, season: mode === 'ranked' ? pair[0].season : null, turn: cfg.turn });
      const sockets = pair.map((e) => io.sockets.sockets.get(e.socketId));
      pair.forEach((e, i) => {
        const player = room.addPlayer(e.nickname);
        sockets[i].data.queued = false;
        bind(sockets[i], room, player);
      });
      startMatchedRoom(room);
      sockets.forEach((s, i) => s.emit('match:found', { code: room.code, token: room.players[i].token, mode, vsAi: false }));
      pair.forEach((e) => logQueue(e, 'human', { gameId: room.game.id }));
      afterChange(room);
    }
    // 2) AI for whoever waited long enough. This runs right after step 1 in the same synchronous
    //    step: there is no compatible real player for them at this moment, and the entries leave
    //    the queue before anything else can run (no double match with a cancel or another player).
    for (const e of matchmaker.takeAiDue(queuedSocket)) {
      const s = io.sockets.sockets.get(e.socketId);
      const difficulty = e.mode === 'quick' ? pickQuickDifficulty(cfg) : e.ai.difficulty;
      const room = manager.create({ mode: e.mode, season: e.mode === 'ranked' ? e.season : null, turn: cfg.turn });
      const player = room.addPlayer(e.nickname);
      const name = randomBotName(e.nickname, Math.random, e.lang); // matchmade AI gets a random player-like nickname
      room.addBot(difficulty, e.mode === 'ranked' ? { virtualMmr: e.ai.mmr, tier: tierFor(e.ai.mmr).key, name } : { name });
      s.data.queued = false;
      bind(s, room, player);
      startMatchedRoom(room);
      s.emit('match:found', { code: room.code, token: player.token, mode: e.mode, vsAi: true });
      logQueue(e, 'ai', { gameId: room.game.id, aiDifficulty: difficulty });
      afterChange(room);
    }
  }
  const matchTicker = setInterval(runMatches, matchTickMs); // ranked windows widen / AI waits run out over time
  matchTicker.unref();

  io.on('connection', (socket) => {
    socket.data = { guestHash: guestHashOf(socket) }; // anonymous identity from the HttpOnly cookie
    let bucket = { t: Date.now(), n: 0 };

    const reply = (ack, payload) => { if (typeof ack === 'function') ack(payload); };
    const on = (event, handler, { needRoom = true, quiet = false } = {}) => {
      socket.on(event, async (payload, ack) => {
        let ctx = {};
        try {
          const now = Date.now();
          if (now - bucket.t > 5000) bucket = { t: now, n: 0 };
          if (++bucket.n > 60) throw new GameError('RATE_LIMIT', 'Too many requests');
          if (payload === null || (payload !== undefined && typeof payload !== 'object')) throw new GameError('BAD_INPUT', 'Invalid payload');
          payload = payload || {};
          if (needRoom) {
            const room = manager.get(socket.data.code);
            const player = room && room.playerByPid(socket.data.pid);
            if (!room || !player || player.socketId !== socket.id) throw new GameError('NOT_IN_ROOM', 'You are not in a room');
            ctx = { room, player };
          }
          const result = (await handler(payload, ctx)) || {};
          reply(ack, { ok: true, ...result });
          if (ctx.room && !quiet) afterChange(ctx.room);
        } catch (err) {
          if (!(err instanceof GameError)) {
            console.error('[socket error]', event, err);
            // server fault: a Joker attempt does not count, a matched game ends without a result
            if (ctx.room) { voidChallenge(ctx.room, 'server_error'); voidMatch(ctx.room, 'server_error'); afterChange(ctx.room); }
          }
          reply(ack, { ok: false, error: err instanceof GameError ? err.code : 'SERVER_ERROR', message: err instanceof GameError ? err.message : 'Server error' });
        }
      });
    };

    /** Leave the matchmaking queue (cancel / logout / disconnect), logged for statistics. */
    function leaveQueue(outcome) {
      const entry = matchmaker.get(socket.id);
      matchmaker.remove(socket.id);
      socket.data.queued = false;
      if (entry) logQueue(entry, outcome);
      return !!entry;
    }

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
    /**
     * Move this browser's anonymous Joker Challenge records (guest cookie) to the account and
     * register / update its hall-of-fame entry. Verified server-side: only the holder of the
     * HttpOnly guest cookie can claim, a claimed guest can never move to another account, and
     * global totals are not touched (they are counted from the rows).
     */
    async function claimChallenges(userId) {
      if (!socket.data.guestHash) return null;
      const claim = await store.claimGuest(socket.data.guestHash, userId);
      const room = manager.get(socket.data.code);
      if (room && room.challengeResult && room.challengeResult.status === 'anonymous' && claim.hof) {
        room.challengeResult = { ...room.challengeResult, status: 'registered', hof: claim.hof, claimed: true };
        broadcast(room);
      }
      return claim;
    }

    async function signedIn(user) {
      socket.data.userId = user.id;
      // Link a seat this socket already holds (e.g. login restored after a reconnect).
      const room = manager.get(socket.data.code);
      const player = room && room.playerByPid(socket.data.pid);
      if (player && !player.userId) player.userId = user.id;
      let claim = null;
      try { claim = await claimChallenges(user.id); } catch (err) { console.error('[db] claim', err.message); claim = { error: true }; }
      return { nickname: user.nickname, ...(await profileOf(user.id)), claim };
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
      if (socket.data.queued) { leaveQueue('cancel'); }
      await store.deleteSession(p.accountToken);
      socket.data.userId = null;
      // The browser now asks for a fresh guest cookie (POST /api/guest/rotate) and reconnects;
      // until then this socket has no anonymous identity, so nothing mixes with the account.
      socket.data.guestHash = null;
    }, { needRoom: false });

    // ----- Joker Challenge -----
    on('challenge:info', async () => {
      const uid = socket.data.userId || null;
      const [raw, hof, summary, mine] = await Promise.all([
        store.challengeStats(),
        store.hallOfFame(CHALLENGE.HOF_LIST, uid),
        store.challengeSummary(uid ? { userId: uid } : { guestHash: socket.data.guestHash }),
        uid ? store.hofEntry(uid) : null,
      ]);
      return {
        aiVersion: AI_VERSION, peek: aiJokerPeek, persistent: !!store.persistent,
        stats: summarizeStats(raw, AI_VERSION, aiJokerPeek), hof,
        me: { loggedIn: !!uid, summary, hof: mine },
      };
    }, { needRoom: false });

    on('account:profile', async () => {
      if (!socket.data.userId) throw new GameError('NOT_LOGGED_IN', 'Not logged in');
      return { profile: await profileOf(socket.data.userId) };
    }, { needRoom: false });

    /** Season leaderboard. Only nicknames and ranked numbers — never account ids. */
    on('rank:board', async () => {
      const season = seasonKey();
      // Same order as rankOf: MMR, then games, then the fixed account id (so the Joker top N is never more than N).
      const rows = await store.leaderboard(season, cfg.ranked.boardSize);
      const top = rows.map((r, i) => ({
        rank: i + 1, nickname: r.nickname || '이름 없음', mmr: r.mmr, tier: displayTier(r.mmr, i + 1, jokerSize).key,
        wins: r.wins, losses: r.losses, draws: r.draws, isMe: !!socket.data.userId && r.userId === socket.data.userId,
      }));
      return { season, seasonEnd: seasonEnd(), top, jokerTierSize: jokerSize, boardSize: cfg.ranked.boardSize };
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
      afterChange(room); // same deadline as before: a refresh never resets the turn timer
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    // ----- matchmaking: quick / ranked -----
    on('match:join', async (p) => {
      requireFree();
      const mode = p.mode === undefined ? 'quick' : p.mode;
      if (!MATCH_MODES.includes(mode)) throw new GameError('BAD_INPUT', 'Unknown mode');
      const nickname = nicknameFrom(p);
      if (mode === 'ranked' && !socket.data.userId) throw new GameError('LOGIN_REQUIRED', 'Ranked needs a Google login');
      // One queue OR one running matched game per account / anonymous browser, across tabs and modes.
      const busy = () => {
        const identity = identityOf(socket);
        if (matchmaker.hasIdentity(identity) || (socket.data.userId && (matchmaker.hasUser('ranked', socket.data.userId) || matchmaker.hasUser('quick', socket.data.userId)))) {
          throw new GameError('ALREADY_QUEUED', 'Already searching in another tab');
        }
        if (identityBusy(identity)) throw new GameError('ALREADY_IN_GAME', 'A game is already running in another tab');
        return identity;
      };
      busy();
      const entry = { socketId: socket.id, nickname, mode, userId: socket.data.userId || null, lang: p.lang === 'en' ? 'en' : 'ko' };
      if (mode === 'quick') {
        entry.ai = cfg.quickAi.enabled ? { waitMs: cfg.quickAi.waitMs } : null;
      } else {
        entry.season = seasonKey();
        const row = await store.ranked(socket.data.userId, entry.season);
        Object.assign(entry, { mmr: row.mmr, placed: row.placed, ai: rankedAiFor(cfg, row.mmr, row.placed) });
        requireFree(); // changed while awaiting (another click / a match)
      }
      entry.identity = busy(); // checked again after the await (another tab may have joined meanwhile)
      matchmaker.enqueue(entry);
      socket.data.queued = true;
      rememberNickname(socket, nickname);
      setImmediate(runMatches); // after the ack, so the client sees "searching" before "found"
      return { queued: true, mode };
    }, { needRoom: false });

    on('match:cancel', () => ({ cancelled: leaveQueue('cancel') }), { needRoom: false });

    // ----- vs AI -----
    on('ai:start', (p) => {
      requireFree();
      const nickname = nicknameFrom(p);
      const difficulty = p.difficulty;
      if (!AI_LEVELS.includes(difficulty)) throw new GameError('BAD_INPUT', 'Unknown difficulty');
      const isChallenge = difficulty === 'joker';
      let limitKeys = null; let identity = null;
      if (isChallenge) {
        identity = identityOf(socket);
        const busy = manager.get(activeChallenge.get(identity));
        if (busy && liveChallenge(busy)) throw new GameError('CHALLENGE_ACTIVE', 'A Joker Challenge is already running');
        limitKeys = [[identity, CHALLENGE.START_LIMIT], [`ip:${ipOf(socket)}`, CHALLENGE.START_IP_LIMIT]];
        if (!allowStart(limitKeys)) throw new GameError('CHALLENGE_LIMIT', 'Too many challenges, try again later');
      }
      // The Joker Challenge is a challenge, not practice: same ban / submit time limits as quick / ranked.
      const room = manager.create({ mode: 'ai', turn: isChallenge ? cfg.turn : null });
      const player = room.addPlayer(nickname);
      room.addBot(difficulty);
      bind(socket, room, player);
      rememberNickname(socket, nickname);
      if (isChallenge) {
        room.challengeGuest = socket.data.guestHash;
        room.challengeIdentity = identity;
        activeChallenge.set(identity, room.code);
        // Rematches are new attempts, rate-limited like starts (the first start was counted above).
        let first = true;
        room.onNewGame = () => { beginChallenge(room, { limitKeys: first ? null : limitKeys }); first = false; };
        room.onDispose = () => voidChallenge(room, 'room_closed'); // closed before the end → void
      }
      room.players.forEach((x) => room.setReady(x.pid, true));
      room.startGame(player.pid);
      afterChange(room);
      return { code: room.code, token: player.token };
    }, { needRoom: false });

    // ----- game -----
    on('room:ready', (p, { room, player }) => room.setReady(player.pid, p.ready !== false));
    on('room:start', (p, { room, player }) => room.startGame(player.pid));
    on('game:ban', (p, { room, player }) => room.ban(player.pid, p.cardId));
    on('game:submit', (p, { room, player }) => room.submit(player.pid, p.cardIds));
    // Unconfirmed pick (ban card / up to 2 hand cards), only used if this player's time runs out.
    on('game:tentative', (p, { room, player }) => room.tentative(player.pid, { ban: p.ban, cardIds: p.cardIds }), { quiet: true });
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
      // Matched / AI rooms are single-use: leaving a running matched game or Joker Challenge forfeits it.
      if (room.isMatched || liveChallenge(room)) forfeit(room, player, 'leave');
      player.left = true;
      player.connected = false;
      player.socketId = null;
      clearTimeout(player.forfeitTimer);
      if (room.humans().every((x) => x.left)) manager.remove(code);
    });

    socket.on('disconnect', () => {
      if (matchmaker.has(socket.id)) leaveQueue('disconnect');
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

  return {
    matchmaker,
    stop: () => { clearInterval(matchTicker); clearInterval(sweepLimits); },
    hooks: { recordIfOver, broadcast, afterChange, runMatches }, // used by automated tests to drive the server side
  };
}

module.exports = { attach };
