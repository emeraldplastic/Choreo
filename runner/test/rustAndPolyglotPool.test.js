import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
import { getLanguageConfig } from '../src/languages.js';
import { buildDockerArgs, runTwoPhaseCompiled } from '../src/dockerSandbox.js';
import {
  ContainerPool,
  buildWarmCompileArgs,
  buildWarmExecArgs,
  buildWarmRunArgs,
  buildWarmWorkerArgs,
} from '../src/containerPool.js';

test('getLanguageConfig exposes Rust runtime metadata and rustc compile args', () => {
  const rust = getLanguageConfig('rust');
  assert.equal(rust.name, 'Rust');
  assert.equal(rust.fileName, 'main.rs');
  assert.equal(rust.compiled, true);
  assert.equal(rust.image, CONFIG.IMAGES.rust);

  const compileArgs = rust.localCompileArgs('/tmp/main.rs', '/tmp/main');
  assert.deepEqual(compileArgs, ['-O', '/tmp/main.rs', '-o', '/tmp/main']);
});

test('buildDockerArgs mounts executable /run/choreo tmpfs for Rust', () => {
  const rust = getLanguageConfig('rust');
  const args = buildDockerArgs({
    hostDir: '/tmp/job-rust',
    langConfig: rust,
    containerName: 'choreo-rust-1',
    autoRemove: false,
  });

  assert.ok(args.includes('/tmp:rw,noexec,nosuid,size=16m'));
  assert.ok(args.includes('/run/choreo:rw,exec,nosuid,size=32m'));
  assert.ok(args.includes(CONFIG.IMAGES.rust));
});

test('buildWarmWorkerArgs enables /run/choreo tmpfs only for compiled languages', () => {
  const jsArgs = buildWarmWorkerArgs({
    workerName: 'warm-js',
    langConfig: getLanguageConfig('javascript'),
  });
  const cppArgs = buildWarmWorkerArgs({
    workerName: 'warm-cpp',
    langConfig: getLanguageConfig('cpp'),
  });
  const rustArgs = buildWarmWorkerArgs({
    workerName: 'warm-rust',
    langConfig: getLanguageConfig('rust'),
  });

  assert.ok(!jsArgs.includes('/run/choreo:rw,exec,nosuid,size=32m'));
  assert.ok(cppArgs.includes('/run/choreo:rw,exec,nosuid,size=32m'));
  assert.ok(rustArgs.includes('/run/choreo:rw,exec,nosuid,size=32m'));
});

test('buildWarmCompileArgs, buildWarmRunArgs, and buildWarmExecArgs generate polyglot commands', () => {
  const cpp = getLanguageConfig('cpp');
  const rust = getLanguageConfig('rust');

  const cppCompile = buildWarmCompileArgs({
    workerName: 'warm-cpp-1',
    workDir: '/tmp/job-1',
    binDir: '/run/choreo/job-1',
    langConfig: cpp,
  });
  assert.equal(cppCompile[2], 'warm-cpp-1');
  assert.match(cppCompile.at(-1), /g\+\+.*"\/tmp\/job-1\/main\.cpp".*"\/run\/choreo\/job-1\/main"/);

  const rustCompile = buildWarmCompileArgs({
    workerName: 'warm-rust-1',
    workDir: '/tmp/job-2',
    binDir: '/run/choreo/job-2',
    langConfig: rust,
  });
  assert.equal(rustCompile[2], 'warm-rust-1');
  assert.match(rustCompile.at(-1), /rustc.*"\/tmp\/job-2\/main\.rs".*"\/run\/choreo\/job-2\/main"/);

  assert.deepEqual(
    buildWarmRunArgs({ workerName: 'warm-rust-1', binDir: '/run/choreo/job-2' }),
    ['exec', '-i', 'warm-rust-1', '/run/choreo/job-2/main'],
  );

  const rustCombined = buildWarmExecArgs({
    workerName: 'warm-rust-1',
    workDir: '/tmp/job-2',
    binDir: '/run/choreo/job-2',
    langConfig: rust,
  });
  assert.match(rustCombined.at(-1), /rustc.*&& "\/run\/choreo\/job-2\/main"/);
});

test('ContainerPool warms all four polyglot runtimes and cleans both workDir and binDir', async () => {
  const execCommands = [];
  const pool = new ContainerPool({
    sizePerLanguage: 1,
    maxUsesPerWorker: 5,
    runDockerCmd: async (args) => {
      if (args[0] === 'exec') {
        execCommands.push(args);
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    removeContainer: async () => {},
  });

  await pool.warmupAll();
  const stats = pool.getStats();
  assert.deepEqual(stats.idleByLanguage, {
    javascript: 1,
    python: 1,
    cpp: 1,
    rust: 1,
  });
  assert.equal(stats.totalIdle, 4);

  const rustWorker = pool.acquire('rust');
  assert.ok(rustWorker);
  await pool.release(rustWorker, {
    workDir: '/tmp/job-rs-9',
    binDir: '/run/choreo/job-rs-9',
  });

  const cleanupCall = execCommands.find((cmd) => cmd.includes('rm'));
  assert.ok(cleanupCall, 'Expected cleanup rm command to be executed');
  assert.ok(cleanupCall.includes('/tmp/job-rs-9'));
  assert.ok(cleanupCall.includes('/run/choreo/job-rs-9'));

  await pool.shutdown();
});

test('runTwoPhaseCompiled reports Rust compile diagnostics without running binary', async () => {
  const result = await runTwoPhaseCompiled({
    compileCmd: 'rustc',
    compileArgs: ['-O', 'main.rs', '-o', 'main'],
    runCmd: './main',
    runArgs: [],
    runStep: async () => ({
      status: 'error',
      exitCode: 1,
      signal: null,
      exitReason: 'runtime_error',
      oomKilled: false,
      stdout: '',
      stderr: 'error[E0425]: cannot find value `x` in this scope',
      durationMs: 22,
      metrics: { durationMs: 22, memoryPeakBytes: 0, memoryPeakMb: 0, stdoutBytes: 0, stderrBytes: 48, truncated: false },
      sandboxed: true,
      engine: 'docker-warm-pool',
    }),
  });

  assert.equal(result.phase, 'compile');
  assert.equal(result.exitReason, 'compile_error');
  assert.match(result.stderr, /error\[E0425\]/);
});
