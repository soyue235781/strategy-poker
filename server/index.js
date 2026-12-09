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

function createServer({ shuffle, ttlMs, store, verifyGoogle, forfeitGraceMs, botDelay, aiWorkers, aiJokerPeek } = {}) {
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
  const { matchmaker, stop, hooks } = attach(io, manager, { store, verifyGoogle: verifyGoogle || createGoogleVerifier(), forfeitGraceMs, botDelay, aiPool, aiJokerPeek: jokerPeek });

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.use(guestCookie); // anonymous Joker Challenge identity (HttpOnly cookie)
  // New anonymous identity (logout). Same-origin JSON POST only.
  app.post('/api/guest/rotate', (req, res, next) => (req.headers['content-type'] === 'application/json' ? next() : res.status(415).end()), rotateHandler);
  // Public config for the browser. The Google client ID is public by design; the Joker peek
  // percentage is shown to players before they start a Joker challenge.
  app.get('/api/config', (req, res) => res.json({ googleClientId: clientId(), statsPersistent: store.persistent, aiJokerPeek: jokerPeek }));
  app.use('/shared', express.static(path.join(__dirname, '..', 'shared')));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const ready = store.init();
  const close = () => new Promise((resolve) => {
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
    server.listen(port, '0.0.0.0', () => console.log(`Strategy Poker listening on http://localhost:${port}`));
  }).catch((err) => {
    console.error('[db] could not initialise the database:', err.message);
    process.exit(1);
  });
}

module.exports = { createServer };
