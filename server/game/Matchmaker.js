'use strict';
/*
 * Matchmaking queues (in memory), one per mode.
 *  quick  : first come, first served.
 *  ranked : pairs players whose MMR is close; the allowed gap widens the longer someone waits.
 *           The same account is never paired with itself.
 */
const RANKED_WINDOW = { base: 150, perSecond: 25, max: 2000 };

class Matchmaker {
  constructor() { this.queue = []; }

  has(socketId) { return this.queue.some((e) => e.socketId === socketId); }
  hasUser(mode, userId) { return !!userId && this.queue.some((e) => e.mode === mode && e.userId === userId); }
  /** Same account / anonymous browser already waiting (in ANY mode, any tab). */
  hasIdentity(identity) { return !!identity && this.queue.some((e) => e.identity === identity); }
  get(socketId) { return this.queue.find((e) => e.socketId === socketId) || null; }

  enqueue(entry, now = Date.now()) {
    if (this.has(entry.socketId)) return false;
    this.queue.push({ mode: 'quick', ...entry, since: now });
    return true;
  }

  remove(socketId) {
    const before = this.queue.length;
    this.queue = this.queue.filter((e) => e.socketId !== socketId);
    return this.queue.length !== before;
  }

  static window(a, b, now) {
    const waited = Math.max(now - a.since, now - b.since) / 1000;
    return Math.min(RANKED_WINDOW.max, RANKED_WINDOW.base + RANKED_WINDOW.perSecond * waited);
  }

  static compatible(a, b, now) {
    if (a.mode !== b.mode || a.hold || b.hold) return false; // hold: MMR being refreshed (new season)
    if (a.identity && a.identity === b.identity) return false;
    if (a.mode !== 'ranked') return true;
    if (a.season !== b.season) return false;
    if (a.userId && a.userId === b.userId) return false;
    return Math.abs(a.mmr - b.mmr) <= Matchmaker.window(a, b, now);
  }

  /** Drop entries that are no longer valid, then take the oldest compatible pair (or null). */
  takePair(isValid, now = Date.now()) {
    this.queue = this.queue.filter((e) => isValid(e.socketId));
    for (let i = 0; i < this.queue.length; i++) {
      for (let j = i + 1; j < this.queue.length; j++) {
        if (Matchmaker.compatible(this.queue[i], this.queue[j], now)) {
          const pair = [this.queue[i], this.queue[j]];
          this.queue = this.queue.filter((e) => e !== pair[0] && e !== pair[1]);
          return pair;
        }
      }
    }
    return null;
  }

  /**
   * After real players were paired: the entries that waited long enough for an AI opponent
   * (entry.ai = { waitMs, ... } decided when it joined; null = never). They leave the queue here,
   * in the same synchronous step, so a cancel or a real opponent can no longer race with it.
   */
  takeAiDue(isValid, now = Date.now()) {
    this.queue = this.queue.filter((e) => isValid(e.socketId));
    const due = this.queue.filter((e) => e.ai && !e.hold && now - e.since >= e.ai.waitMs);
    if (due.length) this.queue = this.queue.filter((e) => !due.includes(e));
    return due;
  }

  count(mode) { return this.queue.filter((e) => e.mode === mode).length; }
  get size() { return this.queue.length; }
}

Matchmaker.RANKED_WINDOW = RANKED_WINDOW;
module.exports = Matchmaker;
