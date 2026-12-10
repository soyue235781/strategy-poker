'use strict';
/*
 * Matchmaking / ranked / timer statistics from the production database (read-only).
 *   DATABASE_URL=postgres://… node tools/match-stats.js [days=30] [source]
 * source: only rows written by that Render service (RENDER_SERVICE_ID) — local / test runs write
 * 'local' (or nothing at all: automated tests use the in-memory store), so pass the service id to
 * look at real traffic only. Without it, rows whose source is 'local' are excluded.
 */
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is not set'); process.exit(1); }
const days = Number(process.argv[2]) || 30;
const source = process.argv[3] || null;
const pool = new Pool({ connectionString: url, ssl: /@(localhost|127\.0\.0\.1)[:/]/.test(url) ? false : { rejectUnauthorized: false } });

const SRC = source ? 'source = $2' : "coalesce(source, '') <> 'local'";
const P = source ? [String(days), source] : [String(days)];
const since = "now() - ($1 || ' days')::interval";

const Q = {
  'matchmaking: wait (s) and outcome by mode': `
    select mode, count(*) as queued,
      round(avg(wait_ms) / 1000.0, 1) as avg_wait_s,
      round((percentile_cont(0.5) within group (order by wait_ms))::numeric / 1000, 1) as median_wait_s,
      round(100.0 * count(*) filter (where outcome = 'human') / count(*), 1) as human_pct,
      round(100.0 * count(*) filter (where outcome = 'ai') / count(*), 1) as ai_pct,
      round(100.0 * count(*) filter (where outcome in ('cancel', 'disconnect')) / count(*), 1) as cancel_pct
    from sp_match_log where at > ${since} and ${SRC} group by mode order by mode`,
  'ranked matchmaking by MMR band (wait, AI share)': `
    select case when placement then 'placement' when mmr < 900 then '0-899' when mmr < 1100 then '900-1099'
                when mmr < 1300 then '1100-1299' when mmr < 1500 then '1300-1499' else '1500+' end as band,
      count(*) as queued, round(avg(wait_ms) / 1000.0, 1) as avg_wait_s,
      round((percentile_cont(0.5) within group (order by wait_ms))::numeric / 1000, 1) as median_wait_s,
      round(100.0 * count(*) filter (where outcome = 'ai') / count(*), 1) as ai_pct
    from sp_match_log where mode = 'ranked' and outcome in ('human', 'ai') and at > ${since} and ${SRC} group by 1 order by 1`,
  'player win rate vs AI by difficulty': `
    select mode, ai_difficulty, count(*) as games,
      round(100.0 * count(*) filter (where (user2 is null and winner = 0) or (user1 is null and winner = 1)) / count(*), 1) as player_win_pct
    from sp_games where vs_ai and finished_at > ${since} and ${SRC} group by 1, 2 order by 1, 2`,
  'ranked vs AI by MMR band (win rate, MMR change, placement games)': `
    select case when mmr1_before < 900 then '0-899' when mmr1_before < 1100 then '900-1099' when mmr1_before < 1300 then '1100-1299'
                when mmr1_before < 1500 then '1300-1499' else '1500+' end as band,
      count(*) as games, round(100.0 * count(*) filter (where winner = 0) / count(*), 1) as win_pct,
      round(avg(mmr1_after - mmr1_before), 1) as avg_mmr_change, count(*) filter (where placement1) as placement_games,
      count(*) filter (where mmr1_before < 1500 and mmr1_after >= 1500) as reached_diamond
    from sp_games where mode = 'ranked' and vs_ai and user1 is not null and finished_at > ${since} and ${SRC} group by 1 order by 1`,
  'ranked vs real players (win rate seat 1, games)': `
    select count(*) as games, round(100.0 * count(*) filter (where winner is null) / greatest(count(*), 1), 1) as draw_pct
    from sp_games where mode = 'ranked' and not vs_ai and finished_at > ${since} and ${SRC}`,
  'game length and endings': `
    select mode, vs_ai, count(*) as games,
      round(avg(duration_ms) / 60000.0, 1) as avg_min,
      round((percentile_cont(0.5) within group (order by duration_ms))::numeric / 60000, 1) as median_min,
      round(100.0 * count(*) filter (where end_reason = 'timeout') / count(*), 1) as timeout_forfeit_pct,
      round(100.0 * count(*) filter (where end_reason in ('leave', 'disconnect')) / count(*), 1) as left_pct
    from sp_games where game_id is not null and finished_at > ${since} and ${SRC} group by 1, 2 order by 1, 2`,
  'decision time per round (s) and timeouts': `
    select (r->>'round')::int as round,
      round(avg((r->'ban'->>0)::numeric) / 1000, 1) as avg_ban_s, round(avg((r->'submit'->>0)::numeric) / 1000, 1) as avg_submit_s,
      round(100.0 * count(*) filter (where (r->'autoBan'->>0)::boolean or (r->'autoSubmit'->>0)::boolean) / count(*), 1) as seat1_timeout_pct
    from sp_games, jsonb_array_elements(timing) r
    where timing is not null and jsonb_typeof(timing) = 'array' and finished_at > ${since} and ${SRC} group by 1 order by 1`,
};

(async () => {
  console.log(`Rivotal stats — last ${days} days${source ? `, source ${source}` : ''}\n`);
  for (const [title, sql] of Object.entries(Q)) {
    console.log(`== ${title}`);
    try { console.table((await pool.query(sql, P)).rows); } catch (err) { console.log('  (error)', err.message); }
  }
  await pool.end();
})();
