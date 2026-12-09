'use strict';
/* Worker thread: runs AI decisions off the main event loop (see server/ai/pool.js). */
const { parentPort } = require('worker_threads');
const bot = require('./bot');

parentPort.on('message', ({ id, view, opts }) => {
  try {
    const out = bot.decide(view, opts);
    parentPort.postMessage({ id, out });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
