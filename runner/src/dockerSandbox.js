import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG } from './config.js';
import { getLanguageConfig } from './languages.js';

let isDockerAvailableCache = null;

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
 *  - Read-only root filesystem
 */
export function buildDockerArgs({ hostDir, langConfig }) {
  const { MEMORY, MEMORY_SWAP, CPUS, PIDS_LIMIT, NETWORK, READ_ONLY } =
    CONFIG.RESOURCE_LIMITS;

  const args = [
    'run',
    '--rm',
    `--memory=${MEMORY}`,
    `--memory-swap=${MEMORY_SWAP}`,
    `--cpus=${CPUS}`,
    `--pids-limit=${PIDS_LIMIT}`,
    `--network=${NETWORK}`,
  ];

  if (READ_ONLY) {
    args.push('--read-only');
    args.push('--tmpfs', '/tmp:rw,noexec,nosuid,size=16m');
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
 * Executes a code snippet inside an ephemeral Docker container sandbox.
 * Falls back to local process execution if Docker daemon is not active.
 */
export async function executeInSandbox({
  language,
  code,
  timeoutMs = CONFIG.DEFAULT_TIMEOUT_MS,
  stdin = '',
}) {
  const langConfig = getLanguageConfig(language);
  const startTime = performance.now();

  // Create isolated temp directory for mounting
  const tempDir = await mkdtemp(join(tmpdir(), 'choreo-sandbox-'));
  const sourceFilePath = join(tempDir, langConfig.fileName);

  try {
    // Write code snippet to source file
    await writeFile(sourceFilePath, code, 'utf8');

    const dockerAvailable = await checkDockerAvailable();

    if (dockerAvailable) {
      return await runDocker({
        tempDir,
        langConfig,
        stdin,
        timeoutMs,
        startTime,
      });
    } else {
      // Graceful fallback for environments without Docker daemon
      return await runLocalFallback({
        sourceFilePath,
        langConfig,
        stdin,
        timeoutMs,
        startTime,
      });
    }
  } finally {
    // Always clean up ephemeral workspace
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function runDocker({ tempDir, langConfig, stdin, timeoutMs, startTime }) {
  return new Promise((resolve) => {
    const dockerArgs = buildDockerArgs({ hostDir: tempDir, langConfig });
    const child = spawn('docker', dockerArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    if (stdin && child.stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }

    child.stdout.on('data', (chunk) => {
      if (stdout.length < CONFIG.MAX_BUFFER_BYTES) {
        stdout += chunk.toString();
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < CONFIG.MAX_BUFFER_BYTES) {
        stderr += chunk.toString();
      }
    });

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - startTime);

      resolve({
        status: timedOut ? 'timeout' : exitCode === 0 ? 'success' : 'error',
        exitCode: timedOut ? 124 : (exitCode ?? 1),
        stdout: stdout.trimEnd(),
        stderr: timedOut
          ? `Execution timed out after ${timeoutMs}ms\n` + stderr.trimEnd()
          : stderr.trimEnd(),
        durationMs,
        sandboxed: true,
        engine: 'docker',
        resourceLimits: CONFIG.RESOURCE_LIMITS,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - startTime);

      resolve({
        status: 'error',
        exitCode: 1,
        stdout: stdout.trimEnd(),
        stderr: `Failed to spawn docker process: ${err.message}`,
        durationMs,
        sandboxed: false,
        engine: 'docker',
      });
    });
  });
}

function runLocalFallback({ sourceFilePath, langConfig, stdin, timeoutMs, startTime }) {
  return new Promise((resolve) => {
    const cmd = langConfig.localCommand;
    const args = langConfig.localArgs(sourceFilePath);

    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    if (stdin && child.stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }

    child.stdout.on('data', (chunk) => {
      if (stdout.length < CONFIG.MAX_BUFFER_BYTES) {
        stdout += chunk.toString();
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < CONFIG.MAX_BUFFER_BYTES) {
        stderr += chunk.toString();
      }
    });

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - startTime);

      resolve({
        status: timedOut ? 'timeout' : exitCode === 0 ? 'success' : 'error',
        exitCode: timedOut ? 124 : (exitCode ?? 1),
        stdout: stdout.trimEnd(),
        stderr: timedOut
          ? `Execution timed out after ${timeoutMs}ms\n` + stderr.trimEnd()
          : stderr.trimEnd(),
        durationMs,
        sandboxed: false,
        engine: 'local-process-fallback',
        warning: 'Docker daemon was not detected; executed in local process fallback.',
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - startTime);

      resolve({
        status: 'error',
        exitCode: 1,
        stdout: stdout.trimEnd(),
        stderr: `Local fallback runner error: ${err.message}`,
        durationMs,
        sandboxed: false,
        engine: 'local-process-fallback',
      });
    });
  });
}
