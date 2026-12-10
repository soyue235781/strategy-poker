'use strict';
/*
 * Server-authoritative game logic for one match between two seats (0 and 1).
 * Contains NO networking. All hidden information lives in private fields;
 * viewFor(seat) is the only thing that is ever sent to a client.
 */
const crypto = require('crypto');
const { RULES, STATES } = require('../../shared/constants');
const { evaluateWithBan, compareResults } = require('../../shared/pokerEvaluator');
const { dealGame, secureShuffle } = require('./Deck');
const { GameError, assertTransition } = require('../utils/errors');

const S = STATES;
const TRANSITIONS = {
  [S.ROUND_START]: [S.BAN_SELECTION],
  [S.BAN_SELECTION]: [S.CARD_SELECTION], // only once BOTH players confirmed a ban
  [S.CARD_SELECTION]: [S.WAITING_FOR_OPPONENT],
  [S.WAITING_FOR_OPPONENT]: [S.REVEAL],
  [S.REVEAL]: [S.ROUND_RESULT],
  [S.ROUND_RESULT]: [S.ROUND_START, S.GAME_OVER],
  [S.GAME_OVER]: [],
};
const ACTIVE = [S.BAN_SELECTION, S.CARD_SELECTION, S.WAITING_FOR_OPPONENT, S.REVEAL, S.ROUND_RESULT, S.GAME_OVER];
const BANS_OPEN = [S.CARD_SELECTION, S.WAITING_FOR_OPPONENT, S.REVEAL, S.ROUND_RESULT, S.GAME_OVER];

class Game {
  constructor({ shuffle = secureShuffle } = {}) {
    const { hands, communityDeck } = dealGame(shuffle);
    this.id = crypto.randomUUID(); // unique per game: results are recorded at most once per id
    this.startedAt = Date.now();
    this.timing = []; // per round: how long each seat took to ban / submit (statistics only)
    this.tentative = [null, null]; // private: unconfirmed pick each seat told the server about
    this.hands = hands; // private: [seat0 cards, seat1 cards]
    this.communityDeck = communityDeck; // private: full 28-card order
    this.round = 0;
    this.scores = [0, 0];
    this.pending = [null, null]; // private: submitted-but-unrevealed card ids
    // bans[seat] = community card id that `seat` banned for its OPPONENT. Private until both confirmed.
    this.bans = [null, null];
    this.nextReady = [false, false];
    this.history = []; // public once recorded
    this.bestHands = [null, null];
    this.winner = null; // seat | null (draw) — meaningful in GAME_OVER
    this.state = S.ROUND_START;
    this._beginRound();
  }

  _transition(to) {
    assertTransition(TRANSITIONS, this.state, to);
    this.state = to;
  }

  _beginRound() {
    // state is ROUND_START here (initial) or set by nextRound
    this.round += 1;
    this.pending = [null, null];
    this.bans = [null, null];
    this.nextReady = [false, false];
    this.tentative = [null, null];
    this.timing.push({ round: this.round, banStart: Date.now(), ban: [null, null], submitStart: null, submit: [null, null], autoBan: [false, false], autoSubmit: [false, false] });
    this._transition(S.BAN_SELECTION);
  }
  get _t() { return this.timing[this.timing.length - 1]; }

  /** Remember a seat's unconfirmed choice (validated), used only if its time runs out. */
  setTentative(seat, { ban, cardIds } = {}) {
    if (this.state === S.BAN_SELECTION && ban !== undefined) {
      if (this.bans[seat]) return;
      if (ban !== null && (typeof ban !== 'string' || !this.currentCommunity().some((c) => c.id === ban))) throw new GameError('BAD_BAN', 'Not a community card');
      this.tentative[seat] = { round: this.round, ban };
    } else if ((this.state === S.CARD_SELECTION || this.state === S.WAITING_FOR_OPPONENT) && cardIds !== undefined) {
      if (this.pending[seat]) return;
      if (!Array.isArray(cardIds) || cardIds.length > RULES.SUBMIT_COUNT || new Set(cardIds).size !== cardIds.length
        || !cardIds.every((id) => typeof id === 'string' && this.hands[seat].some((c) => c.id === id))) throw new GameError('BAD_SUBMISSION', 'Invalid selection');
      this.tentative[seat] = { round: this.round, cardIds: cardIds.slice() };
    } else {
      throw new GameError('BAD_PHASE', 'Nothing to select now');
    }
  }

  /**
   * Time ran out: confirm this seat's tentative ban, or a random community card. Uses only the
   * seat's own information (no hidden cards of the opponent, no AI search).
   */
  autoBan(seat, rng = Math.random) {
    const t = this.tentative[seat];
    const comm = this.currentCommunity();
    const id = t && t.round === this.round && t.ban ? t.ban : comm[Math.floor(rng() * comm.length)].id;
    this._t.autoBan[seat] = true;
    return this.ban(seat, id);
  }

  /** Time ran out: the validated tentative cards, completed with this seat's lowest normal cards. */
  autoSubmit(seat) {
    const t = this.tentative[seat];
    const hand = this.hands[seat];
    const ids = t && t.round === this.round && t.cardIds ? t.cardIds.filter((id) => hand.some((c) => c.id === id)) : [];
    const rest = hand.filter((c) => !ids.includes(c.id))
      .sort((a, b) => (a.type === 'normal' ? 0 : 1) - (b.type === 'normal' ? 0 : 1) || a.rank - b.rank || a.id.localeCompare(b.id));
    while (ids.length < RULES.SUBMIT_COUNT) ids.push(rest.shift().id);
    this._t.autoSubmit[seat] = true;
    return this.submit(seat, ids);
  }

  /**
   * Confirm a ban: one of THIS round's community cards that the opponent may not use.
   * Final once accepted (no change / cancel). Both may ban the same card.
   * Returns { open: boolean } — true when both bans are in and card selection begins.
   */
  ban(seat, cardId) {
    if (this.state !== S.BAN_SELECTION) throw new GameError('BAD_PHASE', 'Not in ban selection');
    if (this.bans[seat]) throw new GameError('ALREADY_BANNED', 'Ban already confirmed this round');
    if (typeof cardId !== 'string' || !this.currentCommunity().some((c) => c.id === cardId)) {
      throw new GameError('BAD_BAN', 'Ban must be one of this round\'s community cards');
    }
    this.bans[seat] = cardId;
    const t = this._t; const now = Date.now();
    t.ban[seat] = now - t.banStart;
    if (this.bans[0] && this.bans[1]) {
      t.submitStart = now;
      this._transition(S.CARD_SELECTION);
      return { open: true };
    }
    return { open: false };
  }

  currentCommunity() {
    if (this.round < 1) return [];
    const n = RULES.COMMUNITY_PER_ROUND;
    return this.communityDeck.slice((this.round - 1) * n, this.round * n);
  }

  /** Submit 2 personal cards. Returns { revealed: boolean }. */
  submit(seat, cardIds) {
    if (this.state === S.BAN_SELECTION) throw new GameError('BAN_PHASE', 'Confirm bans before submitting cards');
    if (this.state !== S.CARD_SELECTION && this.state !== S.WAITING_FOR_OPPONENT) throw new GameError('BAD_PHASE', 'Cannot submit now');
    if (this.pending[seat]) throw new GameError('ALREADY_SUBMITTED', 'Already submitted this round');
    if (!Array.isArray(cardIds) || cardIds.length !== RULES.SUBMIT_COUNT) throw new GameError('BAD_SUBMISSION', 'Submit exactly 2 cards');
    if (!cardIds.every((id) => typeof id === 'string')) throw new GameError('BAD_SUBMISSION', 'Invalid card id');
    if (new Set(cardIds).size !== cardIds.length) throw new GameError('BAD_SUBMISSION', 'Cards must be distinct');
    const hand = this.hands[seat];
    if (!cardIds.every((id) => hand.some((c) => c.id === id))) throw new GameError('CARD_NOT_OWNED', 'Card not in your hand');
    this.pending[seat] = cardIds.slice();
    this._t.submit[seat] = Date.now() - (this._t.submitStart || this._t.banStart);
    if (this.state === S.CARD_SELECTION) this._transition(S.WAITING_FOR_OPPONENT);
    if (this.pending[0] && this.pending[1]) {
      this._reveal();
      return { revealed: true };
    }
    return { revealed: false };
  }

  _reveal() {
    this._transition(S.REVEAL);
    const community = this.currentCommunity();
    const submitted = [0, 1].map((seat) => this.pending[seat].map((id) => this.hands[seat].find((c) => c.id === id)));
    // Each seat is judged on its own usable community: 4 minus the card the OPPONENT banned.
    const bans = this.bans.slice();
    const evals = submitted.map((cards, seat) => evaluateWithBan(cards, community, bans[1 - seat]));
    const cmp = compareResults(evals[0], evals[1]);
    const winner = cmp > 0 ? 0 : cmp < 0 ? 1 : null;

    // Score exactly once per round: this method only runs from WAITING_FOR_OPPONENT.
    if (winner !== null) this.scores[winner] += 1;
    for (const seat of [0, 1]) {
      this.hands[seat] = this.hands[seat].filter((c) => !this.pending[seat].includes(c.id));
      const prev = this.bestHands[seat];
      if (!prev || compareResults(evals[seat], prev) > 0) this.bestHands[seat] = evals[seat];
    }
    this.history.push({ round: this.round, community, bans, submitted, evals, winner });
    this.pending = [null, null];
    this._transition(S.ROUND_RESULT);

    const remaining = RULES.TOTAL_ROUNDS - this.round;
    const diff = Math.abs(this.scores[0] - this.scores[1]);
    if (remaining === 0 || diff > remaining) {
      this.winner = this.scores[0] > this.scores[1] ? 0 : this.scores[1] > this.scores[0] ? 1 : null;
      this._transition(S.GAME_OVER);
    }
  }

  /** A player confirms moving on from the round result. Idempotent. */
  nextRound(seat) {
    if (this.state !== S.ROUND_RESULT) throw new GameError('BAD_PHASE', 'Not waiting for next round');
    this.nextReady[seat] = true;
    if (this.nextReady[0] && this.nextReady[1]) {
      this._transition(S.ROUND_START);
      this._beginRound();
    }
  }

  isOver() { return this.state === S.GAME_OVER; }

  /**
   * Ranked forfeit (leaving / staying disconnected too long). Ends the game at once with the
   * other seat as winner. This is the only way to reach GAME_OVER outside the normal round flow.
   */
  forfeit(seat, reason = 'leave') {
    if (this.isOver()) return false; // a second end event (e.g. timeout + disconnect) does nothing
    this.pending = [null, null];
    this.bans = [null, null];
    this.forfeitBy = seat; // null = both sides (e.g. both ran out of time) → no winner
    this.endReason = reason;
    this.winner = seat === null ? null : 1 - seat;
    this.state = S.GAME_OVER;
    return true;
  }

  /** Server / AI fault: the game ends without a result and is never recorded. */
  voidGame(reason = 'server_error') {
    if (this.isOver()) return false;
    this.pending = [null, null];
    this.voided = reason;
    this.endReason = 'void';
    this.winner = null;
    this.state = S.GAME_OVER;
    return true;
  }

  /** Seat-relative, secret-free snapshot for one player. */
  viewFor(seat) {
    const opp = 1 - seat;
    const rel = (rec) => ({
      round: rec.round,
      community: rec.community,
      // banned = the card this side banned (so the OTHER side could not use it)
      me: { cards: rec.submitted[seat], eval: rec.evals[seat], banned: rec.bans[seat] },
      opponent: { cards: rec.submitted[opp], eval: rec.evals[opp], banned: rec.bans[opp] },
      outcome: rec.winner === null ? 'draw' : rec.winner === seat ? 'win' : 'loss',
    });
    const history = this.history.map(rel);
    const over = this.state === S.GAME_OVER;
    const specialsUsed = [];
    for (const rec of this.history) {
      for (const who of [seat, opp]) {
        rec.submitted[who].filter((c) => c.type !== 'normal').forEach((c) => {
          const e = rec.evals[who];
          specialsUsed.push({ round: rec.round, who: who === seat ? 'me' : 'opponent', card: c, transforms: e.transforms });
        });
      }
    }
    return {
      state: this.state,
      round: this.round,
      totalRounds: RULES.TOTAL_ROUNDS,
      scores: { me: this.scores[seat], opponent: this.scores[opp] },
      hand: this.hands[seat].slice(),
      community: ACTIVE.includes(this.state) ? this.currentCommunity() : [],
      mySubmission: this.pending[seat] ? this.pending[seat].slice() : null,
      // Ban info. The opponent's target is only included once BOTH bans are confirmed.
      ban: {
        mine: this.bans[seat], // my confirmed ban (null = not yet confirmed)
        opponentConfirmed: !!this.bans[opp], // boolean only during selection
        opponent: BANS_OPEN.includes(this.state) ? this.bans[opp] : null,
      },
      opponent: {
        cardsLeft: this.hands[opp].length,
        hasJoker: this.hands[opp].some((c) => c.type === 'joker'),
        hasMirror: this.hands[opp].some((c) => c.type === 'mirror'),
        submitted: !!this.pending[opp], // only a boolean — never the cards
      },
      nextReady: { me: this.nextReady[seat], opponent: this.nextReady[opp] },
      history,
      specialsUsed,
      result: over
        ? {
            winner: this.winner === null ? 'draw' : this.winner === seat ? 'me' : 'opponent',
            roundsPlayed: this.history.length,
            forfeit: this.forfeitBy === undefined ? null : this.forfeitBy === null ? 'both' : this.forfeitBy === seat ? 'me' : 'opponent',
            reason: this.endReason || 'normal', // normal | leave | disconnect | timeout | void
            void: !!this.voided,
            bestHands: { me: this.bestHands[seat], opponent: this.bestHands[opp] },
          }
        : null,
    };
  }
}

module.exports = Game;
