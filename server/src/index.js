// Choreo Gateway Server
// Hosts:
//   1. y-websocket sync provider for real-time CRDT collaboration
//   2. /api/run execution endpoint (routes to runner daemon)

import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { setupWSConnection } from 'y-websocket/bin/utils';

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
const RUNNER_URL = process.env.RUNNER_URL || 'http://localhost:3002';

// ── REST endpoints ──────────────────────────────────────────
app.get('/api/status', async (_req, res) => {
  let runnerStatus = 'unknown';
  try {
    const resp = await fetch(`${RUNNER_URL}/health`);
    if (resp.ok) runnerStatus = 'connected';
  } catch {
    runnerStatus = 'unreachable';
  }

  res.json({
    service: 'choreo-gateway',
    status: 'ok',
    version: '0.3.0',
    uptime: process.uptime(),
    runnerStatus,
  });
});

// ── Execution Endpoint (Gateway -> Runner Daemon) ────────────
app.post('/api/run', async (req, res) => {
  const { language, code, timeoutMs, stdin } = req.body || {};

  try {
    const runnerRes = await fetch(`${RUNNER_URL}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language, code, timeoutMs, stdin }),
    });

    const data = await runnerRes.json();
    res.status(runnerRes.status).json(data);
  } catch (err) {
    res.status(502).json({
      error: 'Runner service unreachable',
      details: err instanceof Error ? err.message : String(err),
      fallbackAvailable: false,
    });
  }
});

// ── HTTP + WebSocket server ─────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  // y-websocket utility handles Yjs protocol, awareness, and
  // room-based document routing based on the URL path.
  setupWSConnection(ws, req);
});

server.listen(PORT, () => {
  console.log(`[choreo] gateway + y-websocket on http://localhost:${PORT}`);
  console.log(`[choreo] WebSocket sync ready on ws://localhost:${PORT}`);
  console.log(`[choreo] execution runner proxy configured -> ${RUNNER_URL}`);
});
