// Choreo Execution Runner Daemon
// Enforces Docker sandboxing, pre-warmed container worker pool, wall-clock execution watchdogs,
// streaming NDJSON output, and exit-code / memory telemetry:
//   - Pre-warmed pool: eliminates cold docker run latency (<150ms per execution)
//   - Memory cap: 128MB (--memory=128m)
//   - CPU quota: 0.5 cores (--cpus=0.5)
//   - Network isolated: (--network none)
//   - PIDs limit: 64 (--pids-limit=64)
//   - Default wall-clock watchdog: 10s (configurable up to 30s)

import express from 'express';
import { randomUUID } from 'node:crypto';
import { CONFIG } from './config.js';
import { executeInSandbox, checkDockerAvailable, defaultContainerPool } from './dockerSandbox.js';
import { SUPPORTED_LANGUAGES } from './languages.js';
import { normalizeTimeoutMs } from './watchdog.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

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
    version: '0.6.0',
    dockerAvailable: docker,
    supportedLanguages: Object.keys(SUPPORTED_LANGUAGES),
    resourceLimits: CONFIG.RESOURCE_LIMITS,
    timeoutPolicy: {
      minMs: CONFIG.MIN_TIMEOUT_MS,
      defaultMs: CONFIG.DEFAULT_TIMEOUT_MS,
      maxMs: CONFIG.MAX_TIMEOUT_MS,
    },
    pool: defaultContainerPool.getStats(),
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

// ── Start HTTP Server & Pre-warm Worker Pool ────────────────
const server = app.listen(CONFIG.PORT, CONFIG.HOST, async () => {
  const docker = await checkDockerAvailable();
  console.log(`[choreo-runner] daemon running on http://${CONFIG.HOST}:${CONFIG.PORT}`);
  console.log(
    `[choreo-runner] docker sandbox engine: ${docker ? 'ENABLED' : 'FALLBACK (Docker not detected)'}`,
  );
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
  await defaultContainerPool.shutdown();
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => void handleShutdown());
process.on('SIGTERM', () => void handleShutdown());

export default app;
