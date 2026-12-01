import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { CONFIG } from './config.js';

const BYTE_UNITS = {
  b: 1,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
};

/**
 * Clamps and validates a requested execution timeout in milliseconds.
 */
export function normalizeTimeoutMs(rawTimeout) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === '') {
    return CONFIG.DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number(rawTimeout);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return CONFIG.DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.round(parsed), CONFIG.MIN_TIMEOUT_MS), CONFIG.MAX_TIMEOUT_MS);
}

/**
 * Parses a human-readable size token (e.g. "14.5MiB", "512KiB") into bytes.
 */
export function parseByteSize(token) {
  if (!token || typeof token !== 'string') return 0;
  const match = token.trim().match(/^([\d.]+)\s*([a-zA-Z]+)$/);
  if (!match) return 0;
  const value = Number.parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(value) || !(unit in BYTE_UNITS)) return 0;
  return Math.round(value * BYTE_UNITS[unit]);
}

/**
 * Extracts used memory in bytes from `docker stats --format "{{.MemUsage}}"`.
 * Example input: "12.4MiB / 128MiB"
 */
export function parseDockerMemUsage(memUsageOutput) {
  if (!memUsageOutput || typeof memUsageOutput !== 'string') return 0;
  const [usedPart] = memUsageOutput.split('/');
  return parseByteSize(usedPart);
}

/**
 * Maps exit code, OS signal, timeout, and OOM flags into a structured outcome.
 */
export function classifyExecutionOutcome({ exitCode, signal = null, timedOut = false, oomKilled = false }) {
  if (timedOut) {
    return {
      status: 'timeout',
      exitCode: 124,
      signal: signal || 'SIGKILL',
      exitReason: 'timeout_exceeded',
      oomKilled: false,
    };
  }

  if (oomKilled || exitCode === 137) {
    return {
      status: 'error',
      exitCode: 137,
      signal: signal || 'SIGKILL',
      exitReason: 'oom_killed',
      oomKilled: true,
    };
  }

  if (exitCode === 0 && !signal) {
    return {
      status: 'success',
      exitCode: 0,
      signal: null,
      exitReason: 'completed',
      oomKilled: false,
    };
  }

  if (signal) {
    return {
      status: 'error',
      exitCode: exitCode ?? 1,
      signal,
      exitReason: 'killed_by_signal',
      oomKilled: false,
    };
  }

  return {
    status: 'error',
    exitCode: exitCode ?? 1,
    signal: null,
    exitReason: 'runtime_error',
    oomKilled: false,
  };
}

function runDockerUtility(args, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const proc = spawn('docker', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve('');
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    proc.on('close', () => {
      clearTimeout(timer);
      resolve(out.trim());
    });
  });
}

/**
 * Forcefully kills and removes a Docker container by name so timed-out code
 * cannot continue executing in the background.
 */
export async function forceRemoveContainer(containerName) {
  if (!containerName) return;
  await runDockerUtility(['rm', '-f', containerName], 3000);
}

/**
 * Inspects whether a container exited due to an OOM condition.
 */
export async function inspectContainerOom(containerName) {
  if (!containerName) return false;
  const output = await runDockerUtility(
    ['inspect', '--format', '{{.State.OOMKilled}}', containerName],
    1500,
  );
  return output.toLowerCase() === 'true';
}

/**
 * Samples live memory usage of a running container or local Linux process.
 */
export async function sampleMemoryBytes({ containerName, pid }) {
  if (containerName) {
    const stats = await runDockerUtility(
      ['stats', '--no-stream', '--format', '{{.MemUsage}}', containerName],
      1500,
    );
    return parseDockerMemUsage(stats);
  }

  if (pid && process.platform === 'linux') {
    try {
      const statusText = await readFile(`/proc/${pid}/status`, 'utf8');
      const match = statusText.match(/^VmHWM:\s+(\d+)\s+kB/m) || statusText.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (match) {
        return Number.parseInt(match[1], 10) * 1024;
      }
    } catch {
      return 0;
    }
  }

  return 0;
}

/**
 * Starts a wall-clock watchdog and periodic memory-peak sampler for a spawned job.
 */
export function createExecutionWatchdog({ child, timeoutMs, containerName = null }) {
  let timedOut = false;
  let memoryPeakBytes = 0;
  let sampling = false;

  const sampleOnce = async () => {
    if (sampling) return;
    sampling = true;
    try {
      const bytes = await sampleMemoryBytes({ containerName, pid: child.pid });
      if (bytes > memoryPeakBytes) {
        memoryPeakBytes = bytes;
      }
    } finally {
      sampling = false;
    }
  };

  const watchdogTimer = setTimeout(async () => {
    timedOut = true;
    if (containerName) {
      await forceRemoveContainer(containerName);
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already exited
    }
  }, timeoutMs);

  const statsTimer = setInterval(() => {
    void sampleOnce();
  }, CONFIG.STATS_POLL_INTERVAL_MS);

  // Avoid keeping the Node event loop alive if process exits cleanly
  if (typeof statsTimer.unref === 'function') statsTimer.unref();

  return {
    isTimedOut: () => timedOut,
    getMemoryPeakBytes: () => memoryPeakBytes,
    stop: () => {
      clearTimeout(watchdogTimer);
      clearInterval(statsTimer);
    },
  };
}
