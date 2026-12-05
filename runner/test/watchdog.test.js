import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
import {
  ContainerPool,
  buildWarmExecArgs,
  buildWarmWorkerArgs,
} from '../src/containerPool.js';
import { buildDockerArgs, executeInSandbox } from '../src/dockerSandbox.js';
import {
  classifyExecutionOutcome,
  normalizeTimeoutMs,
  parseByteSize,
  parseDockerMemUsage,
} from '../src/watchdog.js';

test('normalizeTimeoutMs clamps values and falls back on invalid inputs', () => {
  assert.equal(normalizeTimeoutMs(undefined), CONFIG.DEFAULT_TIMEOUT_MS);
  assert.equal(normalizeTimeoutMs(null), CONFIG.DEFAULT_TIMEOUT_MS);
  assert.equal(normalizeTimeoutMs(-500), CONFIG.DEFAULT_TIMEOUT_MS);
  assert.equal(normalizeTimeoutMs('abc'), CONFIG.DEFAULT_TIMEOUT_MS);
  assert.equal(normalizeTimeoutMs(10), CONFIG.MIN_TIMEOUT_MS);
  assert.equal(normalizeTimeoutMs(999999), CONFIG.MAX_TIMEOUT_MS);
  assert.equal(normalizeTimeoutMs(4500), 4500);
});

test('parseByteSize and parseDockerMemUsage parse Docker memory metrics', () => {
  assert.equal(parseByteSize('512KiB'), 512 * 1024);
  assert.equal(parseByteSize('10MiB'), 10 * 1024 * 1024);
  assert.equal(parseDockerMemUsage('16.5MiB / 128MiB'), Math.round(16.5 * 1024 * 1024));
  assert.equal(parseDockerMemUsage(''), 0);
});

test('classifyExecutionOutcome categorizes exit codes, timeouts, signals, and OOM', () => {
  assert.deepEqual(classifyExecutionOutcome({ exitCode: 0 }), {
    status: 'success',
    exitCode: 0,
    signal: null,
    exitReason: 'completed',
    oomKilled: false,
  });

  assert.deepEqual(classifyExecutionOutcome({ exitCode: 1, timedOut: true }), {
    status: 'timeout',
    exitCode: 124,
    signal: 'SIGKILL',
    exitReason: 'timeout_exceeded',
    oomKilled: false,
  });

  assert.deepEqual(classifyExecutionOutcome({ exitCode: 137 }), {
    status: 'error',
    exitCode: 137,
    signal: 'SIGKILL',
    exitReason: 'oom_killed',
    oomKilled: true,
  });

  assert.deepEqual(classifyExecutionOutcome({ exitCode: 42 }), {
    status: 'error',
    exitCode: 42,
    signal: null,
    exitReason: 'runtime_error',
    oomKilled: false,
  });

  assert.deepEqual(classifyExecutionOutcome({ exitCode: null, signal: 'SIGTERM' }), {
    status: 'error',
    exitCode: 1,
    signal: 'SIGTERM',
    exitReason: 'killed_by_signal',
    oomKilled: false,
  });
});

test('buildDockerArgs includes container name, resource caps, and read-only mount', () => {
  const args = buildDockerArgs({
    hostDir: '/tmp/job-1',
    langConfig: { image: 'node:20-alpine', command: ['node', 'main.js'] },
    containerName: 'choreo-sbx-test',
    autoRemove: false,
  });

  assert.ok(!args.includes('--rm'));
  assert.ok(args.includes('--name'));
  assert.ok(args.includes('choreo-sbx-test'));
  assert.ok(args.includes('--memory=128m'));
  assert.ok(args.includes('--cpus=0.5'));
  assert.ok(args.includes('--pids-limit=64'));
  assert.ok(args.includes('--network=none'));
  assert.ok(args.includes('/tmp/job-1:/workspace:ro'));
});

test('executeInSandbox captures exit code 0 and metrics for valid JavaScript', async () => {
  const result = await executeInSandbox({
    language: 'javascript',
    code: 'console.log("hello watchdog");',
    timeoutMs: 3000,
  });

  assert.equal(result.status, 'success');
  assert.equal(result.exitCode, 0);
  assert.equal(result.exitReason, 'completed');
  assert.equal(result.stdout, 'hello watchdog');
  assert.equal(result.oomKilled, false);
  assert.ok(result.metrics.durationMs >= 0);
  assert.ok(result.metrics.stdoutBytes > 0);
});

test('executeInSandbox preserves non-zero exit codes from runtime failures', async () => {
  const result = await executeInSandbox({
    language: 'javascript',
    code: 'console.error("bad state"); process.exit(42);',
    timeoutMs: 3000,
  });

  assert.equal(result.status, 'error');
  assert.equal(result.exitCode, 42);
  assert.equal(result.exitReason, 'runtime_error');
  assert.match(result.stderr, /bad state/);
});

test('executeInSandbox terminates infinite loops when wall-clock watchdog fires', async () => {
  const result = await executeInSandbox({
    language: 'javascript',
    code: 'while (true) {}',
    timeoutMs: 250,
  });

  assert.equal(result.status, 'timeout');
  assert.equal(result.exitCode, 124);
  assert.equal(result.exitReason, 'timeout_exceeded');
  assert.match(result.stderr, /timed out after 250ms/i);
  assert.ok(result.durationMs >= 200);
});

test('executeInSandbox streams stdout and stderr chunks in real time', async () => {
  const stdoutChunks = [];
  const stderrChunks = [];

  const result = await executeInSandbox({
    language: 'javascript',
    code: 'console.log("chunk-1"); console.error("err-1");',
    timeoutMs: 3000,
    onStdout: (chunk) => stdoutChunks.push(chunk),
    onStderr: (chunk) => stderrChunks.push(chunk),
  });

  assert.equal(result.status, 'success');
  assert.match(stdoutChunks.join(''), /chunk-1/);
  assert.match(stderrChunks.join(''), /err-1/);
});

test('buildWarmWorkerArgs and buildWarmExecArgs configure isolated warm containers', () => {
  const workerArgs = buildWarmWorkerArgs({
    workerName: 'choreo-warm-javascript-1234',
    langConfig: { image: 'node:20-alpine', fileExtension: 'js', fileName: 'main.js' },
  });

  assert.ok(workerArgs.includes('-d'));
  assert.ok(workerArgs.includes('--memory=128m'));
  assert.ok(workerArgs.includes('--network=none'));
  assert.ok(workerArgs.includes('--pids-limit=64'));
  assert.ok(workerArgs.includes('choreo-warm-javascript-1234'));

  const execArgs = buildWarmExecArgs({
    workerName: 'choreo-warm-javascript-1234',
    workDir: '/tmp/job-abc',
    langConfig: { fileExtension: 'js', fileName: 'main.js' },
  });

  assert.deepEqual(execArgs, [
    'exec',
    '-i',
    'choreo-warm-javascript-1234',
    'sh',
    '-c',
    'node "/tmp/job-abc/main.js"',
  ]);
});

test('ContainerPool warms idle workers, serves O(1) hits, and destroys tainted workers', async () => {
  const removed = [];
  const pool = new ContainerPool({
    sizePerLanguage: 1,
    maxUsesPerWorker: 3,
    languages: {
      javascript: { image: 'node:20-alpine', fileExtension: 'js', fileName: 'main.js' },
    },
    runDockerCmd: async () => ({ exitCode: 0, stdout: 'cid', stderr: '' }),
    removeContainer: async (name) => {
      removed.push(name);
    },
  });

  await pool.warmupAll();
  assert.equal(pool.getStats().totalIdle, 1);

  const worker = pool.acquire('javascript');
  assert.ok(worker);
  assert.equal(pool.getStats().poolHits, 1);

  await pool.release(worker, { tainted: true, workDir: '/tmp/job-1' });
  assert.ok(removed.includes(worker.containerName));
  assert.equal(pool.getStats().workersTainted, 1);

  await pool.shutdown();
});
