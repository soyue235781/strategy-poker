'use strict';
/*
 * Quick-match queue (in memory, first come first served).
 * Entries are keyed by socket id; the socket layer turns a taken pair into a room.
 */
class Matchmaker {
  constructor() { this.queue = []; }

  has(socketId) { return this.queue.some((e) => e.socketId === socketId); }

  enqueue(entry) {
    if (this.has(entry.socketId)) return false;
    this.queue.push({ ...entry, since: Date.now() });
    return true;
  }

  remove(socketId) {
    const before = this.queue.length;
    this.queue = this.queue.filter((e) => e.socketId !== socketId);
    return this.queue.length !== before;
  }

  /** Drop entries that are no longer valid, then take the two oldest. */
  takePair(isValid) {
    this.queue = this.queue.filter((e) => isValid(e.socketId));
    if (this.queue.length < 2) return null;
    return this.queue.splice(0, 2);
  }

  get size() { return this.queue.length; }
}

module.exports = Matchmaker;
