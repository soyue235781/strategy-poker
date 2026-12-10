'use strict';
const crypto = require('crypto');

class Player {
  constructor(nickname) {
    this.pid = crypto.randomBytes(6).toString('hex'); // internal id, safe to share
    this.token = crypto.randomBytes(24).toString('hex'); // private session token — never sent to others
    this.nickname = nickname;
    this.socketId = null;
    this.connected = false;
    this.ready = false;
    this.rematch = false;
    this.userId = null; // logged-in account (server-only, used for stats) — never sent to clients
  }

  matchesToken(token) {
    if (typeof token !== 'string') return false;
    const a = Buffer.from(token);
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** Public info about this player — deliberately excludes token / socketId. */
  toPublic(seat, isHost) {
    return {
      seat, nickname: this.nickname, connected: this.connected, ready: this.ready, rematch: this.rematch, isHost, isBot: !!this.isBot, left: !!this.left,
      aiLevel: this.isBot ? this.difficulty : undefined, // AI opponents are always labelled as AI (level is public: it is in the name)
      tier: this.tier || undefined, // ranked: displayed tier key (an AI shows the tier of its virtual MMR)
    };
  }
}

module.exports = Player;
