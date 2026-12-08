'use strict';
/*
 * Account storage. Two interchangeable implementations with the same async API:
 *  - PgStore: Postgres (DATABASE_URL) — accounts, login sessions and stats survive restarts.
 *  - MemoryStore: used when no DATABASE_URL is set (local dev / tests). Lost on restart.
 *
 * Only the Google account id ("sub") is stored to identify a user — no email, no real name.
 * Login session tokens are stored as SHA-256 hashes, never in plain text.
 */
const crypto = require('crypto');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('hex');
const isToken = (t) => typeof t === 'string' && /^[0-9a-f]{64}$/.test(t);
const emptyStats = () => ({ games: 0, wins: 0, losses: 0, draws: 0 });

/** Which stat column each seat gets for a finished game. winnerSeat: 0 | 1 | null (draw). */
function outcomeFor(seat, winnerSeat) {
  if (winnerSeat === null) return 'draws';
  return winnerSeat === seat ? 'wins' : 'losses';
}

class MemoryStore {
  constructor() {
    this.persistent = false;
    this.users = new Map(); // id -> {id, sub, nickname, stats}
    this.bySub = new Map();
    this.sessions = new Map(); // hash -> {userId, expires}
    this.games = [];
    this.nextId = 1;
  }
  async init() {}
  async close() {}

  async findOrCreateGoogleUser(sub) {
    let u = this.bySub.get(sub);
    if (!u) {
      u = { id: this.nextId++, sub, nickname: null, stats: emptyStats() };
      this.users.set(u.id, u); this.bySub.set(sub, u);
    }
    return { id: u.id, nickname: u.nickname };
  }
  async createSession(userId) {
    const token = newToken();
    this.sessions.set(hash(token), { userId, expires: Date.now() + SESSION_TTL_MS });
    return token;
  }
  async userBySession(token) {
    if (!isToken(token)) return null;
    const s = this.sessions.get(hash(token));
    if (!s || s.expires < Date.now()) return null;
    const u = this.users.get(s.userId);
    return u ? { id: u.id, nickname: u.nickname } : null;
  }
  async deleteSession(token) { if (isToken(token)) this.sessions.delete(hash(token)); }
  async setNickname(userId, nickname) { const u = this.users.get(userId); if (u) u.nickname = nickname; }
  async stats(userId) { const u = this.users.get(userId); return u ? { ...u.stats } : emptyStats(); }
  async recordGame({ userIds, scores, winnerSeat }) {
    this.games.push({ userIds: [...userIds], scores: [...scores], winnerSeat });
    userIds.forEach((id, seat) => {
      const u = id && this.users.get(id);
      if (!u) return;
      u.stats.games += 1;
      u.stats[outcomeFor(seat, winnerSeat)] += 1;
    });
  }
}

class PgStore {
  constructor(url) {
    const { Pool } = require('pg');
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    this.persistent = true;
    this.pool = new Pool({ connectionString: url, max: 5, ssl: local ? false : { rejectUnauthorized: false } });
    this.pool.on('error', (err) => console.error('[db] idle client error', err.message));
  }
  async init() {
    await this.pool.query(`
      create table if not exists sp_users (
        id bigserial primary key,
        google_sub text unique not null,
        nickname text,
        games int not null default 0,
        wins int not null default 0,
        losses int not null default 0,
        draws int not null default 0,
        created_at timestamptz not null default now()
      );
      create table if not exists sp_sessions (
        token_hash text primary key,
        user_id bigint not null references sp_users(id) on delete cascade,
        expires_at timestamptz not null
      );
      create table if not exists sp_games (
        id bigserial primary key,
        finished_at timestamptz not null default now(),
        user1 bigint references sp_users(id) on delete set null,
        user2 bigint references sp_users(id) on delete set null,
        score1 int not null,
        score2 int not null,
        winner smallint
      );
      delete from sp_sessions where expires_at < now();
    `);
  }
  async close() { await this.pool.end(); }

  async findOrCreateGoogleUser(sub) {
    const r = await this.pool.query(
      `insert into sp_users (google_sub) values ($1)
       on conflict (google_sub) do update set google_sub = excluded.google_sub
       returning id, nickname`, [sub]);
    return { id: Number(r.rows[0].id), nickname: r.rows[0].nickname };
  }
  async createSession(userId) {
    const token = newToken();
    await this.pool.query('insert into sp_sessions (token_hash, user_id, expires_at) values ($1, $2, $3)',
      [hash(token), userId, new Date(Date.now() + SESSION_TTL_MS)]);
    return token;
  }
  async userBySession(token) {
    if (!isToken(token)) return null;
    const r = await this.pool.query(
      `select u.id, u.nickname from sp_sessions s join sp_users u on u.id = s.user_id
       where s.token_hash = $1 and s.expires_at > now()`, [hash(token)]);
    return r.rows[0] ? { id: Number(r.rows[0].id), nickname: r.rows[0].nickname } : null;
  }
  async deleteSession(token) { if (isToken(token)) await this.pool.query('delete from sp_sessions where token_hash = $1', [hash(token)]); }
  async setNickname(userId, nickname) { await this.pool.query('update sp_users set nickname = $2 where id = $1', [userId, nickname]); }
  async stats(userId) {
    const r = await this.pool.query('select games, wins, losses, draws from sp_users where id = $1', [userId]);
    return r.rows[0] ? { ...r.rows[0] } : emptyStats();
  }
  async recordGame({ userIds, scores, winnerSeat }) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('insert into sp_games (user1, user2, score1, score2, winner) values ($1, $2, $3, $4, $5)',
        [userIds[0] || null, userIds[1] || null, scores[0], scores[1], winnerSeat]);
      for (let seat = 0; seat < 2; seat++) {
        if (!userIds[seat]) continue;
        const col = outcomeFor(seat, winnerSeat); // fixed whitelist: wins | losses | draws
        await client.query(`update sp_users set games = games + 1, ${col} = ${col} + 1 where id = $1`, [userIds[seat]]);
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

function createStore(url = process.env.DATABASE_URL) {
  return url ? new PgStore(url) : new MemoryStore();
}

module.exports = { createStore, MemoryStore, PgStore, outcomeFor };
