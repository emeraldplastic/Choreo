// Choreo Gateway Server
// Hosts:
//   1. y-websocket sync provider for real-time CRDT collaboration
//   2. /api/run execution queue endpoint + /ws/exec stdout/stderr WebSocket streaming

import http from 'node:http';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { setupWSConnection } from 'y-websocket/bin/utils';
import { ExecutionQueue } from './executionQueue.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 3001;
const RUNNER_URL = process.env.RUNNER_URL || 'http://localhost:3002';

export const executionQueue = new ExecutionQueue({
  runnerUrl: RUNNER_URL,
  maxConcurrent: Number(process.env.MAX_CONCURRENT_JOBS) || 4,
  maxQueueSize: Number(process.env.MAX_QUEUE_SIZE) || 50,
});

function validateRunPayload(body) {
  const { language, code } = body || {};
  if (!language || typeof language !== 'string') {
    return 'Missing required field: "language"';
  }
  if (typeof code !== 'string') {
    return 'Missing or invalid field: "code" (must be a string)';
  }
  return null;
}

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
    version: '0.4.0',
    uptime: process.uptime(),
    runnerStatus,
    queue: executionQueue.getStats(),
  });
});

app.get('/api/queue', (_req, res) => {
  res.json(executionQueue.getStats());
});

app.get('/api/jobs/:jobId', (req, res) => {
  const job = executionQueue.getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  res.json(job);
});

// ── Execution Endpoint (Gateway Queue -> Runner Daemon) ──────
app.post('/api/run', async (req, res) => {
  const validationError = validateRunPayload(req.body);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  const { language, code, timeoutMs, stdin, roomId, requesterId, stream, async: isAsync } =
    req.body || {};

  let queued;
  try {
    queued = executionQueue.enqueue({
      language,
      code,
      timeoutMs,
      stdin,
      roomId: roomId || null,
      requesterId: requesterId || null,
    });
  } catch (err) {
    const statusCode = err?.statusCode || 500;
    return res.status(statusCode).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (stream || isAsync) {
    return res.status(202).json({
      jobId: queued.jobId,
      status: queued.status,
      queuePosition: queued.queuePosition,
      streamPath: '/ws/exec',
    });
  }

  try {
    const result = await queued.completion;
    res.json(result);
  } catch (err) {
    res.status(502).json({
      jobId: queued.jobId,
      error: 'Runner execution failed',
      details: err instanceof Error ? err.message : String(err),
    });
  }
});

// ── HTTP + Dual WebSocket Server ────────────────────────────
const server = http.createServer(app);
const yjsWss = new WebSocketServer({ noServer: true });
const execWss = new WebSocketServer({ noServer: true });

yjsWss.on('connection', (ws, req) => {
  setupWSConnection(ws, req);
});

function sendWsJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

execWss.on('connection', (ws) => {
  const activeSubscriptions = new Map();

  const subscribeToJob = (jobId) => {
    if (!jobId || activeSubscriptions.has(jobId)) return;
    const unsub = executionQueue.subscribe(jobId, (event) => {
      sendWsJson(ws, event);
    });
    if (!unsub) {
      sendWsJson(ws, {
        type: 'exec:error',
        jobId,
        error: `Unknown jobId: ${jobId}`,
      });
      return;
    }
    activeSubscriptions.set(jobId, unsub);
  };

  sendWsJson(ws, { type: 'exec:ready', version: '0.4.0' });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendWsJson(ws, { type: 'exec:error', error: 'Invalid JSON payload' });
      return;
    }

    if (msg.type === 'ping') {
      sendWsJson(ws, { type: 'pong', timestamp: Date.now() });
      return;
    }

    if (msg.type === 'subscribe') {
      subscribeToJob(msg.jobId);
      return;
    }

    if (msg.type === 'run') {
      const validationError = validateRunPayload(msg);
      if (validationError) {
        sendWsJson(ws, { type: 'exec:error', error: validationError });
        return;
      }
      try {
        const queued = executionQueue.enqueue({
          language: msg.language,
          code: msg.code,
          timeoutMs: msg.timeoutMs,
          stdin: msg.stdin,
          roomId: msg.roomId || null,
          requesterId: msg.requesterId || null,
        });
        subscribeToJob(queued.jobId);
      } catch (err) {
        sendWsJson(ws, {
          type: 'exec:error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  ws.on('close', () => {
    for (const unsub of activeSubscriptions.values()) {
      unsub();
    }
    activeSubscriptions.clear();
  });
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/ws/exec') {
    execWss.handleUpgrade(req, socket, head, (ws) => {
      execWss.emit('connection', ws, req);
    });
    return;
  }

  yjsWss.handleUpgrade(req, socket, head, (ws) => {
    yjsWss.emit('connection', ws, req);
  });
});

server.listen(PORT, () => {
  console.log(`[choreo] gateway + y-websocket on http://localhost:${PORT}`);
  console.log(`[choreo] WebSocket sync ready on ws://localhost:${PORT}`);
  console.log(`[choreo] WebSocket execution stream ready on ws://localhost:${PORT}/ws/exec`);
  console.log(`[choreo] execution runner proxy configured -> ${RUNNER_URL}`);
});
