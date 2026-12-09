#!/usr/bin/env node
'use strict';
/*
 * AI auto-battle simulator (developer tool — runs locally, never on the game server).
 *
 *   node tools/simulate.js --games 200 --a master --b hard
 *   node tools/simulate.js --games 100 --a hard --b legacy-hard --style-a adaptive --jobs 4
 *   node tools/simulate.js --games 50 --a joker --b master --peek 50 --out results/joker50.json
 *   node tools/simulate.js --games 40 --a master --b master --force aces4      (forced-hand dev test)
 *
 * Options
 *   --games N        number of deals (default 50). With --swap (default) each deal is played twice
 *                    with the seats swapped, so 2N games are played.
 *   --a / --b        difficulty: easy | normal | hard | master | joker | legacy-easy | legacy-normal | legacy-hard
 *   --style-a/-b     aggressive | defensive | pragmatic | analytic | chaotic | adaptive | random (default adaptive)
 *   --peek P         Joker's view of the opponent hand in % (0..100, default 100)
 *   --seed S         base random seed (default 1). Same seed + options → same games.
 *   --no-swap        do not replay each deal with swapped seats
 *   --force KIND     give seat 0 of every deal: quads | aces4 | trips (reported separately)
 *   --budget MS      per-decision time limit like the live server (default: none → reproducible)
 *   --jobs J         worker threads (default 1)
 *   --out FILE       save results: .json (summary + games) or .csv (one row per game)
 *   --verbose        print every round
 *   --cfg-a/--cfg-b  JSON engine-parameter override for one side (tuning experiments)
 */
const path = require('path');
const fs = require('fs');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { playGame, summarize, toCSV } = require('./simlib');
const { STYLE_KEYS } = require('../server/ai/engine/config');

function parseArgs(argv) {
  const o = { games: 50, a: 'master', b: 'hard', styleA: 'adaptive', styleB: 'adaptive', peek: 100, seed: 1, swap: true, force: null, budget: Infinity, jobs: 1, out: null, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]; const v = argv[i + 1];
    switch (k) {
      case '--games': o.games = +v; i++; break;
      case '--a': o.a = v; i++; break;
      case '--b': o.b = v; i++; break;
      case '--style-a': o.styleA = v; i++; break;
      case '--style-b': o.styleB = v; i++; break;
      case '--peek': o.peek = +v; i++; break;
      case '--seed': o.seed = +v; i++; break;
      case '--no-swap': o.swap = false; break;
      case '--force': o.force = v; i++; break;
      case '--budget': o.budget = +v; i++; break;
      case '--jobs': o.jobs = Math.max(1, +v); i++; break;
      case '--out': o.out = v; i++; break;
      case '--verbose': o.verbose = true; break;
      case '--cfg-a': o.cfgA = JSON.parse(v); i++; break; // engine parameter experiments, e.g. '{"rollK":0}'
      case '--cfg-b': o.cfgB = JSON.parse(v); i++; break;
      default: throw new Error(`unknown option ${k}`);
    }
  }
  return o;
}

/** Game specs: deal index → one or two games (seat swap). Side A / B recorded per seat. */
function specs(o) {
  const out = [];
  for (let g = 0; g < o.games; g++) {
    const seed = o.seed * 100003 + g;
    const pick = (st, salt) => (st === 'random' ? STYLE_KEYS[(seed * 31 + salt) % STYLE_KEYS.length] : st);
    const A = { side: 'A', difficulty: o.a, style: pick(o.styleA, 1), cfg: o.cfgA || null };
    const B = { side: 'B', difficulty: o.b, style: pick(o.styleB, 2), cfg: o.cfgB || null };
    out.push({ seed, sides: [A, B] });
    if (o.swap) out.push({ seed, sides: [B, A] });
  }
  return out;
}

function runSpecs(list, o, log) {
  return list.map((sp, i) => {
    const rec = playGame({ seed: sp.seed, sides: sp.sides, peek: o.peek, force: o.force, budgetMs: o.budget, verbose: o.verbose, log });
    if (o.verbose) log(`game ${i + 1}: seat0=${sp.sides[0].side}(${sp.sides[0].difficulty}/${sp.sides[0].style}) winner=${rec.winner} ${rec.scores.join('-')}`);
    return rec;
  });
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const list = specs(o);
  const t0 = Date.now();
  let games;
  if (o.jobs <= 1) games = runSpecs(list, o, console.log);
  else {
    const chunks = Array.from({ length: o.jobs }, () => []);
    list.forEach((s, i) => chunks[i % o.jobs].push(s));
    const parts = await Promise.all(chunks.filter((c) => c.length).map((chunk) => new Promise((res, rej) => {
      const w = new Worker(__filename, { workerData: { chunk, o } });
      w.once('message', res); w.once('error', rej);
    })));
    games = parts.flat();
  }
  const secs = (Date.now() - t0) / 1000;
  const summary = summarize(games, (seat, g) => g.sides[seat].side);
  summary.config = { ...o, budget: Number.isFinite(o.budget) ? o.budget : null, seconds: secs };
  const A = summary.sides.A; const B = summary.sides.B;
  console.log(`\n${games.length} games in ${secs.toFixed(1)}s  (A=${o.a}/${o.styleA}  B=${o.b}/${o.styleB}${o.force ? `  force=${o.force}` : ''})`);
  console.log(`A win ${A.win}  draw ${A.draw}  loss ${A.loss}   | avg rounds ${summary.avgRounds}`);
  for (const [k, s] of Object.entries(summary.sides)) {
    console.log(`${k}: ms avg ${s.msAvg} max ${s.msMax} | joker avg round ${s.jokerAvgRound} mirror ${s.mirrorAvgRound} together ${s.jokerMirrorTogether} | concede ${s.concedeRate} | held specials at end ${s.endedHoldingSpecials}`);
  }
  if (o.out) {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    fs.writeFileSync(o.out, o.out.endsWith('.csv') ? toCSV(games) : JSON.stringify({ summary, games }, null, 1));
    console.log(`saved ${o.out}`);
  }
  return summary;
}

if (isMainThread) {
  if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
} else {
  const { chunk, o } = workerData;
  parentPort.postMessage(runSpecs(chunk, { ...o, budget: o.budget === null ? Infinity : o.budget }, () => {}));
}

module.exports = { parseArgs, specs, runSpecs, main };
