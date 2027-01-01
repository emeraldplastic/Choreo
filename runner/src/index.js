// Choreo Execution Runner Daemon
// Enforces Docker sandboxing, pre-warmed container worker pool, interactive PTY sessions,
// wall-clock execution watchdogs, streaming NDJSON output, and exit-code / memory telemetry.

import http from 'node:http';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { CONFIG } from './config.js';
import { executeInSandbox, checkDockerAvailable, defaultContainerPool } from './dockerSandbox.js';
import { SUPPORTED_LANGUAGES } from './languages.js';
import { PtySessionManager } from './ptySession.js';
import { normalizeTimeoutMs } from './watchdog.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

export const defaultPtyManager = new PtySessionManager();

const metrics = {
  totalJobs: 0,
  activeJobs: 0,
  successfulJobs: 0,
  failedJobs: 0,
  timedOutJobs: 0,
  oomKilledJobs: 0,
  totalDurationMs: 0,
  startTime: Date.now(),
};

function validateExecutionRequest(body) {
  const { language, code, timeoutMs, stdin } = body || {};
  if (!language) {
    return { error: 'Missing required field: "language"' };
  }
  if (typeof code !== 'string') {
    return { error: 'Missing or invalid field: "code" (must be a string)' };
  }
  return {
    language,
    code,
    effectiveTimeoutMs: normalizeTimeoutMs(timeoutMs),
    stdin: stdin || '',
  };
}

function recordOutcomeMetrics(result) {
  metrics.totalDurationMs += result.durationMs || 0;
  if (result.status === 'success') metrics.successfulJobs += 1;
  else if (result.status === 'timeout') metrics.timedOutJobs += 1;
  else metrics.failedJobs += 1;

  if (result.oomKilled) {
    metrics.oomKilledJobs += 1;
  }
}

// ── Health & Status ─────────────────────────────────────────
app.get('/health', async (_req, res) => {
  const docker = await checkDockerAvailable();
  res.json({
    service: 'choreo-runner',
    status: 'ok',
    version: '0.7.0',
    dockerAvailable: docker,
    supportedLanguages: Object.keys(SUPPORTED_LANGUAGES),
    resourceLimits: CONFIG.RESOURCE_LIMITS,
    securityPolicy: {
      user: CONFIG.SECURITY.USER,
      capDrop: CONFIG.SECURITY.CAP_DROP,
      noNewPrivileges: CONFIG.SECURITY.NO_NEW_PRIVILEGES,
      seccompEnabled: Boolean(CONFIG.SECURITY.SECCOMP_PROFILE),
    },
    timeoutPolicy: {
      minMs: CONFIG.MIN_TIMEOUT_MS,
      defaultMs: CONFIG.DEFAULT_TIMEOUT_MS,
      maxMs: CONFIG.MAX_TIMEOUT_MS,
    },
    pool: defaultContainerPool.getStats(),
    pty: {
      activeSessions: defaultPtyManager.listSessions().length,
      maxSessions: defaultPtyManager.maxSessions,
    },
    streaming: true,
    uptimeSeconds: Math.floor(process.uptime()),
    activeJobs: metrics.activeJobs,
  });
});

// ── Metrics ─────────────────────────────────────────────────
app.get('/metrics', (_req, res) => {
  const completedJobs = metrics.successfulJobs + metrics.failedJobs + metrics.timedOutJobs;
  res.json({
    ...metrics,
    averageDurationMs: completedJobs > 0 ? Math.round(metrics.totalDurationMs / completedJobs) : 0,
    pool: defaultContainerPool.getStats(),
    ptyActiveSessions: defaultPtyManager.listSessions().length,
    uptimeMs: Date.now() - metrics.startTime,
  });
});

// ── Buffered Code Execution Endpoint ────────────────────────
app.post('/execute', async (req, res) => {
  const parsed = validateExecutionRequest(req.body);
  if (parsed.error) {
    return res.status(400).json({ error: parsed.error });
  }

  const jobId = req.body?.jobId || `job-${randomUUID().slice(0, 8)}`;
  metrics.totalJobs += 1;
  metrics.activeJobs += 1;

  try {
    const result = await executeInSandbox({
      language: parsed.language,
      code: parsed.code,
      timeoutMs: parsed.effectiveTimeoutMs,
      stdin: parsed.stdin,
    });

    recordOutcomeMetrics(result);
    res.json({ jobId, ...result });
  } catch (err) {
    metrics.failedJobs += 1;
    res.status(500).json({
      jobId,
      status: 'error',
      exitCode: 1,
      signal: null,
      exitReason: 'runner_internal_error',
      oomKilled: false,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      durationMs: 0,
      timeoutMs: parsed.effectiveTimeoutMs,
      metrics: {
        durationMs: 0,
        memoryPeakBytes: 0,
        memoryPeakMb: 0,
        stdoutBytes: 0,
        stderrBytes: 0,
        truncated: false,
      },
      sandboxed: false,
    });
  } finally {
    metrics.activeJobs = Math.max(0, metrics.activeJobs - 1);
  }
});

// ── Streaming NDJSON Code Execution Endpoint ────────────────
app.post('/execute/stream', async (req, res) => {
  const parsed = validateExecutionRequest(req.body);
  if (parsed.error) {
    return res.status(400).json({ error: parsed.error });
  }

  const jobId = req.body?.jobId || `job-${randomUUID().slice(0, 8)}`;
  metrics.totalJobs += 1;
  metrics.activeJobs += 1;

  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const emitEvent = (event) => {
    if (!res.writableEnded) {
      res.write(`${JSON.stringify({ jobId, timestamp: Date.now(), ...event })}\n`);
    }
  };

  emitEvent({
    type: 'started',
    language: parsed.language,
    timeoutMs: parsed.effectiveTimeoutMs,
  });

  try {
    const result = await executeInSandbox({
      language: parsed.language,
      code: parsed.code,
      timeoutMs: parsed.effectiveTimeoutMs,
      stdin: parsed.stdin,
      onStdout: (chunk) => emitEvent({ type: 'stdout', chunk }),
      onStderr: (chunk) => emitEvent({ type: 'stderr', chunk }),
    });

    recordOutcomeMetrics(result);
    emitEvent({ type: 'done', result });
  } catch (err) {
    metrics.failedJobs += 1;
    emitEvent({
      type: 'error',
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    metrics.activeJobs = Math.max(0, metrics.activeJobs - 1);
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// ── Interactive PTY Inspection Endpoints ────────────────────
app.get('/pty/sessions', (_req, res) => {
  res.json({ sessions: defaultPtyManager.listSessions() });
});

app.get('/pty/sessions/:sessionId', (req, res) => {
  const session = defaultPtyManager.getSession(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: 'PTY session not found' });
  }
  res.json(session);
});

app.delete('/pty/sessions/:sessionId', async (req, res) => {
  const closed = await defaultPtyManager.closeSession(req.params.sessionId, 'api_delete');
  if (!closed) {
    return res.status(404).json({ error: 'PTY session not found' });
  }
  res.json({ closed: true, sessionId: req.params.sessionId });
});

// ── HTTP + PTY WebSocket Server ─────────────────────────────
const server = http.createServer(app);
const ptyWss = new WebSocketServer({ noServer: true });

function sendPtyJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

ptyWss.on('connection', (ws) => {
  let boundSessionId = null;

  sendPtyJson(ws, { type: 'pty:ready', version: '0.7.0' });

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendPtyJson(ws, { type: 'pty:error', error: 'Invalid JSON payload' });
      return;
    }

    if (msg.type === 'pty:start') {
      if (boundSessionId) {
        await defaultPtyManager.closeSession(boundSessionId, 'replaced');
      }

      try {
        const session = await defaultPtyManager.createSession({
          sessionId: msg.sessionId,
          language: msg.language,
          code: msg.code,
          cols: msg.cols,
          rows: msg.rows,
          timeoutMs: msg.timeoutMs,
          onData: (data) => {
            sendPtyJson(ws, { type: 'pty:data', sessionId: session.sessionId, data });
          },
          onExit: (exitInfo) => {
            if (boundSessionId === exitInfo.sessionId) {
              boundSessionId = null;
            }
            sendPtyJson(ws, { type: 'pty:exit', ...exitInfo });
          },
          onError: (error) => {
            sendPtyJson(ws, { type: 'pty:error', sessionId: session.sessionId, error });
          },
        });
        boundSessionId = session.status === 'running' ? session.sessionId : null;
        sendPtyJson(ws, { type: 'pty:started', session });
      } catch (err) {
        sendPtyJson(ws, {
          type: 'pty:error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    const targetId = msg.sessionId || boundSessionId;
    if (!targetId) {
      sendPtyJson(ws, { type: 'pty:error', error: 'No active PTY session' });
      return;
    }

    if (msg.type === 'pty:input') {
      defaultPtyManager.writeInput(targetId, msg.data ?? '');
      return;
    }

    if (msg.type === 'pty:resize') {
      const resized = defaultPtyManager.resize(targetId, msg.cols, msg.rows);
      if (resized) {
        sendPtyJson(ws, { type: 'pty:resized', sessionId: targetId, ...resized });
      }
      return;
    }

    if (msg.type === 'pty:signal') {
      try {
        await defaultPtyManager.sendSignal(targetId, msg.signal || 'SIGINT');
      } catch (err) {
        sendPtyJson(ws, {
          type: 'pty:error',
          sessionId: targetId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === 'pty:close') {
      await defaultPtyManager.closeSession(targetId, 'client_close');
      if (boundSessionId === targetId) {
        boundSessionId = null;
      }
    }
  });

  ws.on('close', () => {
    if (boundSessionId) {
      void defaultPtyManager.closeSession(boundSessionId, 'socket_disconnect');
      boundSessionId = null;
    }
  });
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/ws/pty') {
    ptyWss.handleUpgrade(req, socket, head, (ws) => {
      ptyWss.emit('connection', ws, req);
    });
    return;
  }
  socket.destroy();
});

// ── Start HTTP Server & Pre-warm Worker Pool ────────────────
server.listen(CONFIG.PORT, CONFIG.HOST, async () => {
  const docker = await checkDockerAvailable();
  console.log(`[choreo-runner] daemon running on http://${CONFIG.HOST}:${CONFIG.PORT}`);
  console.log(
    `[choreo-runner] docker sandbox engine: ${docker ? 'ENABLED' : 'FALLBACK (Docker not detected)'}`,
  );
  console.log(`[choreo-runner] interactive PTY WebSocket ready on ws://${CONFIG.HOST}:${CONFIG.PORT}/ws/pty`);
  console.log(
    `[choreo-runner] constraints: memory=${CONFIG.RESOURCE_LIMITS.MEMORY}, cpus=${CONFIG.RESOURCE_LIMITS.CPUS}, network=${CONFIG.RESOURCE_LIMITS.NETWORK}, pids=${CONFIG.RESOURCE_LIMITS.PIDS_LIMIT}, timeout=${CONFIG.DEFAULT_TIMEOUT_MS}ms`,
  );

  if (docker && defaultContainerPool.enabled) {
    await defaultContainerPool.warmupAll();
    const stats = defaultContainerPool.getStats();
    console.log(
      `[choreo-runner] pre-warmed worker pool ready: ${stats.totalIdle} idle containers (${JSON.stringify(stats.idleByLanguage)})`,
    );
  }
});

async function handleShutdown() {
  await Promise.all([
    defaultPtyManager.shutdown(),
    defaultContainerPool.shutdown(),
  ]);
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => void handleShutdown());
process.on('SIGTERM', () => void handleShutdown());

export default app;
