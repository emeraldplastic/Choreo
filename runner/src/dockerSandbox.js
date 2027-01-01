import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG, buildSandboxSecurityArgs } from './config.js';
import {
  ContainerPool,
  buildWarmCompileArgs,
  buildWarmExecArgs,
  buildWarmRunArgs,
} from './containerPool.js';
import { getLanguageConfig } from './languages.js';
import {
  classifyExecutionOutcome,
  createExecutionWatchdog,
  forceRemoveContainer,
  inspectContainerOom,
  normalizeTimeoutMs,
} from './watchdog.js';

let isDockerAvailableCache = null;

export const defaultContainerPool = new ContainerPool();

/**
 * Check if the Docker CLI and daemon are accessible.
 */
export async function checkDockerAvailable() {
  if (isDockerAvailableCache !== null) return isDockerAvailableCache;
  return new Promise((resolve) => {
    const child = spawn('docker', ['version', '--format', '{{.Server.Version}}']);
    child.on('error', () => {
      isDockerAvailableCache = false;
      resolve(false);
    });
    child.on('close', (code) => {
      isDockerAvailableCache = code === 0;
      resolve(isDockerAvailableCache);
    });
  });
}

/**
 * Builds the docker run argument vector with strict isolation parameters:
 *  - Memory: 128MB
 *  - CPU quota: 0.5 cores
 *  - Network: none
 *  - PIDs limit: 64
 *  - Read-only root filesystem (plus executable /run/choreo tmpfs for compiled binaries)
 */
export function buildDockerArgs({ hostDir, langConfig, containerName = null, autoRemove = true }) {
  const { MEMORY, MEMORY_SWAP, CPUS, PIDS_LIMIT, NETWORK, READ_ONLY } =
    CONFIG.RESOURCE_LIMITS;

  const args = ['run'];

  if (autoRemove) {
    args.push('--rm');
  }

  if (containerName) {
    args.push('--name', containerName);
  }

  args.push(
    `--memory=${MEMORY}`,
    `--memory-swap=${MEMORY_SWAP}`,
    `--cpus=${CPUS}`,
    `--pids-limit=${PIDS_LIMIT}`,
    `--network=${NETWORK}`,
    ...buildSandboxSecurityArgs(),
  );

  if (READ_ONLY) {
    args.push('--read-only');
    args.push('--tmpfs', '/tmp:rw,noexec,nosuid,size=16m');
    if (langConfig.compiled) {
      args.push('--tmpfs', '/run/choreo:rw,exec,nosuid,size=32m');
    }
  }

  // Mount code directory as read-only volume inside /workspace
  args.push('-v', `${hostDir}:/workspace:ro`);
  args.push('--workdir', '/workspace');

  // Image and command
  args.push(langConfig.image);
  args.push(...langConfig.command);

  return args;
}

/**
 * Runs a two-phase compile-then-execute pipeline using a provided process launcher.
 * Returns structured compile diagnostics on failure without invoking phase 2.
 */
export async function runTwoPhaseCompiled({
  compileCmd,
  compileArgs,
  runCmd,
  runArgs,
  stdin = '',
  compileTimeoutMs = CONFIG.COMPILE_TIMEOUT_MS,
  executeTimeoutMs = CONFIG.DEFAULT_TIMEOUT_MS,
  onStdout = null,
  onStderr = null,
  runStep = spawnAndMonitor,
  containerName = null,
  sandboxed = false,
  engine = 'local-process-fallback',
  extraFields = {},
}) {
  const compileResult = await runStep({
    command: compileCmd,
    args: compileArgs,
    stdin: '',
    timeoutMs: compileTimeoutMs,
    startTime: performance.now(),
    containerName,
    sandboxed,
    engine,
    onStdout: null,
    onStderr,
    extraFields,
  });

  if (compileResult.status !== 'success') {
    return {
      ...compileResult,
      phase: 'compile',
      exitReason:
        compileResult.status === 'timeout'
          ? 'compile_timeout'
          : compileResult.exitReason === 'spawn_error'
            ? 'spawn_error'
            : 'compile_error',
      compileMs: compileResult.durationMs,
      executeMs: 0,
    };
  }

  const execResult = await runStep({
    command: runCmd,
    args: runArgs,
    stdin,
    timeoutMs: executeTimeoutMs,
    startTime: performance.now(),
    containerName,
    sandboxed,
    engine,
    onStdout,
    onStderr,
    extraFields,
  });

  const compileMs = compileResult.durationMs;
  const executeMs = execResult.durationMs;
  const totalDurationMs = compileMs + executeMs;

  return {
    ...execResult,
    phase: 'execute',
    compileMs,
    executeMs,
    durationMs: totalDurationMs,
    metrics: {
      ...execResult.metrics,
      durationMs: totalDurationMs,
      compileMs,
      executeMs,
    },
  };
}

/**
 * Executes a code snippet using a pre-warmed Docker worker when available,
 * falling back to ephemeral `docker run` or local process fallback.
 */
export async function executeInSandbox({
  language,
  code,
  timeoutMs = CONFIG.DEFAULT_TIMEOUT_MS,
  stdin = '',
  onStdout = null,
  onStderr = null,
  pool = defaultContainerPool,
}) {
  const langConfig = getLanguageConfig(language);
  const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);
  const startTime = performance.now();

  const dockerAvailable = await checkDockerAvailable();

  if (dockerAvailable) {
    const warmWorker = pool?.acquire(language) ?? null;
    if (warmWorker) {
      const jobTag = randomUUID().slice(0, 8);
      const workDir = `/tmp/job-${jobTag}`;
      const binDir = langConfig.compiled ? `/run/choreo/job-${jobTag}` : null;
      let tainted = false;
      try {
        await pool.stageJobFiles({
          worker: warmWorker,
          workDir,
          fileName: langConfig.fileName,
          code,
        });

        const acquireMs = Math.round(performance.now() - startTime);
        const warmExtraFields = {
          poolHit: true,
          acquireMs,
          workerId: warmWorker.id,
          resourceLimits: CONFIG.RESOURCE_LIMITS,
        };

        const result = langConfig.compiled
          ? await runTwoPhaseCompiled({
              compileCmd: 'docker',
              compileArgs: buildWarmCompileArgs({
                workerName: warmWorker.containerName,
                workDir,
                binDir,
                langConfig,
              }),
              runCmd: 'docker',
              runArgs: buildWarmRunArgs({
                workerName: warmWorker.containerName,
                binDir,
              }),
              stdin,
              compileTimeoutMs: Math.min(CONFIG.COMPILE_TIMEOUT_MS, effectiveTimeoutMs),
              executeTimeoutMs: effectiveTimeoutMs,
              onStdout,
              onStderr,
              containerName: warmWorker.containerName,
              sandboxed: true,
              engine: 'docker-warm-pool',
              extraFields: warmExtraFields,
            })
          : await spawnAndMonitor({
              command: 'docker',
              args: buildWarmExecArgs({
                workerName: warmWorker.containerName,
                workDir,
                langConfig,
              }),
              stdin,
              timeoutMs: effectiveTimeoutMs,
              startTime,
              containerName: warmWorker.containerName,
              sandboxed: true,
              engine: 'docker-warm-pool',
              onStdout,
              onStderr,
              extraFields: warmExtraFields,
            });

        if (result.status === 'timeout' || result.oomKilled || result.exitReason === 'spawn_error') {
          tainted = true;
        }
        return result;
      } catch {
        // If staging into the warm worker failed, taint it and fall through to cold run
        tainted = true;
      } finally {
        await pool.release(warmWorker, { tainted, workDir, binDir });
      }
    }
  }

  // Cold-start ephemeral directory path (Docker cold run or local process fallback)
  const tempDir = await mkdtemp(join(tmpdir(), 'choreo-sandbox-'));
  const sourceFilePath = join(tempDir, langConfig.fileName);

  try {
    await writeFile(sourceFilePath, code, 'utf8');

    if (dockerAvailable) {
      const containerName = `choreo-sbx-${randomUUID().slice(0, 12)}`;
      try {
        return await spawnAndMonitor({
          command: 'docker',
          args: buildDockerArgs({
            hostDir: tempDir,
            langConfig,
            containerName,
            autoRemove: false,
          }),
          stdin,
          timeoutMs: effectiveTimeoutMs,
          startTime,
          containerName,
          sandboxed: true,
          engine: 'docker',
          onStdout,
          onStderr,
          extraFields: {
            poolHit: false,
            resourceLimits: CONFIG.RESOURCE_LIMITS,
          },
        });
      } finally {
        await forceRemoveContainer(containerName);
      }
    }

    if (langConfig.compiled) {
      const binaryPath = join(tempDir, langConfig.binaryName || 'main');
      return await runTwoPhaseCompiled({
        compileCmd: langConfig.localCommand,
        compileArgs: langConfig.localCompileArgs(sourceFilePath, binaryPath),
        runCmd: binaryPath,
        runArgs: langConfig.localRunArgs ? langConfig.localRunArgs() : [],
        stdin,
        compileTimeoutMs: Math.min(CONFIG.COMPILE_TIMEOUT_MS, effectiveTimeoutMs),
        executeTimeoutMs: effectiveTimeoutMs,
        onStdout,
        onStderr,
        sandboxed: false,
        engine: 'local-process-fallback',
        extraFields: {
          poolHit: false,
          warning: 'Docker daemon was not detected; executed in local process fallback.',
        },
      });
    }

    // Graceful fallback for environments without Docker daemon
    return await spawnAndMonitor({
      command: langConfig.localCommand,
      args: langConfig.localArgs(sourceFilePath),
      stdin,
      timeoutMs: effectiveTimeoutMs,
      startTime,
      containerName: null,
      sandboxed: false,
      engine: 'local-process-fallback',
      onStdout,
      onStderr,
      extraFields: {
        poolHit: false,
        warning: 'Docker daemon was not detected; executed in local process fallback.',
      },
    });
  } finally {
    // Always clean up ephemeral workspace
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function appendBoundedChunk(current, chunk, maxBytes) {
  const incoming = chunk.toString();
  const nextByteCount = current.bytes + Buffer.byteLength(incoming, 'utf8');
  if (current.text.length >= maxBytes) {
    return { text: current.text, bytes: nextByteCount, truncated: true };
  }
  const remaining = maxBytes - current.text.length;
  if (incoming.length <= remaining) {
    return { text: current.text + incoming, bytes: nextByteCount, truncated: current.truncated };
  }
  return {
    text: current.text + incoming.slice(0, remaining),
    bytes: nextByteCount,
    truncated: true,
  };
}

export function spawnAndMonitor({
  command,
  args,
  stdin,
  timeoutMs,
  startTime,
  containerName,
  sandboxed,
  engine,
  onStdout = null,
  onStderr = null,
  extraFields = {},
}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutState = { text: '', bytes: 0, truncated: false };
    let stderrState = { text: '', bytes: 0, truncated: false };

    const watchdog = createExecutionWatchdog({
      child,
      timeoutMs,
      containerName,
    });

    if (stdin && child.stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }

    child.stdout.on('data', (chunk) => {
      stdoutState = appendBoundedChunk(stdoutState, chunk, CONFIG.MAX_BUFFER_BYTES);
      if (onStdout) {
        onStdout(chunk.toString());
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrState = appendBoundedChunk(stderrState, chunk, CONFIG.MAX_BUFFER_BYTES);
      if (onStderr) {
        onStderr(chunk.toString());
      }
    });

    child.on('close', async (exitCode, signal) => {
      watchdog.stop();
      const durationMs = Math.round(performance.now() - startTime);
      const timedOut = watchdog.isTimedOut();
      const oomKilled = containerName ? await inspectContainerOom(containerName) : false;

      const outcome = classifyExecutionOutcome({
        exitCode,
        signal,
        timedOut,
        oomKilled,
      });

      const memoryPeakBytes = watchdog.getMemoryPeakBytes();
      const memoryPeakMb = Number((memoryPeakBytes / (1024 * 1024)).toFixed(2));
      const trimmedStderr = stderrState.text.trimEnd();

      let finalStderr = trimmedStderr;
      if (timedOut) {
        finalStderr = `Execution timed out after ${timeoutMs}ms${trimmedStderr ? `\n${trimmedStderr}` : ''}`;
      } else if (outcome.oomKilled && !trimmedStderr) {
        finalStderr = `Execution terminated: container exceeded memory limit (${CONFIG.RESOURCE_LIMITS.MEMORY})`;
      }

      resolve({
        status: outcome.status,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        exitReason: outcome.exitReason,
        oomKilled: outcome.oomKilled,
        stdout: stdoutState.text.trimEnd(),
        stderr: finalStderr,
        durationMs,
        timeoutMs,
        metrics: {
          durationMs,
          memoryPeakBytes,
          memoryPeakMb,
          stdoutBytes: stdoutState.bytes,
          stderrBytes: stderrState.bytes,
          truncated: stdoutState.truncated || stderrState.truncated,
        },
        sandboxed,
        engine,
        ...extraFields,
      });
    });

    child.on('error', (err) => {
      watchdog.stop();
      const durationMs = Math.round(performance.now() - startTime);

      resolve({
        status: 'error',
        exitCode: 1,
        signal: null,
        exitReason: 'spawn_error',
        oomKilled: false,
        stdout: stdoutState.text.trimEnd(),
        stderr: `Failed to spawn ${engine} process: ${err.message}`,
        durationMs,
        timeoutMs,
        metrics: {
          durationMs,
          memoryPeakBytes: 0,
          memoryPeakMb: 0,
          stdoutBytes: stdoutState.bytes,
          stderrBytes: stderrState.bytes,
          truncated: stdoutState.truncated || stderrState.truncated,
        },
        sandboxed: false,
        engine,
      });
    });
  });
}
