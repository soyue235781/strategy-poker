'use strict';
const { STATES } = require('../../shared/constants');
const Player = require('./Player');
const Game = require('./Game');
const { STYLE_KEYS } = require('../ai/engine/config');
const { GameError, assertTransition } = require('../utils/errors');

const S = STATES;
const LOBBY_TRANSITIONS = { [S.LOBBY]: [S.READY], [S.READY]: [S.LOBBY] };

class Room {
  /**
   * mode: 'custom' (room code) | 'quick' | 'ranked' (matchmaking) | 'ai' (vs bot)
   */
  constructor(code, { shuffle, mode = 'custom', season = null, turn = null } = {}) {
    this.code = code;
    this.mode = mode;
    this.season = season; // ranked: season the game counts for (fixed when the match is made)
    // Timed modes only: a copy of the turn limits taken when the room is created, so changing the
    // settings never affects a running game. null = untimed (friend rooms, practice AI, Joker Challenge).
    this.turn = turn ? { ...turn } : null;
    this.turnKey = null; this.turnDeadline = null; this.turnTimer = null;
    this.rankedResult = null; // ranked: [{before, after, delta}] per seat once recorded
    this.botTimer = null;
    this.players = []; // max 2; index = seat during a game
    this.lobbyState = S.LOBBY;
    this.game = null;
    this.shuffle = shuffle;
    this.lastActivity = Date.now();
    this.notice = null;
  }

  touch() { this.lastActivity = Date.now(); }
  get state() { return this.game ? this.game.state : this.lobbyState; }

  addPlayer(nickname) {
    if (this.players.length >= 2) throw new GameError('ROOM_FULL', 'Room is full');
    if (this.game) throw new GameError('GAME_IN_PROGRESS', 'Game already in progress');
    const p = new Player(nickname);
    this.players.push(p);
    this._syncLobby();
    this.touch();
    return p;
  }

  /**
   * Seat an AI opponent (server-driven, never has a socket, never an account).
   * virtualMmr: ranked AI only — fixed rating the player's Elo is computed against.
   */
  addBot(difficulty, { virtualMmr = null, tier = null, name = null } = {}) {
    const names = { easy: '쉬움', normal: '보통', hard: '어려움', master: '마스터', joker: '조커' };
    const p = this.addPlayer(name || `AI (${names[difficulty] || difficulty})`);
    p.isBot = true;
    p.difficulty = difficulty;
    p.virtualMmr = virtualMmr;
    p.tier = tier;
    p.connected = true;
    return p;
  }

  /** The bot's play style is drawn at the start of every game and kept until it ends. */
  _pickBotStyle() {
    const b = this.bot;
    if (b) b.style = STYLE_KEYS[Math.floor(Math.random() * STYLE_KEYS.length)];
  }
  get bot() { return this.players.find((p) => p.isBot) || null; }
  get isMatched() { return this.mode === 'quick' || this.mode === 'ranked'; }

  playerByPid(pid) { return this.players.find((p) => p.pid === pid) || null; }
  playerByToken(token) { return this.players.find((p) => p.matchesToken(token)) || null; }
  seatOf(pid) { return this.players.findIndex((p) => p.pid === pid); }

  _syncLobby() {
    if (this.game) return;
    const allReady = this.players.length === 2 && this.players.every((p) => p.ready);
    const target = allReady ? S.READY : S.LOBBY;
    if (target !== this.lobbyState) {
      assertTransition(LOBBY_TRANSITIONS, this.lobbyState, target);
      this.lobbyState = target;
    }
  }

  setReady(pid, ready) {
    if (this.game) throw new GameError('BAD_PHASE', 'Game already started');
    const p = this.playerByPid(pid);
    if (!p) throw new GameError('NOT_IN_ROOM', 'Not in room');
    p.ready = !!ready;
    this._syncLobby();
    this.touch();
  }

  startGame(pid) {
    if (this.game) throw new GameError('BAD_PHASE', 'Game already started');
    if (this.seatOf(pid) !== 0) throw new GameError('NOT_HOST', 'Only the host can start');
    if (this.players.length < 2) throw new GameError('NEED_OPPONENT', 'Waiting for an opponent');
    if (!this.players.every((p) => p.ready) || this.lobbyState !== S.READY) throw new GameError('NOT_READY', 'Both players must be ready');
    this._newGame();
  }

  _newGame() {
    this.game = new Game({ shuffle: this.shuffle });
    this.game.timeoutStreak = [0, 0]; // timeouts in a row per seat (a direct action resets it)
    this.game.timeouts = [0, 0];
    this.turnKey = null; this.turnDeadline = null;
    this.players.forEach((p) => { p.rematch = false; });
    this._pickBotStyle();
    if (this.onNewGame) this.onNewGame(this.game); // Joker Challenge: every game is a new attempt
    this.notice = null;
    this.touch();
  }

  ban(pid, cardId) {
    if (!this.game) throw new GameError('BAD_PHASE', 'No game running');
    const seat = this.seatOf(pid);
    const r = this.game.ban(seat, cardId);
    this.game.timeoutStreak[seat] = 0; // chose in time
    this.touch();
    return r;
  }

  submit(pid, cardIds) {
    if (!this.game) throw new GameError('BAD_PHASE', 'No game running');
    const seat = this.seatOf(pid);
    const r = this.game.submit(seat, cardIds);
    this.game.timeoutStreak[seat] = 0;
    this.touch();
    return r;
  }

  /** Unconfirmed ban / card pick (kept on the server so a timeout can use it). */
  tentative(pid, sel) {
    if (!this.game || this.game.isOver()) throw new GameError('BAD_PHASE', 'No game running');
    this.game.setTentative(this.seatOf(pid), sel);
  }

  // ---------- turn timer (timed modes) ----------
  _phase() {
    const s = this.game && this.game.state;
    if (s === S.BAN_SELECTION) return 'ban';
    if (s === S.CARD_SELECTION || s === S.WAITING_FOR_OPPONENT) return 'submit';
    if (s === S.ROUND_RESULT) return 'result';
    return null;
  }

  /**
   * Bring the deadline up to date with the game phase. Both seats get the same deadline when a
   * phase starts; it does not move on a refresh / reconnect (it lives here, on the server).
   * Returns the current deadline (ms epoch) or null when no timer applies.
   */
  syncTurn(now = Date.now()) {
    const g = this.game; const phase = this._phase();
    if (!this.turn || !g || g.isOver() || !phase) { this.turnKey = null; this.turnDeadline = null; return null; }
    const key = `${g.id}:${g.round}:${phase}`;
    if (key !== this.turnKey) {
      this.turnKey = key;
      this.turnDeadline = now + (phase === 'ban' ? this.turn.banMs : phase === 'submit' ? this.turn.submitMs : this.turn.resultMs);
    }
    return this.turnDeadline;
  }

  /**
   * Deadline passed: act for every seat that has not acted in this phase. Ban / submit timeouts
   * count toward the in-a-row limit for human seats (limit reached → forfeit; both at once → no
   * winner). Returns { timedOut: seats, forfeit: seat | null | undefined }.
   */
  expireTurn(rng = Math.random) {
    const g = this.game; const phase = this._phase();
    const out = { timedOut: [], forfeit: undefined };
    if (!g || g.isOver() || !phase) return out;
    if (phase === 'result') {
      for (let seat = 0; seat < 2; seat++) if (g.state === S.ROUND_RESULT && !g.nextReady[seat]) g.nextRound(seat);
      return out;
    }
    for (let seat = 0; seat < 2; seat++) {
      if (g.isOver()) break;
      const done = phase === 'ban' ? !!g.bans[seat] : !!g.pending[seat];
      if (done) continue;
      if (phase === 'ban') g.autoBan(seat, rng); else g.autoSubmit(seat);
      if (!this.players[seat].isBot) { g.timeouts[seat] += 1; g.timeoutStreak[seat] += 1; out.timedOut.push(seat); }
    }
    const over = [0, 1].filter((s) => !this.players[s].isBot && g.timeoutStreak[s] >= this.turn.maxTimeouts);
    if (over.length && !g.isOver()) {
      out.forfeit = over.length === 2 ? null : over[0];
      g.forfeit(out.forfeit, 'timeout');
    }
    this.touch();
    return out;
  }

  nextRound(pid) {
    if (!this.game) throw new GameError('BAD_PHASE', 'No game running');
    this.game.nextRound(this.seatOf(pid));
    this.touch();
  }

  /** Rematch vote; when both agree a fresh game replaces the finished one. */
  rematch(pid) {
    if (!this.game || !this.game.isOver()) throw new GameError('BAD_PHASE', 'Game is not over');
    if (this.mode === 'ranked') throw new GameError('NO_REMATCH', 'No rematch in ranked games');
    if (this.players.some((x) => x.left)) throw new GameError('OPPONENT_LEFT', 'Opponent has left');
    const p = this.playerByPid(pid);
    p.rematch = true;
    if (this.players.length === 2 && this.players.every((x) => x.rematch)) this._newGame();
    this.touch();
  }

  /** Explicit leave: the game (if any) is discarded and the room returns to the lobby. */
  removePlayer(pid) {
    const i = this.seatOf(pid);
    if (i < 0) return;
    this.players.splice(i, 1);
    const hadGame = !!this.game;
    this.game = null;
    this.lobbyState = S.LOBBY;
    this.players.forEach((p) => { p.ready = false; p.rematch = false; });
    this.notice = this.players.length ? (hadGame ? 'OPPONENT_LEFT_GAME' : 'OPPONENT_LEFT') : null;
    this.touch();
  }

  isEmpty() { return this.players.length === 0; }
  allDisconnected() { return this.players.every((p) => p.isBot || !p.connected); }
  humans() { return this.players.filter((p) => !p.isBot); }

  dispose() {
    if (this.onDispose && !this.disposed) this.onDispose(); // e.g. void an unfinished Joker Challenge
    clearTimeout(this.botTimer); this.botTimer = null; clearTimeout(this.turnTimer); this.turnTimer = null;
    this.disposed = true; this.players.forEach((p) => clearTimeout(p.forfeitTimer)); }

  /** Everything a given player may know. Never contains tokens or hidden cards. */
  viewFor(pid) {
    const seat = this.seatOf(pid);
    return {
      code: this.code,
      state: this.state,
      you: seat,
      players: this.players.map((p, i) => p.toPublic(i, i === 0)),
      notice: this.notice,
      mode: this.mode,
      season: this.season,
      ranked: this.rankedResult && seat >= 0 ? this.rankedResult[seat] : null,
      // Joker Challenge: whether this game counts, and (for the human) its recorded outcome.
      challenge: this.challenge && seat >= 0 && !this.players[seat].isBot
        ? { active: !this.challenge.done, counted: this.challenge.counted, result: this.challengeResult || null }
        : null,
      game: this.game ? this.game.viewFor(seat) : null,
      // Timed modes: the shared deadline of the current phase (server clock) + timeouts in a row.
      turn: this.turn && this.game && seat >= 0 ? this._turnView(seat) : null,
      serverNow: Date.now(),
    };
  }

  _turnView(seat) {
    const g = this.game;
    return {
      phase: this._phase(), deadline: this.turnDeadline, max: this.turn.maxTimeouts,
      banMs: this.turn.banMs, submitMs: this.turn.submitMs,
      streak: { me: g.timeoutStreak[seat], opponent: g.timeoutStreak[1 - seat] },
    };
  }
}

module.exports = Room;
