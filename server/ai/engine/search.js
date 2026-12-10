'use strict';
/*
 * Decision search shared by every difficulty.
 *
 * Submission (after bans are revealed)
 *   1. Sample N hidden worlds (opponent hand + future community order + opponent behaviour type
 *      drawn from the inferred posterior). Each world predicts the opponent's pair THIS round
 *      with that type's policy — not always its strongest pair.
 *   2. Score every candidate pair by the WHOLE-GAME win probability:
 *        outcome this round → new score difference → gameWin(diff, my future round chances),
 *      where future chances come from the dynamic hand value of the cards I would keep versus
 *      the opponent's remaining hand in that world. Winning now with Joker+Mirror is therefore
 *      weighed against what those cards would win later, and throwing a round with the weakest
 *      pair (strategic concession) wins out when the round is unlikely or too expensive to win.
 *   3. (hard+) Re-score the best few candidates with rollouts: play the following rounds in each
 *      sampled world (bans + submissions for both sides by the shared policy). Hard looks one
 *      round ahead, master/joker to the end; in the last rounds every candidate is rolled out.
 *   4. Style weights and tie handling pick the final candidate.
 *
 * Ban (before submissions): for each of the 4 possible bans, predict the opponent's pair in every
 * world given the community it would have left, and my own response to each possible opponent
 * ban (weighted by the inferred ban behaviour); keep the ban with the best whole-game value.
 */
const { Evaluator, pct, isSpecial } = require('./core');
const { HandTable, roundProbs, gameWin, decided } = require('./value');
const { usable, sampleWorld, futureTriples } = require('./knowledge');
const { TYPES, policyPick, typePosterior, banSmartness, predictOppBan, bestOf } = require('./opponent');
const { resolveStyle } = require('./config');

const ME_TYPE = TYPES[1]; // balanced, used for my own later moves in rollouts
const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const sign = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
const final = (d) => (d > 0 ? 1 : d < 0 ? 0 : 0.5);
const bits = (i, j) => (1 << i) | (1 << j);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0.5);

function pickIndex(weights, rng) {
  let r = rng(); for (let i = 0; i < weights.length; i++) { r -= weights[i]; if (r <= 0) return i; }
  return weights.length - 1;
}

/** Shared per-decision context: evaluator, my hand table, posterior and sampled worlds. */
function context(k, cfg, rng, deadline, nSamples, sharp) {
  const ev = new Evaluator();
  const triples = futureTriples(k, cfg.T, rng);
  const myTable = new HandTable(k.myHand, triples, ev);
  let post = cfg.kind === 'basic' ? [1, 0, 0, 0] : typePosterior(k, rng, sharp);
  if (cfg.fixedType !== undefined) post = TYPES.map((_, i) => (i === cfg.fixedType ? 1 : 0)); // experiments
  const oppTriples = triples.slice(0, cfg.Topp);
  const worlds = [];
  for (let s = 0; s < nSamples; s++) {
    if (worlds.length >= 4 && clock() > deadline) break;
    const w = sampleWorld(k, rng);
    w.type = TYPES[pickIndex(post, rng)];
    w.table = new HandTable(w.oppHand, oppTriples, ev);
    worlds.push(w);
  }
  return { ev, myTable, post, worlds };
}

/** Opponent's predicted pair this round in world w with usable community comm3. */
function predictOpp(k, w, comm3, ev, rng) {
  const p = policyPick(w.table, 0, comm3, ev, k.roundsAfter, -k.d, w.type, 0.04, rng);
  const mask = bits(p.i, p.j);
  return { v: p.v, mask, oppAvg: k.roundsAfter ? mean(w.table.future(mask, k.roundsAfter)) : 0.5 };
}

function valueAfter(k, v, myQs, o, kappa) {
  const d2 = k.d + sign(v - o.v);
  if (decided(d2, k.roundsAfter)) return final(d2);
  return gameWin(d2, roundProbs(myQs, o.oppAvg, kappa));
}

/** Best ban for `self` in a fully-known rollout world: hurt the other side's best pair most. */
function rolloutBan(otherHand, comm, ev) {
  let bi = 0; let bv = Infinity;
  comm.forEach((c, i) => { const v = bestOf(otherHand, usable(comm, c), ev); if (v < bv) { bv = v; bi = i; } });
  return comm[bi];
}
const remaining = (hand, mask) => hand.filter((_, i) => !((mask >> i) & 1));

/** Play on from a candidate in one sampled world; returns 1 / 0.5 / 0 or a leaf estimate. */
function rollout(k, cand, w, depth, ctx, kappa, rng) {
  const { ev, myTable } = ctx;
  let d = k.d + sign(cand.v - w.pred.v);
  let left = k.roundsAfter;
  if (decided(d, left)) return final(d);
  let myMask = cand.mask; let oppMask = w.pred.mask;
  for (let r = 0; r < depth && left > 0 && r < w.future.length; r++) {
    const comm = w.future[r];
    left -= 1;
    const myBan = rolloutBan(remaining(w.table.hand, oppMask), comm, ev);
    const oppBan = rolloutBan(remaining(myTable.hand, myMask), comm, ev);
    const meType = ctx.rollMeType !== undefined ? TYPES[ctx.rollMeType] : ME_TYPE;
    const me = policyPick(myTable, myMask, usable(comm, oppBan), ev, left, d, meType, 0.02, rng);
    const op = policyPick(w.table, oppMask, usable(comm, myBan), ev, left, -d, w.type, 0.04, rng);
    if (!me || !op) break;
    d += sign(me.v - op.v);
    myMask |= bits(me.i, me.j); oppMask |= bits(op.i, op.j);
    if (decided(d, left)) return final(d);
  }
  if (left === 0) return final(d);
  const oppAvg = mean(w.table.future(oppMask, left));
  return gameWin(d, roundProbs(myTable.future(myMask, left), oppAvg, kappa));
}

function softPick(list, key, temp, rng) {
  if (!temp) return list[0];
  const top = list[0][key];
  const ws = list.map((c) => Math.exp((c[key] - top) / temp));
  const s = ws.reduce((a, b) => a + b, 0);
  return list[pickIndex(ws.map((x) => x / s), rng)];
}

/**
 * Developer diagnostics for one submission (item: "why did the AI play a high card?").
 * Category = packed value / 16^5 (0 high card … 10 five of a kind).
 */
const catOf = (v) => Math.floor(v / 1048576);
function diagnose(k, cands, chosen, mustWin, timedOut) {
  const strongest = cands.reduce((a, b) => (b.v > a.v ? b : a));
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const sum = (c) => ({ cat: catOf(c.v), win: r3(c.win), U: r3(c.U), score: r3(c.score), fut: r3(c.fut), rolls: c.rolls, specials: c.specials });
  let reason = 'best-value';
  if (catOf(chosen.v) === catOf(strongest.v)) reason = chosen === strongest ? 'strongest' : 'same-category-cheaper';
  else if (strongest.win < 0.15) reason = 'round-unwinnable';
  else if (mustWin) reason = 'must-win-but-lower';
  else if (chosen.win + 0.15 < strongest.win) reason = 'conserve-resources';
  return {
    round: k.round, d: k.d, roundsAfter: k.roundsAfter, mustWin, timedOut,
    hand: k.myHand.length, specialsInHand: k.myHand.filter(isSpecial).length, peek: k.oppKnown.length,
    chosen: sum(chosen), strongest: sum(strongest), reason,
  };
}

// ------------------------------------------------------------------------------------------
function decideSubmit(k, cfg, style, rng, deadline) {
  const hand = k.myHand;
  if (hand.length <= 2) return { pair: [0, 1], meta: { forced: true } };
  const myComm = usable(k.comm, k.oppBan);
  const oppComm = usable(k.comm, k.myBan);

  if (cfg.kind === 'easy') {
    const ev = new Evaluator();
    let best = null; let bv = -1;
    for (let i = 0; i < hand.length; i++) for (let j = i + 1; j < hand.length; j++) {
      const v = ev.pair(hand[i], hand[j], myComm); if (v > bv) { bv = v; best = [i, j]; }
    }
    if (rng() < cfg.bestChance) return { pair: best, meta: { style: 'easy' } };
    const i = Math.floor(rng() * hand.length); let j = Math.floor(rng() * (hand.length - 1)); if (j >= i) j++;
    return { pair: [Math.min(i, j), Math.max(i, j)], meta: { style: 'easy' } };
  }

  // posterior first (adaptive style depends on it), then style weights
  const pre = cfg.kind === 'basic' ? null : typePosterior(k, rng, 1);
  const st = cfg.kind === 'basic' ? { key: style, w: { nowBonus: 0, kappaMul: 1, specialKeep: 0, tieBand: 0, sampleMul: 1, sharp: 1, temp: 0 } } : resolveStyle(style, k, pre);
  const W = st.w;
  const kappa = (cfg.kappa || 1) * W.kappaMul;
  const ctx = context(k, cfg, rng, deadline, Math.max(2, Math.round(cfg.samples * W.sampleMul)), W.sharp);
  const { ev, myTable, worlds } = ctx;
  ctx.rollMeType = cfg.rollMeType;
  worlds.forEach((w) => { w.pred = predictOpp(k, w, oppComm, ev, rng); });

  const mustWin = k.d - 1 < -k.roundsAfter;
  const cands = myTable.pairs.map((p) => {
    const v = ev.pair(hand[p.i], hand[p.j], myComm);
    const mask = bits(p.i, p.j);
    const qs = myTable.future(mask, k.roundsAfter);
    let fut = 0; for (const q of qs) fut += q;
    let win = 0; let U = 0;
    for (const w of worlds) {
      win += v > w.pred.v ? 1 : v === w.pred.v ? 0.5 : 0;
      if (cfg.kind === 'full') U += valueAfter(k, v, qs, w.pred, kappa);
    }
    win /= worlds.length; U /= worlds.length;
    const specials = (isSpecial(hand[p.i]) ? 1 : 0) + (isSpecial(hand[p.j]) ? 1 : 0);
    return { i: p.i, j: p.j, v, mask, fut, win, U, specials, score: 0, rolls: 0 };
  });
  const maxFut = Math.max(...cands.map((c) => c.fut));

  for (const c of cands) {
    if (cfg.kind === 'basic') {
      const lam = mustWin || k.roundsAfter === 0 ? 0 : cfg.lambda;
      c.score = c.win - lam * (maxFut - c.fut) + (cfg.noise ? cfg.noise * (rng() - 0.5) : 0);
    } else {
      c.score = c.U + W.nowBonus * c.win - (k.roundsAfter >= 2 ? W.specialKeep * c.specials : 0);
    }
  }
  cands.sort((a, b) => b.score - a.score);

  // rollout refinement
  let timedOut = false; let rollsDone = 0;
  if (cfg.kind === 'full' && cfg.rollK && k.roundsAfter > 0) {
    const endgame = k.roundsAfter <= cfg.endgame;
    const set = endgame ? cands.slice() : cands.slice(0, cfg.rollK);
    if (!endgame) {
      // keep options of a different kind in the race: the strongest pair now and the cheapest pair
      const strongest = cands.reduce((a, b) => (b.v > a.v ? b : a));
      const cheapest = cands.reduce((a, b) => (b.fut > a.fut ? b : a));
      for (const x of [strongest, cheapest]) if (!set.includes(x)) set.push(x);
    }
    const M = endgame ? cfg.endM : cfg.rollM;
    const depth = cfg.depth;
    outer: for (let m = 0; m < M; m++) {
      for (const c of set) {
        if (clock() > deadline) { timedOut = true; break outer; }
        const w = worlds[m % worlds.length]; // same worlds for every candidate (common random numbers)
        c.rollSum = (c.rollSum || 0) + rollout(k, c, w, depth, ctx, kappa, rng);
        c.rolls += 1;
      }
    }
    const K0 = cfg.rollPrior !== undefined ? cfg.rollPrior : 4; // weight of the analytic estimate vs rollouts
    for (const c of set) {
      if (!c.rolls) continue;
      rollsDone += c.rolls;
      const blended = (c.rollSum + K0 * c.U) / (c.rolls + K0);
      c.score = blended + W.nowBonus * c.win - (k.roundsAfter >= 2 ? W.specialKeep * c.specials : 0);
    }
    cands.sort((a, b) => b.score - a.score);
  }

  // style / tie handling
  let chosen = cands[0];
  const band = W.tieBand || 0;
  // Game judged lost whatever I play: do not throw the round at random — play for the round
  // (highest chance to win it, then the strongest hand), the opponent may still slip.
  const val = (c) => (c.rolls ? c.rollSum / c.rolls : c.U);
  const hopeless = cfg.kind === 'full' && cands.every((c) => c.U < 0.005 && val(c) < 0.005);
  if (hopeless) {
    chosen = cands.reduce((a, b) => (b.win > a.win + 1e-9 || (Math.abs(b.win - a.win) <= 1e-9 && b.v > a.v) ? b : a));
  } else if (band) {
    const near = cands.filter((c) => c.score >= cands[0].score - band);
    if (W.randomTie) chosen = softPick(near, 'score', W.temp || 0.03, rng);
    else chosen = near.reduce((a, b) => (b.fut > a.fut ? b : a)); // pragmatic: spend least
  } else if (cfg.temp) {
    // mixed strategy among (near-)equal options only, so the AI is not fully predictable
    chosen = softPick(cands.filter((c) => c.score >= cands[0].score - (cfg.tempBand || 0.02)), 'score', cfg.temp, rng);
  }
  const maxWin = Math.max(...cands.map((c) => c.win));
  return {
    pair: [chosen.i, chosen.j],
    meta: {
      diag: Object.assign(diagnose(k, cands, chosen, mustWin, timedOut), hopeless ? { hopeless: true } : {}),
      style: st.key,
      win: chosen.win,
      maxWin,
      concede: chosen.win < 0.35 && maxWin >= 0.6,
      specials: chosen.specials,
      rollouts: rollsDone,
      worlds: worlds.length,
      timedOut,
      posterior: ctx.post,
    },
  };
}

// ------------------------------------------------------------------------------------------
function decideBan(k, cfg, style, rng, deadline) {
  const comm = k.comm;
  if (cfg.kind === 'easy') {
    if (rng() < cfg.banSmartChance) {
      // naive: ban the highest card
      let bi = 0; comm.forEach((c, i) => { if ((c >> 2) > (comm[bi] >> 2)) bi = i; });
      return { ban: comm[bi], meta: { style: 'easy' } };
    }
    return { ban: comm[Math.floor(rng() * comm.length)], meta: { style: 'easy' } };
  }
  const pre = cfg.kind === 'basic' ? null : typePosterior(k, rng, 1);
  const st = cfg.kind === 'basic' ? { key: style, w: { banCap: 0, sampleMul: 1, sharp: 1, kappaMul: 1 } } : resolveStyle(style, k, pre);
  const W = st.w;
  const kappa = (cfg.kappa || 1) * (W.kappaMul || 1);
  const ctx = context(k, cfg, rng, deadline, Math.max(2, Math.round(cfg.banSamples * (W.sampleMul || 1))), W.sharp || 1);
  const { ev, myTable, worlds } = ctx;

  if (cfg.kind === 'basic' || cfg.banMode === 'basic') {
    // limited: assume the opponent plays its best; ban what lowers it most on average
    const scores = comm.map((b) => mean(worlds.map((w) => pct(bestOf(w.oppHand, usable(comm, b), ev)))));
    let bi = 0; scores.forEach((s, i) => { if (s + cfg.noise * (rng() - 0.5) < scores[bi]) bi = i; });
    return { ban: comm[bi], meta: { style: st.key } };
  }

  const smart = banSmartness(k);
  const pX = predictOppBan(k, ev, smart);
  // my response to each possible opponent ban
  const resp = comm.map((x) => {
    const p = policyPick(myTable, 0, usable(comm, x), ev, k.roundsAfter, k.d, ME_TYPE, 0, rng);
    const mask = bits(p.i, p.j);
    return { v: p.v, qs: myTable.future(mask, k.roundsAfter) };
  });
  const scored = comm.map((b, bi) => {
    const oppComm = usable(comm, b);
    let val = 0; let cap = 0;
    for (const w of worlds) {
      const o = predictOpp(k, w, oppComm, ev, rng);
      for (let x = 0; x < comm.length; x++) if (pX[x]) val += pX[x] * valueAfter(k, resp[x].v, resp[x].qs, o, kappa);
      if (W.banCap) cap += pct(bestOf(w.oppHand, oppComm, ev));
    }
    val /= worlds.length; cap /= worlds.length;
    return { bi, score: val - (W.banCap || 0) * cap };
  }).sort((a, b) => b.score - a.score);
  let chosen = scored[0];
  if (W.randomTie) chosen = softPick(scored.filter((s) => s.score >= scored[0].score - (W.tieBand || 0.05)), 'score', W.temp || 0.03, rng);
  else {
    // Bans whose game value is (near-)equal — typically when every ban leaves the game lost or
    // won anyway — must not be picked at random: take the one that hurts the opponent most,
    // i.e. lowest best hand it can still make, then lowest best hand WITHOUT Joker/Mirror
    // (forces it to spend them). Previously a random pick could even hand it a full house.
    const near = scored.filter((s) => s.score >= scored[0].score - (cfg.tempBand || 1e-9));
    if (near.length > 1) {
      for (const s of near) {
        const oppComm = usable(comm, comm[s.bi]);
        let cap = 0; let capN = 0;
        for (const w of worlds) {
          cap += pct(bestOf(w.oppHand, oppComm, ev));
          capN += pct(bestOf(w.oppHand.filter((x) => !isSpecial(x)), oppComm, ev));
        }
        s.damage = [cap / worlds.length, capN / worlds.length];
      }
      chosen = near.reduce((a, b) => (b.damage[0] < a.damage[0] - 1e-12 || (Math.abs(b.damage[0] - a.damage[0]) <= 1e-12 && b.damage[1] < a.damage[1]) ? b : a));
    }
  }
  return { ban: comm[chosen.bi], meta: { style: st.key, smart, worlds: worlds.length, banScores: scored.map((s) => ({ card: comm[s.bi], score: Math.round(s.score * 1000) / 1000 })) } };
}

module.exports = { decideSubmit, decideBan };
