// Choreo Execution Runner Daemon
// Enforces Docker sandboxing:
//   - Memory cap: 128MB (--memory=128m)
//   - CPU quota: 0.5 cores (--cpus=0.5)
//   - Network isolated: (--network none)
//   - PIDs limit: 64 (--pids-limit=64)
// Closes Contribution #5.

import express from 'express';
import { randomUUID } from 'node:crypto';
import { CONFIG } from './config.js';
import { executeInSandbox, checkDockerAvailable } from './dockerSandbox.js';
import { SUPPORTED_LANGUAGES } from './languages.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

const metrics = {
  totalJobs: 0,
  activeJobs: 0,
  successfulJobs: 0,
  failedJobs: 0,
  timedOutJobs: 0,
  startTime: Date.now(),
};

// ── Health & Status ─────────────────────────────────────────
app.get('/health', async (_req, res) => {
  const docker = await checkDockerAvailable();
  res.json({
    service: 'choreo-runner',
    status: 'ok',
    version: '0.3.0',
    dockerAvailable: docker,
    supportedLanguages: Object.keys(SUPPORTED_LANGUAGES),
    resourceLimits: CONFIG.RESOURCE_LIMITS,
    uptimeSeconds: Math.floor(process.uptime()),
    activeJobs: metrics.activeJobs,
  });
});

// ── Metrics ─────────────────────────────────────────────────
app.get('/metrics', (_req, res) => {
  res.json({
    ...metrics,
    uptimeMs: Date.now() - metrics.startTime,
  });
});

// ── Code Execution Endpoint ─────────────────────────────────
app.post('/execute', async (req, res) => {
  const { language, code, timeoutMs, stdin } = req.body || {};

  if (!language) {
    return res.status(400).json({ error: 'Missing required field: "language"' });
  }

  if (typeof code !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid field: "code" (must be a string)' });
  }

  const jobId = `job-${randomUUID().slice(0, 8)}`;
  metrics.totalJobs += 1;
  metrics.activeJobs += 1;

  try {
    const result = await executeInSandbox({
      language,
      code,
      timeoutMs: timeoutMs
        ? Math.min(Number(timeoutMs), CONFIG.MAX_TIMEOUT_MS)
        : CONFIG.DEFAULT_TIMEOUT_MS,
      stdin: stdin || '',
    });

    if (result.status === 'success') metrics.successfulJobs += 1;
    else if (result.status === 'timeout') metrics.timedOutJobs += 1;
    else metrics.failedJobs += 1;

    res.json({
      jobId,
      ...result,
    });
  } catch (err) {
    metrics.failedJobs += 1;
    res.status(500).json({
      jobId,
      status: 'error',
      exitCode: 1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      durationMs: 0,
      sandboxed: false,
    });
  } finally {
    metrics.activeJobs = Math.max(0, metrics.activeJobs - 1);
  }
});

// ── Start HTTP Server ───────────────────────────────────────
const server = app.listen(CONFIG.PORT, CONFIG.HOST, async () => {
  const docker = await checkDockerAvailable();
  console.log(`[choreo-runner] daemon running on http://${CONFIG.HOST}:${CONFIG.PORT}`);
  console.log(
    `[choreo-runner] docker sandbox engine: ${docker ? 'ENABLED' : 'FALLBACK (Docker not detected)'}`,
  );
  console.log(
    `[choreo-runner] constraints: memory=${CONFIG.RESOURCE_LIMITS.MEMORY}, cpus=${CONFIG.RESOURCE_LIMITS.CPUS}, network=${CONFIG.RESOURCE_LIMITS.NETWORK}, pids=${CONFIG.RESOURCE_LIMITS.PIDS_LIMIT}`,
  );
});

export default app;
