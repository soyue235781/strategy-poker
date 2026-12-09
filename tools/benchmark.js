#!/usr/bin/env node
'use strict';
/*
 * Runs a fixed set of matchups with the simulator and prints a win-rate table.
 *   node tools/benchmark.js [--games 100] [--jobs 4] [--seed 1] [--set levels|styles|peek|legacy|all] [--out results/bench.json]
 * Every matchup uses seat-swapped pairs of identical deals.
 */
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { specs } = require('./simulate');
const { summarize } = require('./simlib');
const { STYLE_KEYS } = require('../server/ai/engine/config');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const games = +opt('--games', 100); const jobs = +opt('--jobs', 4); const seed = +opt('--seed', 1);
const set = opt('--set', 'levels'); const out = opt('--out', null);

const SETS = {
  legacy: [['hard', 'legacy-hard'], ['normal', 'legacy-normal'], ['easy', 'legacy-easy'], ['master', 'legacy-hard']],
  levels: [['normal', 'easy'], ['hard', 'normal'], ['master', 'hard'], ['joker', 'master'], ['hard', 'easy'], ['master', 'normal']],
  peek: [0, 25, 50, 75, 100].map((p) => ['joker', 'master', { peek: p }]),
  styles: STYLE_KEYS.flatMap((a) => STYLE_KEYS.filter((b) => b > a).map((b) => ['master', 'master', { styleA: a, styleB: b }])),
};
const list = set === 'all' ? [...SETS.legacy, ...SETS.levels, ...SETS.peek] : SETS[set];

function run(o) {
  const all = specs(o);
  const chunks = Array.from({ length: jobs }, () => []);
  all.forEach((s, i) => chunks[i % jobs].push(s));
  return Promise.all(chunks.filter((c) => c.length).map((chunk) => new Promise((res, rej) => {
    const w = new Worker(path.join(__dirname, 'simulate.js'), { workerData: { chunk, o } });
    w.once('message', res); w.once('error', rej);
  }))).then((p) => p.flat());
}

(async () => {
  const results = [];
  for (const [a, b, extra = {}] of list) {
    const o = { games, a, b, styleA: 'adaptive', styleB: 'adaptive', peek: 100, seed, swap: true, force: null, budget: null, verbose: false, ...extra };
    const t0 = Date.now();
    const g = await run(o);
    const s = summarize(g, (seat, rec) => rec.sides[seat].side);
    const A = s.sides.A; const B = s.sides.B;
    const name = `${a}${extra.styleA ? '/' + extra.styleA : ''} vs ${b}${extra.styleB ? '/' + extra.styleB : ''}${extra.peek !== undefined ? ` (peek ${extra.peek}%)` : ''}`;
    console.log(`${name.padEnd(44)} n=${String(A.n).padStart(4)}  A win ${A.win.toFixed(3)} draw ${A.draw.toFixed(3)} loss ${A.loss.toFixed(3)}  | ms A ${A.msAvg}/${A.msMax} B ${B.msAvg}/${B.msMax}  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    results.push({ name, a, b, ...extra, summary: s });
  }
  if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, JSON.stringify(results, null, 1)); console.log('saved', out); }
})();
