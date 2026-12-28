// Choreo Gateway Server
// Hosts:
//   1. y-websocket sync provider for real-time CRDT collaboration
//   2. /api/run execution queue endpoint + /ws/exec room-wide stdout/stderr WebSocket broadcasting
//   3. /ws/pty bidirectional interactive PTY WebSocket bridge to the runner daemon

import http from 'node:http';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { setupWSConnection } from 'y-websocket/bin/utils';
import { ExecutionQueue } from './executionQueue.js';
import { PtyBridge } from './ptyBridge.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 3001;
const RUNNER_URL = process.env.RUNNER_URL || 'http://localhost:3002';

export const executionQueue = new ExecutionQueue({
  runnerUrl: RUNNER_URL,
  maxConcurrent: Number(process.env.MAX_CONCURRENT_JOBS) || 4,
  maxQueueSize: Number(process.env.MAX_QUEUE_SIZE) || 50,
});

export const ptyBridge = new PtyBridge({
  runnerUrl: RUNNER_URL,
  createSocket: (url) => new WebSocket(url),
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
    version: '0.6.0',
    uptime: process.uptime(),
    runnerStatus,
    queue: executionQueue.getStats(),
    pty: ptyBridge.getStats(),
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

app.get('/api/pty/sessions', (_req, res) => {
  res.json({ sessions: ptyBridge.listSessions() });
});

// ── Execution Endpoint (Gateway Queue -> Runner Daemon) ──────
app.post('/api/run', async (req, res) => {
  const validationError = validateRunPayload(req.body);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  const {
    language,
    code,
    timeoutMs,
    stdin,
    roomId,
    requesterId,
    requesterName,
    requesterColor,
    stream,
    async: isAsync,
  } = req.body || {};

  let queued;
  try {
    queued = executionQueue.enqueue({
      language,
      code,
      timeoutMs,
      stdin,
      roomId: roomId || null,
      requesterId: requesterId || null,
      requesterName: requesterName || null,
      requesterColor: requesterColor || null,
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
      roomId: roomId || null,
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

// ── HTTP + Triple WebSocket Server (Yjs + Exec + PTY) ───────
const server = http.createServer(app);
const yjsWss = new WebSocketServer({ noServer: true });
const execWss = new WebSocketServer({ noServer: true });
const ptyWss = new WebSocketServer({ noServer: true });

yjsWss.on('connection', (ws, req) => {
  setupWSConnection(ws, req);
});

function sendWsJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

execWss.on('connection', (ws, req) => {
  const activeJobSubscriptions = new Map();
  const activeRoomSubscriptions = new Map();

  const subscribeToRoom = (roomId) => {
    if (!roomId || activeRoomSubscriptions.has(roomId)) return;
    const unsub = executionQueue.subscribeRoom(roomId, (event) => {
      sendWsJson(ws, event);
    });
    if (unsub) {
      activeRoomSubscriptions.set(roomId, unsub);
    }
  };

  const leaveRoom = (roomId) => {
    const unsub = activeRoomSubscriptions.get(roomId);
    if (unsub) {
      unsub();
      activeRoomSubscriptions.delete(roomId);
    }
  };

  const subscribeToJob = (jobId) => {
    if (!jobId || activeJobSubscriptions.has(jobId)) return;
    const job = executionQueue.getJob(jobId);
    // Avoid duplicate delivery when socket is already subscribed to the job's room
    if (job?.roomId && activeRoomSubscriptions.has(job.roomId)) {
      return;
    }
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
    activeJobSubscriptions.set(jobId, unsub);
  };

  const reqUrl = new URL(req.url || '/ws/exec', `http://${req.headers.host || 'localhost'}`);
  const initialRoomId = reqUrl.searchParams.get('roomId');
  if (initialRoomId) {
    subscribeToRoom(initialRoomId);
  }

  sendWsJson(ws, {
    type: 'exec:ready',
    version: '0.6.0',
    roomId: initialRoomId || null,
  });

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

    if (msg.type === 'joinRoom') {
      subscribeToRoom(msg.roomId);
      return;
    }

    if (msg.type === 'leaveRoom') {
      leaveRoom(msg.roomId);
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
          requesterName: msg.requesterName || null,
          requesterColor: msg.requesterColor || null,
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
    for (const unsub of activeJobSubscriptions.values()) {
      unsub();
    }
    activeJobSubscriptions.clear();

    for (const unsub of activeRoomSubscriptions.values()) {
      unsub();
    }
    activeRoomSubscriptions.clear();
  });
});

ptyWss.on('connection', (ws, req) => {
  const reqUrl = new URL(req.url || '/ws/pty', `http://${req.headers.host || 'localhost'}`);
  let currentRoomId = reqUrl.searchParams.get('roomId') || null;
  let currentPeerId = reqUrl.searchParams.get('peerId') || null;
  let leaveCurrentRoom = null;

  const sendJson = (payload) => sendWsJson(ws, payload);

  const bindRoom = (roomId, peerId = null) => {
    if (!roomId) return;
    if (peerId) {
      currentPeerId = peerId;
    }
    if (currentRoomId === roomId && leaveCurrentRoom) {
      if (currentPeerId) {
        ptyBridge.identifyPeer(roomId, sendJson, currentPeerId);
      }
      return;
    }
    if (leaveCurrentRoom) {
      leaveCurrentRoom();
      leaveCurrentRoom = null;
    }
    currentRoomId = roomId;
    leaveCurrentRoom = ptyBridge.joinRoom(roomId, sendJson, currentPeerId);
  };

  if (currentRoomId) {
    bindRoom(currentRoomId, currentPeerId);
  }

  sendJson({
    type: 'pty:ready',
    version: '0.7.0',
    roomId: currentRoomId,
  });

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendJson({ type: 'pty:error', error: 'Invalid JSON payload' });
      return;
    }

    if (msg.type === 'ping') {
      sendJson({ type: 'pong', timestamp: Date.now() });
      return;
    }

    if (msg.type === 'joinRoom') {
      bindRoom(msg.roomId, msg.peerId || null);
      return;
    }

    const targetRoomId = msg.roomId || currentRoomId;
    if (!targetRoomId) {
      sendJson({ type: 'pty:error', error: 'Missing required field: "roomId"' });
      return;
    }

    const actorPeerId = msg.peerId || msg.requesterId || currentPeerId || null;

    if (msg.type === 'pty:start') {
      bindRoom(targetRoomId, actorPeerId);
      try {
        await ptyBridge.startSession({
          roomId: targetRoomId,
          language: msg.language,
          code: msg.code,
          cols: msg.cols,
          rows: msg.rows,
          timeoutMs: msg.timeoutMs,
          requesterId: actorPeerId,
          requesterName: msg.requesterName || null,
          requesterColor: msg.requesterColor || null,
        });
      } catch (err) {
        sendJson({
          type: 'pty:error',
          roomId: targetRoomId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === 'pty:lock:acquire') {
      if (actorPeerId) currentPeerId = actorPeerId;
      const result = ptyBridge.acquireLock(targetRoomId, {
        peerId: actorPeerId,
        peerName: msg.peerName || msg.requesterName || null,
        peerColor: msg.peerColor || msg.requesterColor || null,
        force: Boolean(msg.force),
      });
      if (!result.granted) {
        sendJson({
          type: 'pty:lock_denied',
          roomId: targetRoomId,
          lock: result.lock,
          reason: result.reason,
        });
      }
      return;
    }

    if (msg.type === 'pty:lock:release') {
      ptyBridge.releaseLock(targetRoomId, actorPeerId, 'released');
      return;
    }

    if (msg.type === 'pty:input') {
      const actor = actorPeerId
        ? {
            peerId: actorPeerId,
            peerName: msg.peerName || null,
            peerColor: msg.peerColor || null,
          }
        : null;
      const sent = ptyBridge.sendInput(targetRoomId, msg.data ?? '', actor);
      if (!sent && actorPeerId) {
        const lock = ptyBridge.getLock(targetRoomId);
        if (lock && lock.holderId !== actorPeerId) {
          sendJson({
            type: 'pty:lock_denied',
            roomId: targetRoomId,
            lock,
            reason: 'locked_by_other',
          });
        }
      }
      return;
    }

    if (msg.type === 'pty:resize') {
      ptyBridge.sendResize(targetRoomId, msg.cols, msg.rows);
      return;
    }

    if (msg.type === 'pty:signal') {
      const actor = actorPeerId
        ? {
            peerId: actorPeerId,
            peerName: msg.peerName || null,
            peerColor: msg.peerColor || null,
          }
        : null;
      const sent = ptyBridge.sendSignal(targetRoomId, msg.signal || 'SIGINT', actor);
      if (!sent && actorPeerId) {
        const lock = ptyBridge.getLock(targetRoomId);
        if (lock && lock.holderId !== actorPeerId) {
          sendJson({
            type: 'pty:lock_denied',
            roomId: targetRoomId,
            lock,
            reason: 'locked_by_other',
          });
        }
      }
      return;
    }

    if (msg.type === 'pty:close') {
      await ptyBridge.closeSession(targetRoomId, 'client_close');
    }
  });

  ws.on('close', () => {
    if (leaveCurrentRoom) {
      leaveCurrentRoom();
      leaveCurrentRoom = null;
    }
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

  if (url.pathname === '/ws/pty') {
    ptyWss.handleUpgrade(req, socket, head, (ws) => {
      ptyWss.emit('connection', ws, req);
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
  console.log(`[choreo] WebSocket interactive PTY ready on ws://localhost:${PORT}/ws/pty`);
  console.log(`[choreo] execution runner proxy configured -> ${RUNNER_URL}`);
});

async function handleShutdown() {
  await ptyBridge.shutdown();
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => void handleShutdown());
process.on('SIGTERM', () => void handleShutdown());
