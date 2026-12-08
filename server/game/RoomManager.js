'use strict';
const crypto = require('crypto');
const Room = require('./Room');
const { ROOM_CODE_ALPHABET, normalizeRoomCode } = require('../utils/validate');

class RoomManager {
  constructor({ ttlMs = 30 * 60 * 1000, shuffle } = {}) {
    this.rooms = new Map();
    this.ttlMs = ttlMs;
    this.shuffle = shuffle;
    this.timer = null;
  }

  _newCode() {
    for (let tries = 0; tries < 1000; tries++) {
      let code = '';
      for (let i = 0; i < 6; i++) code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Could not allocate room code');
  }

  create(opts = {}) {
    const room = new Room(this._newCode(), { shuffle: this.shuffle, ...opts });
    this.rooms.set(room.code, room);
    return room;
  }

  get(code) {
    const c = normalizeRoomCode(code);
    return c ? this.rooms.get(c) || null : null;
  }

  remove(code) {
    const room = this.rooms.get(code);
    if (room) room.dispose();
    this.rooms.delete(code);
  }

  /** Drop rooms that are empty or have had every player disconnected for longer than the TTL. */
  sweep(now = Date.now()) {
    for (const [code, room] of this.rooms) {
      if (room.isEmpty() || (room.allDisconnected() && now - room.lastActivity > this.ttlMs)) this.remove(code);
    }
  }

  startSweeper(intervalMs = 60000) {
    this.timer = setInterval(() => this.sweep(), intervalMs);
    this.timer.unref();
  }

  stop() { if (this.timer) clearInterval(this.timer); }
}

module.exports = RoomManager;
