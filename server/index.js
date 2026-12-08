'use strict';
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const RoomManager = require('./game/RoomManager');
const { attach } = require('./socket');

function createServer({ shuffle, ttlMs } = {}) {
  const app = express();
  app.disable('x-powered-by');
  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 1e4, serveClient: true });
  const manager = new RoomManager({ shuffle, ttlMs: ttlMs || Number(process.env.ROOM_TTL_MS) || undefined });
  manager.startSweeper();
  attach(io, manager);

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.use('/shared', express.static(path.join(__dirname, '..', 'shared')));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const close = () => new Promise((resolve) => { manager.stop(); io.close(() => resolve()); });
  return { app, server, io, manager, close };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createServer();
  server.listen(port, '0.0.0.0', () => console.log(`Strategy Poker listening on http://localhost:${port}`));
}

module.exports = { createServer };
