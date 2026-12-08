'use strict';

class GameError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** Validates state transitions against an explicit table. */
function assertTransition(table, from, to) {
  if (!table[from] || !table[from].includes(to)) throw new GameError('BAD_TRANSITION', `Illegal transition ${from} -> ${to}`);
}

module.exports = { GameError, assertTransition };
