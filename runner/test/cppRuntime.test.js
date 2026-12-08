import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
import { getLanguageConfig } from '../src/languages.js';
import { buildDockerArgs, runTwoPhaseCompiled } from '../src/dockerSandbox.js';

test('getLanguageConfig exposes C++ runtime metadata and compile flags', () => {
  const cpp = getLanguageConfig('cpp');
  assert.equal(cpp.name, 'C++');
  assert.equal(cpp.fileName, 'main.cpp');
  assert.equal(cpp.compiled, true);
  assert.equal(cpp.image, CONFIG.IMAGES.cpp);

  const compileArgs = cpp.localCompileArgs('/tmp/main.cpp', '/tmp/main');
  assert.deepEqual(compileArgs, ['-O2', '-std=c++20', '-Wall', '/tmp/main.cpp', '-o', '/tmp/main']);
});

test('buildDockerArgs mounts executable /run/choreo tmpfs for compiled languages', () => {
  const cpp = getLanguageConfig('cpp');
  const args = buildDockerArgs({
    hostDir: '/tmp/job-cpp',
    langConfig: cpp,
    containerName: 'choreo-cpp-1',
    autoRemove: false,
  });

  assert.ok(args.includes('/tmp:rw,noexec,nosuid,size=16m'));
  assert.ok(args.includes('/run/choreo:rw,exec,nosuid,size=32m'));
  assert.ok(args.includes(CONFIG.IMAGES.cpp));
});

test('runTwoPhaseCompiled aborts before execution and reports compile_error on compiler failure', async () => {
  const invoked = [];
  const stderrChunks = [];

  const result = await runTwoPhaseCompiled({
    compileCmd: 'g++',
    compileArgs: ['-O2', 'main.cpp', '-o', 'main'],
    runCmd: './main',
    runArgs: [],
    onStderr: (chunk) => stderrChunks.push(chunk),
    runStep: async ({ command, onStderr }) => {
      invoked.push(command);
      const errText = "main.cpp:3:5: error: expected ';' before '}' token";
      onStderr?.(errText);
      return {
        status: 'error',
        exitCode: 1,
        signal: null,
        exitReason: 'runtime_error',
        oomKilled: false,
        stdout: '',
        stderr: errText,
        durationMs: 45,
        metrics: { durationMs: 45, memoryPeakBytes: 0, memoryPeakMb: 0, stdoutBytes: 0, stderrBytes: errText.length, truncated: false },
        sandboxed: false,
        engine: 'local-process-fallback',
      };
    },
  });

  assert.deepEqual(invoked, ['g++']);
  assert.equal(result.phase, 'compile');
  assert.equal(result.exitReason, 'compile_error');
  assert.equal(result.compileMs, 45);
  assert.equal(result.executeMs, 0);
  assert.match(stderrChunks.join(''), /expected ';'/);
});

test('runTwoPhaseCompiled executes binary and aggregates compileMs + executeMs on compile success', async () => {
  const invoked = [];

  const result = await runTwoPhaseCompiled({
    compileCmd: 'g++',
    compileArgs: ['-O2', 'main.cpp', '-o', 'main'],
    runCmd: './main',
    runArgs: [],
    stdin: '42\n',
    runStep: async ({ command, stdin }) => {
      invoked.push({ command, stdin });
      if (command === 'g++') {
        return {
          status: 'success',
          exitCode: 0,
          signal: null,
          exitReason: 'completed',
          oomKilled: false,
          stdout: '',
          stderr: '',
          durationMs: 30,
          metrics: { durationMs: 30, memoryPeakBytes: 0, memoryPeakMb: 0, stdoutBytes: 0, stderrBytes: 0, truncated: false },
          sandboxed: false,
          engine: 'local-process-fallback',
        };
      }
      return {
        status: 'success',
        exitCode: 0,
        signal: null,
        exitReason: 'completed',
        oomKilled: false,
        stdout: 'Answer: 42',
        stderr: '',
        durationMs: 12,
        metrics: { durationMs: 12, memoryPeakBytes: 0, memoryPeakMb: 0, stdoutBytes: 10, stderrBytes: 0, truncated: false },
        sandboxed: false,
        engine: 'local-process-fallback',
      };
    },
  });

  assert.deepEqual(invoked, [
    { command: 'g++', stdin: '' },
    { command: './main', stdin: '42\n' },
  ]);
  assert.equal(result.status, 'success');
  assert.equal(result.phase, 'execute');
  assert.equal(result.compileMs, 30);
  assert.equal(result.executeMs, 12);
  assert.equal(result.durationMs, 42);
  assert.equal(result.stdout, 'Answer: 42');
});
