'use strict';
/*
 * AI computation pool for the live server.
 *
 *  - Decisions run in worker threads, so a long search never blocks other players' sockets.
 *  - At most `size` decisions run at once (AI_WORKERS, default 1 — Render's small instances);
 *    others wait in a queue of at most `maxQueue`.
 *  - Every decision carries its own time budget (difficulty budgetMs). If a worker still has not
 *    answered after `hardTimeoutMs`, it is replaced and a cheap fallback decision ('normal'
 *    level, computed inline in ~1 ms) is used instead, so the game always continues.
 *  - Queued jobs whose game ended / room closed are dropped before they start (isCancelled).
 *  - size 0 = run inline (no threads), used by the simulator-style tests.
 */
const path = require('path');
const { Worker } = require('worker_threads');
const bot = require('./bot');

class AiPool {
  constructor({ size = Number(process.env.AI_WORKERS ?? 1), maxQueue = 64, hardTimeoutMs = 2500 } = {}) {
    this.size = Math.max(0, size | 0);
    this.maxQueue = maxQueue;
    this.hardTimeoutMs = hardTimeoutMs;
    this.workers = [];
    this.queue = [];
    this.seq = 0;
    this.closed = false;
    this.stats = { done: 0, fallback: 0, cancelled: 0, maxMs: 0, totalMs: 0 };
    for (let i = 0; i < this.size; i++) this.workers.push(this._spawn());
  }

  _spawn() {
    const w = new Worker(path.join(__dirname, 'worker.js'));
    w.unref();
    const slot = { w, job: null, timer: null };
    w.on('message', (msg) => {
      const job = slot.job;
      if (!job || msg.id !== job.id) return;
      clearTimeout(slot.timer);
      slot.job = null;
      if (msg.error) this._fallback(job, msg.error); else this._finish(job, msg.out);
      this._next();
    });
    w.on('error', (err) => {
      const job = slot.job; slot.job = null; clearTimeout(slot.timer);
      if (job) this._fallback(job, err.message);
      this._replace(slot);
    });
    return slot;
  }

  _replace(slot) {
    const i = this.workers.indexOf(slot);
    try { slot.w.terminate(); } catch (e) { /* already gone */ }
    if (!this.closed && i >= 0) this.workers[i] = this._spawn();
    this._next();
  }

  _finish(job, out) {
    const ms = Date.now() - job.t0;
    this.stats.done++; this.stats.totalMs += ms; this.stats.maxMs = Math.max(this.stats.maxMs, ms);
    job.resolve(out);
  }

  _fallback(job, reason) {
    this.stats.fallback++;
    try {
      const out = bot.decide(job.view, { difficulty: 'normal', style: job.opts.style });
      out.meta = Object.assign({}, out.meta, { fallback: reason });
      job.resolve(out);
    } catch (err) { job.resolve(null); }
  }

  _next() {
    if (this.closed) return;
    for (const slot of this.workers) {
      if (slot.job) continue;
      let job;
      while ((job = this.queue.shift())) {
        if (job.isCancelled && job.isCancelled()) { this.stats.cancelled++; job.resolve(null); continue; }
        break;
      }
      if (!job) return;
      slot.job = job;
      slot.timer = setTimeout(() => { // worker stuck: replace it and continue with a fallback
        if (slot.job !== job) return;
        slot.job = null;
        this._fallback(job, 'timeout');
        this._replace(slot);
      }, this.hardTimeoutMs);
      slot.w.postMessage({ id: job.id, view: job.view, opts: job.opts });
    }
  }

  /**
   * @param {object} view Game.viewFor(seat)
   * @param {object} opts { difficulty, style, oracle, budgetMs } (plain data)
   * @param {() => boolean} isCancelled
   * @returns {Promise<object|null>} decision or null when cancelled
   */
  decide(view, opts, isCancelled) {
    return new Promise((resolve) => {
      const job = { id: ++this.seq, view, opts, isCancelled, resolve, t0: Date.now() };
      if (this.size === 0 || this.closed) {
        if (isCancelled && isCancelled()) { resolve(null); return; }
        try { this._finish(job, bot.decide(view, opts)); } catch (err) { this._fallback(job, err.message); }
        return;
      }
      if (this.queue.length >= this.maxQueue) { this._fallback(job, 'queue-full'); return; }
      this.queue.push(job);
      this._next();
    });
  }

  close() {
    this.closed = true;
    this.queue.splice(0).forEach((j) => j.resolve(null));
    for (const slot of this.workers) { clearTimeout(slot.timer); if (slot.job) slot.job.resolve(null); slot.w.terminate(); }
    this.workers = [];
  }
}

module.exports = { AiPool };
