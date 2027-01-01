import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG, buildSandboxSecurityArgs } from './config.js';
import { getLanguageConfig } from './languages.js';
import { checkDockerAvailable, spawnAndMonitor } from './dockerSandbox.js';
import { forceRemoveContainer } from './watchdog.js';

const ALLOWED_SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGKILL']);

/**
 * Clamps terminal dimensions to safe bounds for PTY allocation.
 */
export function clampTerminalDimensions(cols, rows) {
  const safeCols = Number.isFinite(Number(cols))
    ? Math.min(Math.max(Math.round(Number(cols)), 20), 300)
    : CONFIG.PTY.DEFAULT_COLS;
  const safeRows = Number.isFinite(Number(rows))
    ? Math.min(Math.max(Math.round(Number(rows)), 5), 120)
    : CONFIG.PTY.DEFAULT_ROWS;
  return { cols: safeCols, rows: safeRows };
}

export function normalizePtyTimeoutMs(rawTimeout) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === '') {
    return CONFIG.PTY.DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number(rawTimeout);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return CONFIG.PTY.DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.round(parsed), CONFIG.MIN_TIMEOUT_MS), CONFIG.PTY.MAX_TIMEOUT_MS);
}

/**
 * Builds `docker run` flags for an interactive PTY sandbox container.
 */
export function buildPtyDockerArgs({
  hostDir,
  langConfig,
  containerName,
  useTty = true,
  autoRemove = false,
}) {
  const { MEMORY, MEMORY_SWAP, CPUS, PIDS_LIMIT, NETWORK, READ_ONLY } =
    CONFIG.RESOURCE_LIMITS;

  const args = ['run', useTty ? '-it' : '-i'];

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
    '-e',
    'TERM=xterm-256color',
  );

  if (READ_ONLY) {
    args.push('--read-only');
    args.push('--tmpfs', '/tmp:rw,noexec,nosuid,size=16m');
    if (langConfig.compiled) {
      args.push('--tmpfs', '/run/choreo:rw,exec,nosuid,size=32m');
    }
  }

  args.push('-v', `${hostDir}:/workspace:ro`);
  args.push('--workdir', '/workspace');
  args.push(langConfig.image);
  args.push(...langConfig.command);

  return args;
}

async function defaultLoadNodePty() {
  try {
    const mod = await import('node-pty');
    return mod.default || mod;
  } catch {
    return null;
  }
}

/**
 * Manages bidirectional interactive PTY (or duplex pipe fallback) execution sessions.
 */
export class PtySessionManager {
  constructor({
    maxSessions = CONFIG.PTY.MAX_SESSIONS,
    loadNodePty = defaultLoadNodePty,
    checkDocker = checkDockerAvailable,
    spawnChild = spawn,
    removeContainer = forceRemoveContainer,
    runCompileStep = spawnAndMonitor,
  } = {}) {
    this.maxSessions = maxSessions;
    this.loadNodePty = loadNodePty;
    this.checkDocker = checkDocker;
    this.spawnChild = spawnChild;
    this.removeContainer = removeContainer;
    this.runCompileStep = runCompileStep;
    this.sessions = new Map();
  }

  async createSession({
    sessionId: requestedId,
    language,
    code,
    cols,
    rows,
    timeoutMs,
    onData = null,
    onExit = null,
    onError = null,
  }) {
    if (this.sessions.size >= this.maxSessions) {
      const err = new Error(`Maximum concurrent PTY sessions (${this.maxSessions}) reached`);
      err.statusCode = 429;
      throw err;
    }

    if (typeof code !== 'string') {
      const err = new Error('Missing or invalid field: "code" (must be a string)');
      err.statusCode = 400;
      throw err;
    }

    const langConfig = getLanguageConfig(language);
    const dimensions = clampTerminalDimensions(cols, rows);
    const effectiveTimeoutMs = normalizePtyTimeoutMs(timeoutMs);
    const sessionId = requestedId || `pty-${randomUUID().slice(0, 8)}`;

    if (this.sessions.has(sessionId)) {
      const err = new Error(`PTY session "${sessionId}" already exists`);
      err.statusCode = 409;
      throw err;
    }

    const tempDir = await mkdtemp(join(tmpdir(), 'choreo-pty-'));
    const sourceFilePath = join(tempDir, langConfig.fileName);
    await writeFile(sourceFilePath, code, 'utf8');

    const dockerAvailable = await this.checkDocker();
    const nodePty = await this.loadNodePty();
    const startTime = performance.now();

    const session = {
      sessionId,
      language: String(language).toLowerCase().trim(),
      cols: dimensions.cols,
      rows: dimensions.rows,
      timeoutMs: effectiveTimeoutMs,
      status: 'starting',
      hasTty: false,
      engine: 'pipe-fallback',
      containerName: null,
      tempDir,
      startedAt: Date.now(),
      bytesIn: 0,
      bytesOut: 0,
      exitCode: null,
      timedOut: false,
      _pty: null,
      _child: null,
      _timer: null,
      _closed: false,
      _onData: onData,
      _onExit: onExit,
      _onError: onError,
    };

    this.sessions.set(sessionId, session);

    try {
      let command;
      let args;

      if (dockerAvailable) {
        const containerName = `choreo-pty-${randomUUID().slice(0, 10)}`;
        session.containerName = containerName;
        command = 'docker';
        args = buildPtyDockerArgs({
          hostDir: tempDir,
          langConfig,
          containerName,
          useTty: Boolean(nodePty),
          autoRemove: false,
        });
        session.engine = nodePty ? 'docker-pty' : 'docker-pipe';
      } else if (langConfig.compiled) {
        const binaryPath = join(tempDir, langConfig.binaryName || 'main');
        const compileResult = await this.runCompileStep({
          command: langConfig.localCommand,
          args: langConfig.localCompileArgs(sourceFilePath, binaryPath),
          stdin: '',
          timeoutMs: Math.min(CONFIG.COMPILE_TIMEOUT_MS, effectiveTimeoutMs),
          startTime,
          containerName: null,
          sandboxed: false,
          engine: 'local-pty-compile',
          onStdout: null,
          onStderr: (chunk) => {
            session.bytesOut += Buffer.byteLength(chunk, 'utf8');
            session._onData?.(chunk);
          },
        });

        if (compileResult.status !== 'success') {
          session.status = 'exited';
          session.exitCode = compileResult.exitCode ?? 1;
          await this.#cleanupSessionResources(session);
          this.sessions.delete(sessionId);
          session._onExit?.({
            sessionId,
            exitCode: session.exitCode,
            signal: compileResult.signal || null,
            timedOut: compileResult.status === 'timeout',
            exitReason:
              compileResult.status === 'timeout' ? 'compile_timeout' : 'compile_error',
            durationMs: Math.round(performance.now() - startTime),
          });
          return this.getSession(sessionId) || {
            sessionId,
            language: session.language,
            cols: session.cols,
            rows: session.rows,
            status: 'exited',
            exitCode: session.exitCode,
            hasTty: false,
            engine: session.engine,
          };
        }

        command = binaryPath;
        args = langConfig.localRunArgs ? langConfig.localRunArgs() : [];
        session.engine = nodePty ? 'local-pty' : 'local-pipe-fallback';
      } else {
        command = langConfig.localCommand;
        args = langConfig.localArgs(sourceFilePath);
        session.engine = nodePty ? 'local-pty' : 'local-pipe-fallback';
      }

      session._timer = setTimeout(() => {
        session.timedOut = true;
        void this.closeSession(sessionId, 'timeout');
      }, effectiveTimeoutMs);
      if (typeof session._timer.unref === 'function') session._timer.unref();

      if (nodePty) {
        const ptyProc = nodePty.spawn(command, args, {
          name: 'xterm-256color',
          cols: dimensions.cols,
          rows: dimensions.rows,
          cwd: tempDir,
          env: { ...process.env, TERM: 'xterm-256color' },
        });
        session._pty = ptyProc;
        session.hasTty = true;
        session.status = 'running';

        ptyProc.onData((chunk) => {
          session.bytesOut += Buffer.byteLength(chunk, 'utf8');
          session._onData?.(chunk);
        });

        ptyProc.onExit(({ exitCode, signal }) => {
          void this.#handleProcessExit(session, exitCode ?? 0, signal ?? null, startTime);
        });
      } else {
        const child = this.spawnChild(command, args, {
          cwd: tempDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, TERM: 'xterm-256color' },
        });
        session._child = child;
        session.hasTty = false;
        session.status = 'running';

        child.stdout?.on('data', (chunk) => {
          const text = chunk.toString();
          session.bytesOut += Buffer.byteLength(text, 'utf8');
          session._onData?.(text);
        });

        child.stderr?.on('data', (chunk) => {
          const text = chunk.toString();
          session.bytesOut += Buffer.byteLength(text, 'utf8');
          session._onData?.(text);
        });

        child.on('error', (err) => {
          session._onError?.(err.message);
          void this.#handleProcessExit(session, 1, null, startTime);
        });

        child.on('close', (code, signal) => {
          void this.#handleProcessExit(session, code ?? 0, signal ?? null, startTime);
        });
      }

      return this.getSession(sessionId);
    } catch (err) {
      await this.#cleanupSessionResources(session);
      this.sessions.delete(sessionId);
      throw err;
    }
  }

  writeInput(sessionId, data) {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'running') {
      return false;
    }
    const text = typeof data === 'string' ? data : String(data ?? '');
    if (!text) return true;

    session.bytesIn += Buffer.byteLength(text, 'utf8');

    if (session._pty) {
      session._pty.write(text);
      return true;
    }

    if (session._child?.stdin && !session._child.stdin.destroyed) {
      // Translate CR from xterm.js Enter key to LF when running without PTY line discipline
      const normalized = text.replace(/\r\n?/g, '\n');
      session._child.stdin.write(normalized);
      return true;
    }

    return false;
  }

  resize(sessionId, cols, rows) {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'running') {
      return null;
    }
    const next = clampTerminalDimensions(cols, rows);
    session.cols = next.cols;
    session.rows = next.rows;
    if (session._pty && typeof session._pty.resize === 'function') {
      session._pty.resize(next.cols, next.rows);
    }
    return next;
  }

  async sendSignal(sessionId, signal = 'SIGINT') {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'running') {
      return false;
    }
    if (!ALLOWED_SIGNALS.has(signal)) {
      throw new Error(`Unsupported signal: ${signal}`);
    }

    if (session._pty) {
      if (signal === 'SIGINT') {
        session._pty.write('\x03');
      } else {
        session._pty.kill(signal);
      }
      return true;
    }

    if (session.containerName && signal === 'SIGKILL') {
      await this.removeContainer(session.containerName).catch(() => {});
    }

    if (session._child) {
      try {
        session._child.kill(signal);
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  async closeSession(sessionId, reason = 'closed') {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (reason === 'timeout') {
      session.timedOut = true;
    }

    if (session._pty) {
      try {
        session._pty.kill('SIGKILL');
      } catch {
        // ignore
      }
    } else if (session._child) {
      try {
        session._child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }

    await this.#cleanupSessionResources(session);
    return true;
  }

  getSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      language: session.language,
      cols: session.cols,
      rows: session.rows,
      status: session.status,
      hasTty: session.hasTty,
      engine: session.engine,
      startedAt: session.startedAt,
      bytesIn: session.bytesIn,
      bytesOut: session.bytesOut,
      exitCode: session.exitCode,
      timedOut: session.timedOut,
    };
  }

  listSessions() {
    return Array.from(this.sessions.keys()).map((id) => this.getSession(id));
  }

  async shutdown() {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.closeSession(id, 'shutdown')));
  }

  async #handleProcessExit(session, exitCode, signal, startTime) {
    if (session._closed) return;
    session._closed = true;
    session.status = 'exited';
    session.exitCode = session.timedOut ? 124 : exitCode;

    if (session.timedOut) {
      const msg = `\r\n\x1b[33m[PTY session timed out after ${session.timeoutMs}ms]\x1b[0m\r\n`;
      session.bytesOut += Buffer.byteLength(msg, 'utf8');
      session._onData?.(msg);
    }

    await this.#cleanupSessionResources(session);
    this.sessions.delete(session.sessionId);

    session._onExit?.({
      sessionId: session.sessionId,
      exitCode: session.exitCode,
      signal: session.timedOut ? 'SIGKILL' : signal,
      timedOut: session.timedOut,
      exitReason: session.timedOut
        ? 'timeout_exceeded'
        : session.exitCode === 0
          ? 'completed'
          : 'runtime_error',
      durationMs: Math.round(performance.now() - startTime),
    });
  }

  async #cleanupSessionResources(session) {
    if (session._timer) {
      clearTimeout(session._timer);
      session._timer = null;
    }
    if (session.containerName) {
      await this.removeContainer(session.containerName).catch(() => {});
      session.containerName = null;
    }
    if (session.tempDir) {
      await rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
      session.tempDir = null;
    }
  }
}
