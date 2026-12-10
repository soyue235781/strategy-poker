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
const { RANKED, eloDelta, kFor, softReset } = require('../../shared/ranked');
const challengeStore = require('./challengeStore');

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

/** A season row as the player sees it (a missing row = fresh season, soft-reset from the last one). */
function seasonRow(season, row, prev) {
  const base = row || { mmr: prev ? softReset(prev.mmr) : RANKED.START_MMR, games: 0, wins: 0, losses: 0, draws: 0, peak: null };
  return {
    season, mmr: base.mmr, games: base.games, wins: base.wins, losses: base.losses, draws: base.draws,
    peak: base.peak == null ? base.mmr : base.peak,
    placed: base.games >= RANKED.PLACEMENT_GAMES,
    prev: prev ? { season: prev.season, mmr: prev.mmr, placed: prev.games >= RANKED.PLACEMENT_GAMES } : null,
  };
}

/** Pure Elo step for both seats. rows: [seasonRow, seasonRow]. */
function rankedStep(rows, winnerSeat) {
  return rows.map((r, seat) => stepVs(r, rows[1 - seat].mmr, seat, winnerSeat));
}
/** Elo step for one seat against a fixed opponent MMR (another player's, or an AI's virtual MMR). */
function stepVs(r, oppMmr, seat, winnerSeat) {
  const score = winnerSeat === null ? 0.5 : winnerSeat === seat ? 1 : 0;
  const delta = eloDelta(r.mmr, oppMmr, score, kFor(r.games));
  const after = Math.max(RANKED.MIN_MMR, r.mmr + delta);
  return { before: r.mmr, after, delta: after - r.mmr, col: outcomeFor(seat, winnerSeat), peak: Math.max(r.peak, after), placement: !r.placed };
}

/*
 * recordMatch(m): one finished quick / ranked / friend game, recorded exactly once per m.gameId.
 *   m = { gameId, mode, season, scores, winnerSeat, seats: [{ userId, ai }], startedAt, endedAt,
 *         rounds, endReason, forfeitSeat, timeouts, timing, source }
 *   seat.ai = { difficulty, style, version, mmr } for an AI seat (never an account).
 * Returns { duplicate } or { ranked: [per seat {before, after, delta, placement} | null] }.
 * Ranked: every human seat's season row moves by Elo against the opponent's MMR (an AI's
 * virtual MMR is fixed and never stored as an account or leaderboard row).
 */
const sameAccount = (seats) => seats[0].userId && seats[0].userId === seats[1].userId;
function rankedSteps(m, rows) {
  const ai = m.seats.map((s) => s.ai || null);
  return m.seats.map((s, seat) => {
    if (!s.userId || !rows[seat]) return null;
    const opp = ai[1 - seat] ? ai[1 - seat].mmr : rows[1 - seat] ? rows[1 - seat].mmr : null;
    return opp == null ? null : stepVs(rows[seat], opp, seat, m.winnerSeat);
  });
}
const gameRowValues = (m, steps) => {
  const ai = m.seats.find((s) => s.ai);
  const st = (i) => steps && steps[i];
  return [m.gameId, m.seats[0].userId || null, m.seats[1].userId || null, m.scores[0], m.scores[1], m.winnerSeat, m.mode,
    m.season || null, !!ai, ai ? ai.ai.difficulty : null, ai ? ai.ai.style : null, ai ? ai.ai.version : null, ai ? ai.ai.mmr ?? null : null,
    st(0) ? st(0).before : null, st(0) ? st(0).after : null, st(1) ? st(1).before : null, st(1) ? st(1).after : null,
    st(0) ? st(0).placement : null, st(1) ? st(1).placement : null,
    m.startedAt ? new Date(m.startedAt) : null, m.endedAt && m.startedAt ? m.endedAt - m.startedAt : null, m.rounds ?? null,
    m.endReason || null, m.forfeitSeat ?? null, JSON.stringify(m.timeouts || null), JSON.stringify(m.timing || null), m.source || null];
};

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
  async recordGame({ userIds, scores, winnerSeat, mode = 'custom' }) {
    this.games.push({ userIds: [...userIds], scores: [...scores], winnerSeat, mode });
    userIds.forEach((id, seat) => {
      const u = id && this.users.get(id);
      if (!u) return;
      u.stats.games += 1;
      u.stats[outcomeFor(seat, winnerSeat)] += 1;
    });
  }

  // ----- ranked (season rows: key `${userId}|${season}`) -----
  _prev(userId, season) {
    const u = this.users.get(userId);
    if (!u || !u.seasons) return null;
    const older = Object.keys(u.seasons).filter((s) => s < season).sort();
    const s = older[older.length - 1];
    return s ? { season: s, ...u.seasons[s] } : null;
  }
  async ranked(userId, season) {
    const u = this.users.get(userId);
    return seasonRow(season, u && u.seasons && u.seasons[season], this._prev(userId, season));
  }
  async recordRanked({ season, userIds, winnerSeat }) {
    const rows = await Promise.all(userIds.map((id) => this.ranked(id, season)));
    const steps = rankedStep(rows, winnerSeat);
    userIds.forEach((id, seat) => {
      const u = this.users.get(id);
      u.seasons = u.seasons || {};
      const r = rows[seat]; const st = steps[seat];
      const next = { mmr: st.after, games: r.games + 1, wins: r.wins, losses: r.losses, draws: r.draws, peak: st.peak };
      next[st.col] += 1;
      u.seasons[season] = next;
    });
    return steps.map(({ before, after, delta }) => ({ before, after, delta }));
  }
  async leaderboard(season, limit = 50) {
    const rows = [];
    for (const u of this.users.values()) {
      const r = u.seasons && u.seasons[season];
      if (r && r.games >= RANKED.PLACEMENT_GAMES) rows.push({ userId: u.id, nickname: u.nickname, ...r });
    }
    rows.sort((a, b) => b.mmr - a.mmr || b.games - a.games || a.userId - b.userId);
    return rows.slice(0, limit);
  }
  async rankOf(userId, season) {
    const all = await this.leaderboard(season, Infinity);
    const i = all.findIndex((r) => r.userId === userId);
    return i < 0 ? null : i + 1;
  }

  async recordMatch(m) {
    this.gameIds = this.gameIds || new Set();
    if (this.gameIds.has(m.gameId)) return { duplicate: true };
    this.gameIds.add(m.gameId);
    const counted = !sameAccount(m.seats);
    let steps = null;
    if (m.mode === 'ranked' && counted) {
      const rows = await Promise.all(m.seats.map((s) => (s.userId ? this.ranked(s.userId, m.season) : null)));
      steps = rankedSteps(m, rows);
      m.seats.forEach((s, seat) => {
        const st = steps[seat]; if (!st) return;
        const u = this.users.get(s.userId); const r = rows[seat];
        u.seasons = u.seasons || {};
        const next = { mmr: st.after, games: r.games + 1, wins: r.wins, losses: r.losses, draws: r.draws, peak: st.peak };
        next[st.col] += 1;
        u.seasons[m.season] = next;
      });
    }
    const g = { ...m, userIds: m.seats.map((s) => s.userId || null), vsAi: m.seats.some((s) => s.ai), steps, counted };
    this.games.push(g);
    if (counted) {
      m.seats.forEach((s, seat) => {
        const u = s.userId && this.users.get(s.userId);
        if (!u) return;
        u.stats.games += 1;
        u.stats[outcomeFor(seat, m.winnerSeat)] += 1;
      });
    }
    return { ranked: steps ? steps.map((st) => st && { before: st.before, after: st.after, delta: st.delta, placement: st.placement }) : null };
  }
  async vsAiStats(userId) {
    const out = emptyStats();
    for (const g of this.games) {
      if (!g.vsAi || !g.counted) continue;
      const seat = g.userIds.indexOf(userId);
      if (seat < 0) continue;
      out.games += 1; out[outcomeFor(seat, g.winnerSeat)] += 1;
    }
    return out;
  }
  async logMatchmaking(e) { (this.matchLog = this.matchLog || []).push({ ...e, at: Date.now() }); }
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
      alter table sp_games add column if not exists mode text;
      create table if not exists sp_ranked (
        user_id bigint not null references sp_users(id) on delete cascade,
        season text not null,
        mmr int not null,
        games int not null default 0,
        wins int not null default 0,
        losses int not null default 0,
        draws int not null default 0,
        peak int not null,
        primary key (user_id, season)
      );
      create index if not exists sp_ranked_board on sp_ranked (season, mmr desc);
      delete from sp_sessions where expires_at < now();
    `);
    // Rivotal matchmaking / ranked additions (all nullable, old rows stay as they are).
    await this.pool.query(`
      alter table sp_games add column if not exists game_id uuid;
      create unique index if not exists sp_games_game_id on sp_games (game_id);
      alter table sp_games add column if not exists season text;
      alter table sp_games add column if not exists vs_ai boolean not null default false;
      alter table sp_games add column if not exists ai_difficulty text;
      alter table sp_games add column if not exists ai_style text;
      alter table sp_games add column if not exists ai_version text;
      alter table sp_games add column if not exists ai_mmr int;
      alter table sp_games add column if not exists mmr1_before int;
      alter table sp_games add column if not exists mmr1_after int;
      alter table sp_games add column if not exists mmr2_before int;
      alter table sp_games add column if not exists mmr2_after int;
      alter table sp_games add column if not exists placement1 boolean;
      alter table sp_games add column if not exists placement2 boolean;
      alter table sp_games add column if not exists started_at timestamptz;
      alter table sp_games add column if not exists duration_ms int;
      alter table sp_games add column if not exists rounds int;
      alter table sp_games add column if not exists end_reason text;
      alter table sp_games add column if not exists forfeit_seat smallint;
      alter table sp_games add column if not exists timeouts jsonb;
      alter table sp_games add column if not exists timing jsonb;
      alter table sp_games add column if not exists source text;
      create index if not exists sp_games_user1 on sp_games (user1);
      create index if not exists sp_games_user2 on sp_games (user2);
      create table if not exists sp_match_log (
        id bigserial primary key,
        at timestamptz not null default now(),
        mode text not null,
        user_id bigint references sp_users(id) on delete set null,
        mmr int,
        placement boolean,
        outcome text not null,
        wait_ms int not null,
        ai_difficulty text,
        game_id uuid,
        source text
      );
    `);
    await this._initChallenge(); // Joker Challenge tables (server/accounts/challengeStore.js)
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
  async _rankedRow(q, userId, season, lock) {
    const r = await q.query(`select mmr, games, wins, losses, draws, peak from sp_ranked where user_id = $1 and season = $2${lock ? ' for update' : ''}`, [userId, season]);
    const p = await q.query('select season, mmr, games from sp_ranked where user_id = $1 and season < $2 order by season desc limit 1', [userId, season]);
    return seasonRow(season, r.rows[0], p.rows[0]);
  }
  async ranked(userId, season) { return this._rankedRow(this.pool, userId, season, false); }
  async recordRanked({ season, userIds, winnerSeat }) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      // Lock in a fixed order so two games finishing together cannot deadlock.
      const order = [0, 1].sort((a, b) => userIds[a] - userIds[b]);
      const rows = [];
      for (const seat of order) rows[seat] = await this._rankedRow(client, userIds[seat], season, true);
      const steps = rankedStep(rows, winnerSeat);
      for (const seat of [0, 1]) {
        const st = steps[seat];
        const w = st.col === 'wins' ? 1 : 0; const l = st.col === 'losses' ? 1 : 0; const d = st.col === 'draws' ? 1 : 0;
        await client.query(
          `insert into sp_ranked (user_id, season, mmr, games, wins, losses, draws, peak) values ($1, $2, $3, 1, $4, $5, $6, $7)
           on conflict (user_id, season) do update set mmr = $3, games = sp_ranked.games + 1,
             wins = sp_ranked.wins + $4, losses = sp_ranked.losses + $5, draws = sp_ranked.draws + $6, peak = greatest(sp_ranked.peak, $7)`,
          [userIds[seat], season, st.after, w, l, d, st.peak]);
      }
      await client.query('commit');
      return steps.map(({ before, after, delta }) => ({ before, after, delta }));
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  async leaderboard(season, limit = 50) {
    const r = await this.pool.query(
      `select r.user_id, u.nickname, r.mmr, r.games, r.wins, r.losses, r.draws, r.peak
       from sp_ranked r join sp_users u on u.id = r.user_id
       where r.season = $1 and r.games >= $2 order by r.mmr desc, r.games desc, r.user_id limit $3`,
      [season, RANKED.PLACEMENT_GAMES, limit]);
    return r.rows.map((x) => ({ userId: Number(x.user_id), nickname: x.nickname, mmr: x.mmr, games: x.games, wins: x.wins, losses: x.losses, draws: x.draws, peak: x.peak }));
  }
  async rankOf(userId, season) {
    const r = await this.pool.query(
      `select 1 + (select count(*) from sp_ranked o where o.season = $2 and o.games >= $3
                     and (o.mmr > me.mmr or (o.mmr = me.mmr and (o.games > me.games or (o.games = me.games and o.user_id < me.user_id))))) as rank
       from sp_ranked me where me.user_id = $1 and me.season = $2 and me.games >= $3`,
      [userId, season, RANKED.PLACEMENT_GAMES]);
    return r.rows[0] ? Number(r.rows[0].rank) : null;
  }

  async recordMatch(m) {
    return this._tx(async (q) => {
      // The unique game id makes a repeated end event a no-op (nothing below runs twice).
      const ins = await q.query(
        `insert into sp_games (game_id, user1, user2, score1, score2, winner, mode, season, vs_ai, ai_difficulty, ai_style, ai_version, ai_mmr,
           mmr1_before, mmr1_after, mmr2_before, mmr2_after, placement1, placement2, started_at, duration_ms, rounds, end_reason, forfeit_seat, timeouts, timing, source)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
         on conflict (game_id) do nothing returning id`, gameRowValues(m, null));
      if (!ins.rows[0]) return { duplicate: true };
      if (sameAccount(m.seats)) return { ranked: null }; // same account on both seats: not counted
      let steps = null;
      if (m.mode === 'ranked') {
        // Lock in a fixed order so two games finishing together cannot deadlock.
        const order = [0, 1].filter((i) => m.seats[i].userId).sort((a, b) => m.seats[a].userId - m.seats[b].userId);
        const rows = [null, null];
        for (const seat of order) rows[seat] = await this._rankedRow(q, m.seats[seat].userId, m.season, true);
        steps = rankedSteps(m, rows);
        for (const seat of order) {
          const st = steps[seat]; if (!st) continue;
          const w = st.col === 'wins' ? 1 : 0; const l = st.col === 'losses' ? 1 : 0; const d = st.col === 'draws' ? 1 : 0;
          await q.query(
            `insert into sp_ranked (user_id, season, mmr, games, wins, losses, draws, peak) values ($1, $2, $3, 1, $4, $5, $6, $7)
             on conflict (user_id, season) do update set mmr = $3, games = sp_ranked.games + 1,
               wins = sp_ranked.wins + $4, losses = sp_ranked.losses + $5, draws = sp_ranked.draws + $6, peak = greatest(sp_ranked.peak, $7)`,
            [m.seats[seat].userId, m.season, st.after, w, l, d, st.peak]);
        }
        const v = gameRowValues(m, steps);
        await q.query('update sp_games set mmr1_before = $2, mmr1_after = $3, mmr2_before = $4, mmr2_after = $5, placement1 = $6, placement2 = $7 where id = $1',
          [ins.rows[0].id, v[13], v[14], v[15], v[16], v[17], v[18]]);
      }
      for (let seat = 0; seat < 2; seat++) {
        if (!m.seats[seat].userId) continue;
        const col = outcomeFor(seat, m.winnerSeat); // fixed whitelist: wins | losses | draws
        await q.query(`update sp_users set games = games + 1, ${col} = ${col} + 1 where id = $1`, [m.seats[seat].userId]);
      }
      return { ranked: steps ? steps.map((st) => st && { before: st.before, after: st.after, delta: st.delta, placement: st.placement }) : null };
    });
  }
  async vsAiStats(userId) {
    const r = await this.pool.query(
      `select count(*)::int as games,
         count(*) filter (where (user1 = $1 and winner = 0) or (user2 = $1 and winner = 1))::int as wins,
         count(*) filter (where (user1 = $1 and winner = 1) or (user2 = $1 and winner = 0))::int as losses,
         count(*) filter (where winner is null)::int as draws
       from sp_games where vs_ai and (user1 = $1 or user2 = $1)`, [userId]);
    return r.rows[0];
  }
  async logMatchmaking(e) {
    await this.pool.query('insert into sp_match_log (mode, user_id, mmr, placement, outcome, wait_ms, ai_difficulty, game_id, source) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [e.mode, e.userId || null, e.mmr ?? null, e.placement ?? null, e.outcome, Math.round(e.waitMs), e.aiDifficulty || null, e.gameId || null, e.source || null]);
  }

  async recordGame({ userIds, scores, winnerSeat, mode = 'custom' }) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('insert into sp_games (user1, user2, score1, score2, winner, mode) values ($1, $2, $3, $4, $5, $6)',
        [userIds[0] || null, userIds[1] || null, scores[0], scores[1], winnerSeat, mode]);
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

// Joker Challenge / hall of fame methods (same API on both stores).
Object.assign(MemoryStore.prototype, challengeStore.memory);
Object.assign(PgStore.prototype, challengeStore.pg);

function createStore(url = process.env.DATABASE_URL) {
  return url ? new PgStore(url) : new MemoryStore();
}

module.exports = { createStore, MemoryStore, PgStore, outcomeFor, rankedStep, seasonRow };
