import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PtySessionManager,
  buildPtyDockerArgs,
  clampTerminalDimensions,
} from '../src/ptySession.js';
import { getLanguageConfig } from '../src/languages.js';

test('clampTerminalDimensions enforces safe min/max bounds and defaults', () => {
  assert.deepEqual(clampTerminalDimensions(undefined, undefined), { cols: 80, rows: 24 });
  assert.deepEqual(clampTerminalDimensions(5, 1), { cols: 20, rows: 5 });
  assert.deepEqual(clampTerminalDimensions(999, 500), { cols: 300, rows: 120 });
  assert.deepEqual(clampTerminalDimensions(120, 40), { cols: 120, rows: 40 });
});

test('buildPtyDockerArgs configures interactive TTY flags and strict resource caps', () => {
  const py = getLanguageConfig('python');
  const args = buildPtyDockerArgs({
    hostDir: '/tmp/pty-1',
    langConfig: py,
    containerName: 'choreo-pty-1',
    useTty: true,
    autoRemove: false,
  });

  assert.ok(args.includes('-it'));
  assert.ok(args.includes('TERM=xterm-256color'));
  assert.ok(args.includes('--memory=128m'));
  assert.ok(args.includes('--network=none'));
  assert.ok(args.includes('--pids-limit=64'));
  assert.ok(args.includes('/tmp/pty-1:/workspace:ro'));
});

test('PtySessionManager runs live interactive duplex session with stdin echo and clean exit', async () => {
  const manager = new PtySessionManager({
    loadNodePty: async () => null,
    checkDocker: async () => false,
    removeContainer: async () => {},
  });

  let output = '';
  let exitPayload = null;
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const interactiveJs = `
    process.stdout.write('READY\\n');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      const line = chunk.trim();
      if (line === 'exit') {
        process.stdout.write('BYE\\n');
        process.exit(0);
      }
      process.stdout.write('ECHO:' + line + '\\n');
    });
  `;

  const session = await manager.createSession({
    language: 'javascript',
    code: interactiveJs,
    cols: 100,
    rows: 30,
    timeoutMs: 5000,
    onData: (chunk) => {
      output += chunk;
    },
    onExit: (evt) => {
      exitPayload = evt;
      resolveExit();
    },
  });

  assert.equal(session.status, 'running');
  assert.equal(session.cols, 100);
  assert.equal(session.rows, 30);

  const waitForMatch = async (pattern, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!pattern.test(output)) {
      if (Date.now() > deadline) {
        assert.match(output, pattern);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  // Wait for READY prompt deterministically
  await waitForMatch(/READY/);

  // Send input with xterm-style CR (\r) and verify normalization + echo
  assert.equal(manager.writeInput(session.sessionId, 'choreo\r'), true);
  await waitForMatch(/ECHO:choreo/);

  assert.equal(manager.writeInput(session.sessionId, 'exit\r'), true);
  await exited;

  assert.equal(exitPayload.exitCode, 0);
  assert.equal(exitPayload.exitReason, 'completed');
  assert.match(output, /BYE/);
  assert.equal(manager.listSessions().length, 0);
});

test('PtySessionManager integrates with native node-pty API for TTY resize, input, and SIGINT', async () => {
  const written = [];
  const resized = [];
  const killed = [];
  let dataListener = null;
  let exitListener = null;

  const fakeNodePty = {
    spawn: () => ({
      onData: (cb) => {
        dataListener = cb;
      },
      onExit: (cb) => {
        exitListener = cb;
      },
      write: (d) => written.push(d),
      resize: (c, r) => resized.push({ cols: c, rows: r }),
      kill: (sig) => killed.push(sig),
    }),
  };

  const manager = new PtySessionManager({
    loadNodePty: async () => fakeNodePty,
    checkDocker: async () => false,
    removeContainer: async () => {},
  });

  const received = [];
  let exitedPayload = null;

  const session = await manager.createSession({
    language: 'python',
    code: 'name = input("Name: ")\nprint(name)',
    cols: 80,
    rows: 24,
    onData: (d) => received.push(d),
    onExit: (e) => {
      exitedPayload = e;
    },
  });

  assert.equal(session.hasTty, true);
  assert.equal(session.engine, 'local-pty');

  dataListener('Name: ');
  manager.writeInput(session.sessionId, 'Alice\r');
  manager.resize(session.sessionId, 140, 45);
  await manager.sendSignal(session.sessionId, 'SIGINT');

  assert.deepEqual(written, ['Alice\r', '\x03']);
  assert.deepEqual(resized, [{ cols: 140, rows: 45 }]);
  assert.deepEqual(received, ['Name: ']);

  exitListener({ exitCode: 130, signal: 'SIGINT' });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(exitedPayload.exitCode, 130);
  assert.equal(manager.listSessions().length, 0);
  assert.equal(killed.length, 0);
});

test('PtySessionManager enforces maxSessions cap and terminates timed-out sessions', async () => {
  const manager = new PtySessionManager({
    maxSessions: 1,
    loadNodePty: async () => null,
    checkDocker: async () => false,
    removeContainer: async () => {},
  });

  let exitEvt = null;
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const session = await manager.createSession({
    language: 'javascript',
    code: 'setInterval(() => {}, 50);',
    timeoutMs: 220,
    onExit: (evt) => {
      exitEvt = evt;
      resolveExit();
    },
  });

  await assert.rejects(
    manager.createSession({
      language: 'javascript',
      code: 'console.log(1)',
    }),
    (err) => err.statusCode === 429 && /maximum concurrent pty sessions/i.test(err.message),
  );

  await exited;
  assert.equal(exitEvt.timedOut, true);
  assert.equal(exitEvt.exitCode, 124);
  assert.equal(exitEvt.exitReason, 'timeout_exceeded');
  assert.equal(manager.getSession(session.sessionId), null);
});
