'use strict';
/*
 * Headless AI-vs-AI game runner + statistics (developer tool; never started by the server).
 * Uses the real Game class, so bans, submissions, Joker/Mirror, judging, scores and the
 * early-end rule are exactly the live rules.
 */
const Game = require('../server/game/Game');
const bot = require('../server/ai/bot');
const { oracleFor } = require('../server/ai/oracle');
const { mulberry32 } = require('../server/ai/engine/core');
const { evaluateWithBan, compareResults } = require('../shared/pokerEvaluator');
const { HAND_RANKS } = require('../shared/constants');

const CAT_KEY = Object.fromEntries(HAND_RANKS.map((h) => [h.category, h.key]));

function seededShuffle(seed) {
  const rng = mulberry32(seed);
  return (items) => {
    const a = items.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  };
}

/**
 * Shuffle that forces seat 0's normal cards (developer test, reported separately):
 *  quads  4 of one random rank   aces4  all four aces   trips  exactly 3 of one rank
 */
function forcedShuffle(seed, force) {
  const base = seededShuffle(seed);
  const rng = mulberry32(seed ^ 0x9e3779b9);
  return (items) => {
    const a = base(items);
    if (!force || items.length !== 52) return a;
    const rank = force === 'aces4' ? 14 : 2 + Math.floor(rng() * 13);
    const same = a.filter((c) => c.rank === rank);
    const want = force === 'trips' ? same.slice(0, 3) : same;
    want.forEach((c, k) => { const i = a.indexOf(c); [a[i], a[k]] = [a[k], a[i]]; });
    if (force === 'trips') { // 4th copy must not be in seat 0's 12
      const fourth = same[3]; const i = a.indexOf(fourth);
      if (i < 12) { [a[i], a[30]] = [a[30], a[i]]; }
    }
    return a;
  };
}

function handFeatures(cards) {
  const normals = cards.filter((c) => c.type === 'normal');
  const byRank = {}; const bySuit = { S: 0, H: 0, D: 0, C: 0 };
  normals.forEach((c) => { byRank[c.rank] = (byRank[c.rank] || 0) + 1; bySuit[c.suit]++; });
  const counts = Object.values(byRank);
  const present = new Set(normals.map((c) => c.rank));
  if (present.has(14)) present.add(1);
  let run = 0; let best = 0;
  for (let r = 1; r <= 14; r++) { run = present.has(r) ? run + 1 : 0; best = Math.max(best, run); }
  return {
    maxSame: Math.max(...counts),
    pairsPlus: counts.filter((n) => n >= 2).length,
    hasTrips: counts.some((n) => n === 3),
    hasQuads: counts.some((n) => n === 4),
    aces4: byRank[14] === 4,
    distinct: counts.length,
    suitShape: Object.values(bySuit).sort((x, y) => y - x).join('-'),
    suitMax: Math.max(...Object.values(bySuit)),
    maxRun: best,
    high: normals.filter((c) => c.rank >= 11).length,
  };
}

function bestCat(hand, comm3) {
  let best = null;
  for (let i = 0; i < hand.length; i++) for (let j = i + 1; j < hand.length; j++) {
    const e = evaluateWithBan([hand[i], hand[j]], comm3, null);
    if (!best || compareResults(e, best) > 0) best = e;
  }
  return best;
}

/**
 * Play one game. sides: [{difficulty, style}, {difficulty, style}] by SEAT.
 * Returns a plain record.
 */
function playGame({ seed, sides, peek = 100, force = null, budgetMs = Infinity, verbose = false, log = console.log }) {
  const game = new Game({ shuffle: forcedShuffle(seed, force) });
  const rngs = [mulberry32(seed * 7 + 1), mulberry32(seed * 7 + 2)];
  const peekRng = mulberry32(seed * 7 + 3);
  const rec = {
    seed, force, sides: sides.map((s) => ({ ...s })),
    features: [0, 1].map((s) => handFeatures(game.hands[s])),
    rounds: [], times: [[], []], winner: null, scores: null,
  };
  const act = (seat) => {
    const view = game.viewFor(seat);
    const s = sides[seat];
    const oracle = s.difficulty === 'joker' ? oracleFor(game, seat, peek, peekRng) : null;
    const out = bot.decide(view, { difficulty: s.difficulty, style: s.style, rng: rngs[seat], oracle, budgetMs, cfgOverride: s.cfg || null });
    rec.times[seat].push(out.meta.ms);
    return out;
  };
  while (!game.isOver()) {
    const comm = game.currentCommunity();
    const handsBefore = [game.hands[0].slice(), game.hands[1].slice()];
    const banOut = [act(0), act(1)];
    game.ban(0, banOut[0].cardId); game.ban(1, banOut[1].cardId);
    const subOut = [act(0), act(1)];
    game.submit(0, subOut[0].cardIds); game.submit(1, subOut[1].cardIds);
    const h = game.history[game.history.length - 1];
    const round = { round: h.round, winner: h.winner, seats: [] };
    for (const seat of [0, 1]) {
      const opp = 1 - seat;
      // ban analysis on TRUE hands (simulator only): opponent's best before / after my ban
      const options = comm.map((b) => bestCat(handsBefore[opp], comm.filter((c) => c.id !== b.id)));
      const before = options.reduce((a, b) => (compareResults(b, a) > 0 ? b : a));
      const after = options[comm.findIndex((c) => c.id === h.bans[seat])];
      const worst = options.reduce((a, b) => (compareResults(b, a) < 0 ? b : a));
      round.seats.push({
        cards: h.submitted[seat].map((c) => (c.type === 'normal' ? c.rank : c.type)),
        cat: h.evals[seat].category,
        ban: h.bans[seat],
        banRank: comm.find((c) => c.id === h.bans[seat]).rank,
        oppBestBefore: before.category,
        oppBestAfter: after.category,
        banMaxDamage: compareResults(after, worst) === 0,
        concede: !!(subOut[seat].meta && subOut[seat].meta.concede),
        // developer diagnostics: why a high card was played although a pair or better was possible
        hcReason: subOut[seat].meta && subOut[seat].meta.diag && subOut[seat].meta.diag.chosen.cat === 0 && subOut[seat].meta.diag.strongest.cat > 0
          ? subOut[seat].meta.diag : null,
        style: subOut[seat].meta && subOut[seat].meta.style,
      });
    }
    rec.rounds.push(round);
    if (verbose) {
      const s = round.seats;
      log(`  R${h.round} ban ${s[0].ban}/${s[1].ban}  ${s[0].cards.join(',')} [${CAT_KEY[s[0].cat]}] vs ${s[1].cards.join(',')} [${CAT_KEY[s[1].cat]}]  → ${h.winner === null ? 'draw' : 'seat' + h.winner}${s[0].concede ? ' (seat0 concede)' : ''}${s[1].concede ? ' (seat1 concede)' : ''}  ${game.scores.join('-')}`);
      s.forEach((x, seat) => {
        const dg = x.hcReason;
        if (dg) log(`     seat${seat} high card: best ${CAT_KEY[dg.strongest.cat]} win=${dg.strongest.win} U=${dg.strongest.U} keep=${dg.strongest.fut} | chosen win=${dg.chosen.win} U=${dg.chosen.U} keep=${dg.chosen.fut} | score ${dg.chosen.score} vs ${dg.strongest.score} → ${dg.reason}`);
      });
    }
    if (!game.isOver()) { game.nextRound(0); game.nextRound(1); }
  }
  rec.winner = game.winner;
  rec.scores = game.scores.slice();
  rec.specialsLeft = [0, 1].map((s) => game.hands[s].filter((c) => c.type !== 'normal').map((c) => c.type));
  return rec;
}

// ------------------------------------------------------------------------------------------
// aggregation
const rate = (o) => ({ n: o.n, win: +(o.w / Math.max(1, o.n)).toFixed(3), draw: +(o.d / Math.max(1, o.n)).toFixed(3), loss: +((o.n - o.w - o.d) / Math.max(1, o.n)).toFixed(3) });
const bump = (map, key, result) => {
  const o = map[key] || (map[key] = { n: 0, w: 0, d: 0 });
  o.n++; if (result === 1) o.w++; else if (result === 0.5) o.d++;
};
const finalize = (map) => Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a > b ? 1 : -1)).map(([k, v]) => [k, rate(v)]));

/**
 * games: records; label(seat, rec) → which "side" a seat belongs to (e.g. 'A' / 'B').
 */
function summarize(games, label) {
  const sides = {}; const out = { games: games.length };
  const S = (k) => sides[k] || (sides[k] = {
    res: { n: 0, w: 0, d: 0 }, ms: [], jokerRounds: [], mirrorRounds: [], both: 0, specialRounds: { n: 0, w: 0, d: 0 },
    heldAtEnd: 0, concede: 0, roundsPlayed: 0, byStyle: {},
  });
  const roundsLen = [];
  const catFreq = {}; const catWin = {}; const catByRound = {};
  const banRank = {}; const banStrategy = {}; let banDrop = 0; let banN = 0;
  const feat = { maxSame: {}, pairsPlus: {}, distinct: {}, suitShape: {}, maxRun: {}, high: {}, aces4: {}, hasQuads: {}, hasTrips: {} };
  const rankUse = {}; const roundRank = {};
  for (const g of games) {
    roundsLen.push(g.rounds.length);
    for (const seat of [0, 1]) {
      const key = label(seat, g);
      const s = S(key);
      const res = g.winner === null ? 0.5 : g.winner === seat ? 1 : 0;
      bump({ x: s.res }, 'x', res);
      s.ms.push(...g.times[seat]);
      if (g.sides[seat].style) bump(s.byStyle, g.sides[seat].style, res);
      for (const [f, m] of Object.entries(feat)) bump(m, `${f}=${g.features[seat][f]}`, res);
      if (g.specialsLeft[seat].length) s.heldAtEnd++;
      for (const r of g.rounds) {
        const me = r.seats[seat];
        const out1 = r.winner === null ? 0.5 : r.winner === seat ? 1 : 0;
        s.roundsPlayed++;
        if (me.cards.includes('joker')) s.jokerRounds.push(r.round);
        if (me.cards.includes('mirror')) s.mirrorRounds.push(r.round);
        if (me.cards.includes('joker') && me.cards.includes('mirror')) s.both++;
        if (me.cards.includes('joker') || me.cards.includes('mirror')) bump({ x: s.specialRounds }, 'x', out1);
        if (me.concede) s.concede++;
        bump(catWin, CAT_KEY[me.cat], out1);
        catFreq[CAT_KEY[me.cat]] = (catFreq[CAT_KEY[me.cat]] || 0) + 1;
        const cr = catByRound[r.round] || (catByRound[r.round] = {}); cr[CAT_KEY[me.cat]] = (cr[CAT_KEY[me.cat]] || 0) + 1;
        banRank[me.banRank] = (banRank[me.banRank] || 0) + 1;
        bump(banStrategy, me.banMaxDamage ? 'maxDamage' : 'other', out1);
        banN++; if (me.oppBestAfter < me.oppBestBefore) banDrop++;
        for (const c of me.cards) if (typeof c === 'number') bump(rankUse, String(c).padStart(2, '0'), out1);
        const rr = roundRank[r.round] || (roundRank[r.round] = { sum: 0, n: 0, specials: 0 });
        for (const c of me.cards) { if (typeof c === 'number') { rr.sum += c; rr.n++; } else rr.specials++; }
      }
    }
  }
  const avg = (a) => (a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : null);
  out.sides = Object.fromEntries(Object.entries(sides).map(([k, s]) => [k, {
    ...rate(s.res),
    msAvg: avg(s.ms), msMax: s.ms.length ? +Math.max(...s.ms).toFixed(1) : null, decisions: s.ms.length,
    jokerAvgRound: avg(s.jokerRounds), mirrorAvgRound: avg(s.mirrorRounds),
    jokerMirrorTogether: s.both, specialRoundWin: rate(s.specialRounds),
    endedHoldingSpecials: +(s.heldAtEnd / Math.max(1, s.res.n)).toFixed(3),
    concedeRate: +(s.concede / Math.max(1, s.roundsPlayed)).toFixed(3),
    byStyle: finalize(s.byStyle),
  }]));
  out.avgRounds = avg(roundsLen);
  out.handFrequency = catFreq;
  out.handRoundWin = finalize(catWin);
  out.handByRound = catByRound;
  out.banTargetRank = banRank;
  out.banStrategyWin = finalize(banStrategy);
  out.banLowersOppBestCategory = +(banDrop / Math.max(1, banN)).toFixed(3);
  out.initialHand = Object.fromEntries(Object.entries(feat).map(([f, m]) => [f, finalize(m)]));
  out.rankPlayedRoundWin = finalize(rankUse);
  out.roundConsumption = Object.fromEntries(Object.entries(roundRank).map(([r, v]) => [r, { avgNormalRank: +(v.sum / Math.max(1, v.n)).toFixed(2), specialsPlayed: v.specials }]));
  return out;
}

function toCSV(games) {
  const head = ['seed', 'force', 'diff0', 'style0', 'diff1', 'style1', 'winner', 'score0', 'score1', 'rounds', 'maxSame0', 'maxSame1', 'aces4_0', 'aces4_1', 'ms0avg', 'ms1avg'];
  const rows = games.map((g) => [g.seed, g.force || '', g.sides[0].difficulty, g.sides[0].style, g.sides[1].difficulty, g.sides[1].style,
    g.winner === null ? 'draw' : g.winner, g.scores[0], g.scores[1], g.rounds.length,
    g.features[0].maxSame, g.features[1].maxSame, g.features[0].aces4, g.features[1].aces4,
    (g.times[0].reduce((a, b) => a + b, 0) / g.times[0].length).toFixed(2), (g.times[1].reduce((a, b) => a + b, 0) / g.times[1].length).toFixed(2)]);
  return [head, ...rows].map((r) => r.join(',')).join('\n');
}

module.exports = { playGame, summarize, toCSV, handFeatures, seededShuffle, forcedShuffle };
