'use strict';
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const RoomManager = require('./game/RoomManager');
const { attach } = require('./socket');
const { createStore } = require('./accounts/store');
const { createGoogleVerifier, clientId } = require('./accounts/google');
const { AiPool } = require('./ai/pool');
const { clampRatio } = require('./ai/oracle');
const { guestCookie, rotateHandler } = require('./accounts/guest');
const { loadMatchConfig, publicMatchConfig } = require('./game/matchConfig');

function createServer({ shuffle, ttlMs, store, verifyGoogle, forfeitGraceMs, botDelay, aiWorkers, aiJokerPeek, matchConfig, matchTickMs } = {}) {
  const app = express();
  app.disable('x-powered-by');
  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 1e4, serveClient: true });
  const manager = new RoomManager({ shuffle, ttlMs: ttlMs || Number(process.env.ROOM_TTL_MS) || undefined });
  store = store || createStore();
  manager.startSweeper();
  const aiPool = new AiPool(aiWorkers === undefined ? {} : { size: aiWorkers });
  // Joker difficulty: share of the opponent hand it may see (server-only option, 0..100, default 100).
  const jokerPeek = clampRatio(aiJokerPeek !== undefined ? aiJokerPeek : process.env.AI_JOKER_PEEK ?? 100);
  // Matchmaking / ranked / turn-timer settings (server/game/matchConfig.js; env overrides; tests pass overrides).
  const mcfg = loadMatchConfig(process.env, matchConfig);
  const { matchmaker, stop, hooks } = attach(io, manager, { store, verifyGoogle: verifyGoogle || createGoogleVerifier(), forfeitGraceMs, botDelay, aiPool, aiJokerPeek: jokerPeek, matchConfig: mcfg, matchTickMs });

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.use(guestCookie); // anonymous Joker Challenge identity (HttpOnly cookie)
  // New anonymous identity (logout). Same-origin JSON POST only.
  app.post('/api/guest/rotate', (req, res, next) => (req.headers['content-type'] === 'application/json' ? next() : res.status(415).end()), rotateHandler);
  // Public config for the browser. The Google client ID is public by design; the Joker peek
  // percentage is shown to players before they start a Joker challenge.
  app.get('/api/config', (req, res) => res.json({ googleClientId: clientId(), statsPersistent: store.persistent, aiJokerPeek: jokerPeek, match: publicMatchConfig(mcfg) }));
  app.use('/shared', express.static(path.join(__dirname, '..', 'shared')));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  // Anything else: the Rivotal 404 page (HTML) instead of Express's bare text.
  app.use((req, res) => res.status(404).sendFile(path.join(__dirname, '..', 'public', '404.html')));

  const ready = store.init();
  // Joker Challenge counts: unfinished attempts left by an earlier server process are voided on
  // start AND every 10 minutes (before, an attempt younger than 10 min at a restart stayed
  // "pending" — counted as an attempt with no result — until the next restart).
  const staleSweep = setInterval(() => { store.voidStaleChallenges().catch((err) => console.error('[db] stale sweep', err.message)); }, 10 * 60 * 1000);
  staleSweep.unref();
  const close = () => new Promise((resolve) => {
    clearInterval(staleSweep);
    stop(); manager.stop(); aiPool.close();
    for (const code of [...manager.rooms.keys()]) manager.remove(code);
    io.close(() => resolve());
  }).then(() => store.close());
  return { app, server, io, manager, store, matchmaker, aiPool, hooks, ready, close };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server, store, ready } = createServer();
  ready.then(() => {
    if (!store.persistent) console.warn('[accounts] DATABASE_URL not set: logins and stats are kept in memory only.');
    server.listen(port, '0.0.0.0', () => console.log(`Rivotal listening on http://localhost:${port}`));
  }).catch((err) => {
    console.error('[db] could not initialise the database:', err.message);
    process.exit(1);
  });
}

module.exports = { createServer };
