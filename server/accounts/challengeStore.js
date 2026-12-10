'use strict';
/*
 * Joker Challenge persistence (mixed into MemoryStore and PgStore).
 *
 * Tables (Postgres):
 *   sp_guests      anonymous browser sessions (hash of the guest cookie) and which account claimed them
 *   sp_challenges  one row per started Joker game: result, scores, rounds, AI version, peek, owner,
 *                  and win_seq = the first-defeat number reserved when an eligible win happened
 *   sp_hof         hall of fame, one row per account (primary key user_id, unique seq)
 *   sp_hof_seq     sequence for first-defeat numbers (gaps allowed: unregistered anonymous wins)
 *
 * Counting rules
 *   attempts  = every non-void challenge (pending ones included: the game has started)
 *   failures  = loss + forfeit (leaving, or not returning after a disconnect)
 *   wins / draws, defeat rate = wins / finished (win + loss + forfeit + draw)
 *   void      = server restart / error; excluded everywhere
 * Totals are always COUNTED from sp_challenges, never kept as counters, so moving an anonymous
 * record to an account can never change or double the global numbers.
 *
 * Registration
 *   - a logged-in winner without an entry gets the next number at once (same transaction);
 *   - an anonymous win reserves its number at win time; when that browser later logs in, its
 *     records move to the account (once: guest rows are locked and marked claimed) and, if the
 *     account has no entry yet, the earliest still-valid reserved number becomes its entry;
 *   - an account that already has an entry keeps its number; only wins / best round update.
 *   Per-account work is serialized by locking the sp_users row; numbers come from a sequence;
 *   sp_hof.user_id and sp_hof.seq / sp_challenges.win_seq are unique.
 */
const crypto = require('crypto');
const { CHALLENGE } = require('../../shared/challenge');

const TTL_MS = CHALLENGE.REGISTER_TTL_DAYS * 86400000;
const ORPHAN_PENDING_MS = 24 * 3600 * 1000; // pending this long = dead, even from another (deleted) service
const STALE_PENDING_MS = 10 * 60 * 1000; // another process's unfinished games become void after this
// Which deployment wrote a row: "<service>:<process>". Render sets RENDER_SERVICE_ID per service.
const SERVICE = String(process.env.RENDER_SERVICE_ID || process.env.SP_SERVICE || 'local').replace(/:/g, '-');
const INSTANCE = `${SERVICE}:${crypto.randomBytes(6).toString('hex')}`; // this server process
const RESULTS = ['win', 'loss', 'draw', 'forfeit'];

function emptyCounts() { return { attempts: 0, wins: 0, failures: 0, draws: 0, finished: 0, rate: null }; }
function addCount(c, result, n) {
  c.attempts += n;
  if (result === 'win') c.wins += n;
  else if (result === 'loss' || result === 'forfeit') c.failures += n;
  else if (result === 'draw') c.draws += n;
  c.finished = c.wins + c.failures + c.draws;
  c.rate = c.finished ? c.wins / c.finished : null;
  return c;
}
const hofOut = (h, nickname, meId) => ({
  seq: Number(h.seq), nickname: nickname || h.nickname || '이름 없음', firstAt: new Date(h.first_at).getTime(),
  firstScore: [h.first_score_player, h.first_score_ai], firstRounds: h.first_rounds, attemptsToFirst: h.attempts_to_first,
  wins: h.wins, bestRounds: h.best_rounds, aiVersion: h.ai_version, isMe: meId != null && Number(h.user_id) === Number(meId),
});

// ===================================================================================== memory
const memory = {
  _ch() {
    if (!this.challenges) { this.challenges = new Map(); this.guests = new Map(); this.hof = new Map(); this.hofSeq = 0; this.chOrder = 0; }
  },
  async challengeStart({ id, userId = null, guestHash = null, aiVersion, peek, nickname = null }) {
    this._ch();
    if (guestHash && !this.guests.has(guestHash)) this.guests.set(guestHash, { claimedBy: null });
    this.challenges.set(id, { id, order: ++this.chOrder, nickname, startedAt: Date.now(), endedAt: null, userId, guestHash, result: 'pending', scorePlayer: null, scoreAi: null, rounds: null, aiVersion, peek, winSeq: null, attributed: false, instance: INSTANCE });
  },
  async challengeVoid(id, reason = 'error') {
    this._ch();
    const c = this.challenges.get(id);
    if (c && c.result === 'pending') { c.result = 'void'; c.voidReason = reason; c.endedAt = Date.now(); }
  },
  async voidStaleChallenges() {
    this._ch();
    for (const c of this.challenges.values()) {
      if (c.result === 'pending' && c.instance !== INSTANCE && Date.now() - c.startedAt > STALE_PENDING_MS) { c.result = 'void'; c.voidReason = 'server_restart'; }
    }
  },
  _hofRow(userId) {
    const h = this.hof.get(userId);
    if (!h) return null;
    const u = this.users.get(userId);
    return { ...h, user_id: userId, _nick: u && u.nickname };
  },
  _refreshHof(userId) {
    const mine = [...this.challenges.values()].filter((c) => c.userId === userId);
    const wins = mine.filter((c) => c.result === 'win');
    if (!wins.length) return null;
    const best = Math.min(...wins.map((c) => c.rounds));
    let h = this.hof.get(userId); let isNew = false;
    if (h) { h.wins = wins.length; h.best_rounds = best; } else {
      const first = wins.filter((c) => c.winSeq != null && Date.now() - c.endedAt <= TTL_MS).sort((a, b) => a.winSeq - b.winSeq)[0];
      if (!first) return null;
      const attempts = mine.filter((c) => c.result !== 'void' && c.order <= first.order).length;
      const u = this.users.get(userId);
      h = { seq: first.winSeq, nickname: (u && u.nickname) || first.nickname || null, first_at: first.endedAt, first_score_player: first.scorePlayer, first_score_ai: first.scoreAi, first_rounds: first.rounds, attempts_to_first: attempts, wins: wins.length, best_rounds: best, ai_version: first.aiVersion, first_challenge: first.id };
      this.hof.set(userId, h); isNew = true;
    }
    wins.forEach((c) => { c.attributed = true; });
    return { ...hofOut({ ...h, user_id: userId }, null, userId), isNew };
  },
  async challengeFinish({ id, result, scores, rounds }) {
    this._ch();
    const c = this.challenges.get(id);
    if (!c || c.result !== 'pending' || !RESULTS.includes(result)) return null;
    Object.assign(c, { result, scorePlayer: scores[0], scoreAi: scores[1], rounds, endedAt: Date.now() });
    if (result !== 'win') return { result };
    if (c.userId) {
      if (!this.hof.has(c.userId)) c.winSeq = ++this.hofSeq;
      return { result, hof: this._refreshHof(c.userId) };
    }
    c.winSeq = ++this.hofSeq;
    return { result, anonymous: true };
  },
  async claimGuest(guestHash, userId) {
    this._ch();
    const g = guestHash && this.guests.get(guestHash);
    if (!g) return { moved: 0, hof: null };
    if (g.claimedBy && g.claimedBy !== userId) return { refused: true, moved: 0, hof: null };
    let moved = 0;
    for (const c of this.challenges.values()) if (c.guestHash === guestHash && c.userId == null) { c.userId = userId; moved++; }
    g.claimedBy = userId;
    return { moved, hof: moved ? this._refreshHof(userId) : null };
  },
  async challengeStats() {
    this._ch();
    const rows = new Map();
    for (const c of this.challenges.values()) {
      if (c.result === 'void') continue;
      const k = `${c.aiVersion}|${c.peek}|${c.result}`;
      rows.set(k, (rows.get(k) || 0) + 1);
    }
    return { rows: [...rows].map(([k, n]) => { const [aiVersion, peek, result] = k.split('|'); return { aiVersion, peek: Number(peek), result, n }; }), hofCount: this.hof.size };
  },
  async hallOfFame(limit, meId = null) {
    this._ch();
    return [...this.hof.keys()].map((uid) => { const r = this._hofRow(uid); return hofOut(r, r._nick, meId); })
      .sort((a, b) => a.seq - b.seq).slice(0, limit);
  },
  async hofEntry(userId) { this._ch(); const r = this._hofRow(userId); return r ? hofOut(r, r._nick, userId) : null; },
  async challengeSummary({ userId = null, guestHash = null }) {
    this._ch();
    const c = emptyCounts(); let unclaimedWins = 0;
    for (const x of this.challenges.values()) {
      const mine = userId ? x.userId === userId : (guestHash && x.guestHash === guestHash && x.userId == null);
      if (!mine || x.result === 'void') continue;
      addCount(c, x.result, 1);
      if (!userId && x.result === 'win' && x.winSeq != null && Date.now() - x.endedAt <= TTL_MS) unclaimedWins++;
    }
    return { ...c, unclaimedWins };
  },
};

// ===================================================================================== postgres
const pg = {
  async _initChallenge() {
    await this.pool.query(`
      create table if not exists sp_guests (
        id_hash text primary key,
        created_at timestamptz not null default now(),
        claimed_by bigint references sp_users(id) on delete set null,
        claimed_at timestamptz
      );
      create sequence if not exists sp_hof_seq;
      create table if not exists sp_challenges (
        id uuid primary key,
        started_at timestamptz not null default now(),
        ended_at timestamptz,
        user_id bigint references sp_users(id) on delete set null,
        guest_hash text,
        result text not null default 'pending' check (result in ('pending','win','loss','draw','forfeit','void')),
        score_player int,
        score_ai int,
        rounds int,
        ai_version text not null,
        peek int not null,
        win_seq bigint unique,
        hof_attributed boolean not null default false,
        void_reason text,
        instance text,
        nickname text
      );
      alter table sp_challenges add column if not exists nickname text;
      create index if not exists sp_challenges_user on sp_challenges (user_id);
      create index if not exists sp_challenges_guest on sp_challenges (guest_hash) where user_id is null;
      create index if not exists sp_challenges_ver on sp_challenges (ai_version, peek, result);
      create table if not exists sp_hof (
        user_id bigint primary key references sp_users(id) on delete cascade,
        seq bigint unique not null,
        nickname text,
        first_at timestamptz not null,
        first_score_player int not null,
        first_score_ai int not null,
        first_rounds int not null,
        attempts_to_first int not null,
        wins int not null,
        best_rounds int not null,
        ai_version text not null,
        first_challenge uuid not null references sp_challenges(id)
      );
    `);
    await this.voidStaleChallenges();
  },
  async _tx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const out = await fn(client);
      await client.query('commit');
      return out;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally { client.release(); }
  },
  async challengeStart({ id, userId = null, guestHash = null, aiVersion, peek, nickname = null }) {
    await this._tx(async (q) => {
      if (guestHash) await q.query('insert into sp_guests (id_hash) values ($1) on conflict do nothing', [guestHash]);
      await q.query('insert into sp_challenges (id, user_id, guest_hash, ai_version, peek, instance, nickname) values ($1, $2, $3, $4, $5, $6, $7)',
        [id, userId, guestHash, aiVersion, peek, INSTANCE, nickname]);
    });
  },
  async challengeVoid(id, reason = 'error') {
    await this.pool.query("update sp_challenges set result = 'void', void_reason = $2, ended_at = now() where id = $1 and result = 'pending'", [id, reason]);
  },
  async voidStaleChallenges() {
    await this.pool.query(
      `update sp_challenges set result = 'void', void_reason = 'server_restart', ended_at = now()
       where result = 'pending' and coalesce(instance, '') <> $1 and (
         (started_at < now() - ($2 || ' milliseconds')::interval
           and (split_part(coalesce(instance, ''), ':', 1) = $3 or position(':' in coalesce(instance, '')) = 0))
         or started_at < now() - ($4 || ' milliseconds')::interval)`,
      // This Render service's own leftovers (+ rows from before service tagging) after 10 minutes:
      // two services sharing one DB (strategy-poker and rivotal) must not void each other's live
      // games. Anything still pending after 24 h is dead whoever wrote it (e.g. a deleted service).
      [INSTANCE, String(STALE_PENDING_MS), SERVICE, String(ORPHAN_PENDING_MS)]);
  },
  /** Recompute / create the hall-of-fame entry of a (locked) user inside a transaction. */
  async _refreshHof(q, userId) {
    const agg = (await q.query(
      `select count(*)::int as wins, min(rounds) as best from sp_challenges where user_id = $1 and result = 'win'`, [userId])).rows[0];
    if (!agg.wins) return null;
    const ex = (await q.query('select * from sp_hof where user_id = $1', [userId])).rows[0];
    let row; let isNew = false;
    if (ex) {
      row = (await q.query('update sp_hof set wins = $2, best_rounds = $3 where user_id = $1 returning *', [userId, agg.wins, agg.best])).rows[0];
    } else {
      const first = (await q.query(
        `select * from sp_challenges where user_id = $1 and result = 'win' and win_seq is not null
           and ended_at >= now() - ($2 || ' milliseconds')::interval
         order by win_seq asc limit 1`, [userId, String(TTL_MS)])).rows[0];
      if (!first) return null;
      const attempts = (await q.query(
        // compared inside SQL: a JS Date would drop the microseconds of started_at
        "select count(*)::int as n from sp_challenges where user_id = $1 and result <> 'void' and started_at <= (select started_at from sp_challenges where id = $2)",
        [userId, first.id])).rows[0].n;
      const nick = (await q.query('select nickname from sp_users where id = $1', [userId])).rows[0];
      row = (await q.query(
        `insert into sp_hof (user_id, seq, nickname, first_at, first_score_player, first_score_ai, first_rounds, attempts_to_first, wins, best_rounds, ai_version, first_challenge)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning *`,
        [userId, first.win_seq, (nick && nick.nickname) || first.nickname, first.ended_at, first.score_player, first.score_ai, first.rounds, attempts, agg.wins, agg.best, first.ai_version, first.id])).rows[0];
      isNew = true;
    }
    await q.query("update sp_challenges set hof_attributed = true where user_id = $1 and result = 'win' and not hof_attributed", [userId]);
    return { ...hofOut(row, null, userId), isNew };
  },
  async challengeFinish({ id, result, scores, rounds }) {
    if (!RESULTS.includes(result)) return null;
    return this._tx(async (q) => {
      const r = (await q.query(
        `update sp_challenges set result = $2, score_player = $3, score_ai = $4, rounds = $5, ended_at = now()
         where id = $1 and result = 'pending' returning user_id`, [id, result, scores[0], scores[1], rounds])).rows[0];
      if (!r) return null; // already finished / voided: never counted twice
      if (result !== 'win') return { result };
      if (r.user_id) {
        const userId = Number(r.user_id);
        await q.query('select id from sp_users where id = $1 for update', [userId]);
        const has = (await q.query('select 1 from sp_hof where user_id = $1', [userId])).rows.length;
        if (!has) await q.query("update sp_challenges set win_seq = nextval('sp_hof_seq') where id = $1", [id]);
        return { result, hof: await this._refreshHof(q, userId) };
      }
      await q.query("update sp_challenges set win_seq = nextval('sp_hof_seq') where id = $1", [id]);
      return { result, anonymous: true };
    });
  },
  async claimGuest(guestHash, userId) {
    if (!guestHash) return { moved: 0, hof: null };
    return this._tx(async (q) => {
      const g = (await q.query('select claimed_by from sp_guests where id_hash = $1 for update', [guestHash])).rows[0];
      if (!g) return { moved: 0, hof: null };
      if (g.claimed_by && Number(g.claimed_by) !== Number(userId)) return { refused: true, moved: 0, hof: null };
      await q.query('select id from sp_users where id = $1 for update', [userId]);
      const moved = (await q.query('update sp_challenges set user_id = $2 where guest_hash = $1 and user_id is null', [guestHash, userId])).rowCount;
      await q.query('update sp_guests set claimed_by = $2, claimed_at = coalesce(claimed_at, now()) where id_hash = $1', [guestHash, userId]);
      return { moved, hof: moved ? await this._refreshHof(q, userId) : null };
    });
  },
  async challengeStats() {
    const r = await this.pool.query("select ai_version, peek, result, count(*)::int as n from sp_challenges where result <> 'void' group by 1, 2, 3");
    const h = await this.pool.query('select count(*)::int as n from sp_hof');
    return { rows: r.rows.map((x) => ({ aiVersion: x.ai_version, peek: x.peek, result: x.result, n: x.n })), hofCount: h.rows[0].n };
  },
  async hallOfFame(limit, meId = null) {
    const r = await this.pool.query(
      'select h.*, u.nickname as cur_nick from sp_hof h left join sp_users u on u.id = h.user_id order by h.seq asc limit $1', [limit]);
    return r.rows.map((x) => hofOut(x, x.cur_nick, meId));
  },
  async hofEntry(userId) {
    const r = await this.pool.query('select h.*, u.nickname as cur_nick from sp_hof h left join sp_users u on u.id = h.user_id where h.user_id = $1', [userId]);
    return r.rows[0] ? hofOut(r.rows[0], r.rows[0].cur_nick, userId) : null;
  },
  async challengeSummary({ userId = null, guestHash = null }) {
    const c = emptyCounts();
    if (!userId && !guestHash) return { ...c, unclaimedWins: 0 };
    const where = userId ? 'user_id = $1' : 'guest_hash = $1 and user_id is null';
    const r = await this.pool.query(`select result, count(*)::int as n from sp_challenges where ${where} and result <> 'void' group by result`, [userId || guestHash]);
    r.rows.forEach((x) => addCount(c, x.result, x.n));
    let unclaimedWins = 0;
    if (!userId) {
      unclaimedWins = (await this.pool.query(
        `select count(*)::int as n from sp_challenges where guest_hash = $1 and user_id is null and result = 'win'
           and win_seq is not null and ended_at >= now() - ($2 || ' milliseconds')::interval`, [guestHash, String(TTL_MS)])).rows[0].n;
    }
    return { ...c, unclaimedWins };
  },
};

/** Turn the raw (version, peek, result, n) rows into all-time and current-version totals. */
function summarizeStats({ rows, hofCount }, aiVersion, peek) {
  const all = emptyCounts(); const current = emptyCounts();
  for (const r of rows) {
    addCount(all, r.result, r.n);
    if (r.aiVersion === aiVersion && Number(r.peek) === Number(peek)) addCount(current, r.result, r.n);
  }
  return { all, current, hofCount };
}

module.exports = { memory, pg, summarizeStats, INSTANCE, SERVICE, TTL_MS };
