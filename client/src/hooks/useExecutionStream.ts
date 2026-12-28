import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunnerBannerInfo, TerminalPanelRef } from '../components/TerminalPanel';
import { getLanguageOption, type SupportedLanguage } from '../constants/languages';
import type { TerminalInputLock } from '../utils/terminalLock';

export type { TerminalInputLock };

interface UseExecutionStreamOptions {
  roomId: string;
  userName: string;
  userColor: string;
  clientId: number | null;
}

interface ExecuteOptions {
  language: SupportedLanguage;
  code: string;
}

interface ExecStreamEvent {
  type: string;
  jobId?: string;
  roomId?: string;
  requesterId?: string;
  requesterName?: string;
  requesterColor?: string;
  language?: string;
  chunk?: string;
  error?: string;
  result?: {
    status: 'success' | 'error' | 'timeout';
    exitCode: number;
    durationMs: number;
    engine?: string;
    metrics?: {
      memoryPeakMb?: number;
    };
  };
}

interface PtyStreamEvent {
  type: string;
  roomId?: string;
  sessionId?: string;
  requesterId?: string;
  requesterName?: string;
  requesterColor?: string;
  data?: string;
  error?: string;
  exitCode?: number;
  signal?: string | null;
  timedOut?: boolean;
  exitReason?: string;
  durationMs?: number;
  lock?: TerminalInputLock | null;
  reason?: string;
  session?: {
    sessionId: string;
    language: string;
    cols: number;
    rows: number;
    status: string;
    engine?: string;
  };
}

function buildRoomWsUrl(path: '/ws/exec' | '/ws/pty', envOverride: string | undefined, roomId: string): string {
  const base =
    envOverride ||
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}${path}`;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}roomId=${encodeURIComponent(roomId)}`;
}

export function useExecutionStream(
  terminalRef: React.RefObject<TerminalPanelRef | null>,
  { roomId, userName, userColor, clientId }: UseExecutionStreamOptions,
) {
  const [isRunning, setIsRunning] = useState(false);
  const [isInteractive, setIsInteractive] = useState(false);
  const [interactiveMode, setInteractiveMode] = useState(true);
  const [runnerBanner, setRunnerBanner] = useState<RunnerBannerInfo | null>(null);
  const [inputLock, setInputLock] = useState<TerminalInputLock | null>(null);
  const [lockNotice, setLockNotice] = useState<string | null>(null);

  const execWsRef = useRef<WebSocket | null>(null);
  const ptyWsRef = useRef<WebSocket | null>(null);
  const startedJobsRef = useRef<Set<string>>(new Set());
  const activePtySessionRef = useRef<string | null>(null);
  const isInteractiveRef = useRef(false);
  isInteractiveRef.current = isInteractive;
  const inputLockRef = useRef<TerminalInputLock | null>(null);
  inputLockRef.current = inputLock;
  const lockNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const localRequesterId = clientId ? String(clientId) : userName;
  const localRequesterIdRef = useRef(localRequesterId);
  localRequesterIdRef.current = localRequesterId;

  const showLockNotice = useCallback((message: string) => {
    setLockNotice(message);
    if (lockNoticeTimerRef.current) {
      clearTimeout(lockNoticeTimerRef.current);
    }
    lockNoticeTimerRef.current = setTimeout(() => {
      setLockNotice(null);
    }, 2600);
  }, []);

  const handleExecEvent = useCallback(
    (msg: ExecStreamEvent) => {
      if (!msg.jobId) return;

      const requesterName = msg.requesterName || 'Collaborator';
      const requesterColor = msg.requesterColor || '#58a6ff';
      const isSelf = msg.requesterId === localRequesterIdRef.current;

      if (msg.type === 'exec:queued') {
        setIsRunning(true);
        setRunnerBanner({
          jobId: msg.jobId,
          requesterName,
          requesterColor,
          language: msg.language || 'code',
          status: 'running',
          isSelf,
        });
      } else if (msg.type === 'exec:started') {
        setIsRunning(true);
        if (!startedJobsRef.current.has(msg.jobId)) {
          startedJobsRef.current.add(msg.jobId);
          setRunnerBanner({
            jobId: msg.jobId,
            requesterName,
            requesterColor,
            language: msg.language || 'code',
            status: 'running',
            isSelf,
          });
          terminalRef.current?.startStream({
            jobId: msg.jobId,
            language: msg.language || 'code',
            engineLabel: 'room-broadcast',
            requesterName,
            isSelf,
          });
        }
      } else if (msg.type === 'exec:stdout') {
        if (msg.chunk) {
          terminalRef.current?.appendStreamChunk('stdout', msg.chunk);
        }
      } else if (msg.type === 'exec:stderr') {
        if (msg.chunk) {
          terminalRef.current?.appendStreamChunk('stderr', msg.chunk);
        }
      } else if (msg.type === 'exec:done' && msg.result) {
        terminalRef.current?.finishStream({
          status: msg.result.status,
          exitCode: msg.result.exitCode,
          durationMs: msg.result.durationMs,
          memoryPeakMb: msg.result.metrics?.memoryPeakMb,
          engine: msg.result.engine,
        });
        setRunnerBanner((prev) =>
          prev && prev.jobId === msg.jobId
            ? {
                ...prev,
                status: msg.result!.status,
                durationMs: msg.result!.durationMs,
                exitCode: msg.result!.exitCode,
              }
            : prev,
        );
        startedJobsRef.current.delete(msg.jobId);
        setIsRunning(false);
      } else if (msg.type === 'exec:error') {
        terminalRef.current?.finishStream({
          status: 'error',
          exitCode: 1,
          durationMs: 0,
          error: msg.error || 'Execution stream error',
        });
        setRunnerBanner((prev) =>
          prev && prev.jobId === msg.jobId
            ? { ...prev, status: 'error', exitCode: 1, durationMs: 0 }
            : prev,
        );
        startedJobsRef.current.delete(msg.jobId);
        setIsRunning(false);
      }
    },
    [terminalRef],
  );

  const handlePtyEvent = useCallback(
    (msg: PtyStreamEvent) => {
      const requesterName = msg.requesterName || 'Collaborator';
      const requesterColor = msg.requesterColor || '#58a6ff';
      const isSelf = msg.requesterId === localRequesterIdRef.current;

      if (msg.type === 'pty:started' && msg.session) {
        activePtySessionRef.current = msg.session.sessionId;
        setIsRunning(true);
        setIsInteractive(msg.session.status === 'running');
        setRunnerBanner({
          jobId: msg.session.sessionId,
          requesterName,
          requesterColor,
          language: msg.session.language,
          status: 'running',
          isSelf,
        });
        terminalRef.current?.startStream({
          jobId: msg.session.sessionId,
          language: msg.session.language,
          engineLabel: msg.session.engine || 'interactive-pty',
          requesterName,
          isSelf,
        });
        terminalRef.current?.focus();
      } else if (msg.type === 'pty:data') {
        if (msg.data) {
          terminalRef.current?.write(msg.data);
        }
      } else if (msg.type === 'pty:lock') {
        const nextLock = msg.lock ?? null;
        setInputLock(nextLock);
        if (!nextLock || nextLock.holderId === localRequesterIdRef.current) {
          setLockNotice(null);
        }
      } else if (msg.type === 'pty:lock_denied') {
        const blockingLock = msg.lock ?? null;
        setInputLock(blockingLock);
        const holder = blockingLock?.holderName || 'another peer';
        showLockNotice(`Input locked by ${holder} — click Take Control to type`);
      } else if (msg.type === 'pty:exit') {
        const exitCode = msg.exitCode ?? 0;
        const status: 'success' | 'error' | 'timeout' = msg.timedOut
          ? 'timeout'
          : exitCode === 0
            ? 'success'
            : 'error';

        terminalRef.current?.finishStream({
          status,
          exitCode,
          durationMs: msg.durationMs ?? 0,
          engine: 'interactive-pty',
        });

        setRunnerBanner((prev) =>
          prev && (!msg.sessionId || prev.jobId === msg.sessionId)
            ? { ...prev, status, durationMs: msg.durationMs ?? 0, exitCode }
            : prev,
        );
        activePtySessionRef.current = null;
        setInputLock(null);
        setLockNotice(null);
        setIsInteractive(false);
        setIsRunning(false);
      } else if (msg.type === 'pty:error') {
        terminalRef.current?.finishStream({
          status: 'error',
          exitCode: 1,
          durationMs: 0,
          error: msg.error || 'Interactive PTY error',
        });
        activePtySessionRef.current = null;
        setInputLock(null);
        setLockNotice(null);
        setIsInteractive(false);
        setIsRunning(false);
      }
    },
    [showLockNotice, terminalRef],
  );

  const connectExecSocket = useCallback((): Promise<WebSocket> => {
    const existing = execWsRef.current;
    if (existing && existing.readyState === WebSocket.OPEN) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        buildRoomWsUrl('/ws/exec', import.meta.env.VITE_EXEC_WS_URL, roomId),
      );
      execWsRef.current = ws;

      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('WebSocket execution stream connection timed out'));
      }, 4000);

      ws.onopen = () => {
        clearTimeout(timeout);
        ws.send(JSON.stringify({ type: 'joinRoom', roomId }));
        resolve(ws);
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Unable to connect to execution stream WebSocket'));
      };

      ws.onmessage = (event) => {
        try {
          handleExecEvent(JSON.parse(String(event.data)) as ExecStreamEvent);
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (execWsRef.current === ws) {
          execWsRef.current = null;
        }
      };
    });
  }, [handleExecEvent, roomId]);

  const connectPtySocket = useCallback((): Promise<WebSocket> => {
    const existing = ptyWsRef.current;
    if (existing && existing.readyState === WebSocket.OPEN) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        buildRoomWsUrl('/ws/pty', import.meta.env.VITE_PTY_WS_URL, roomId),
      );
      ptyWsRef.current = ws;

      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('WebSocket PTY connection timed out'));
      }, 4000);

      ws.onopen = () => {
        clearTimeout(timeout);
        ws.send(JSON.stringify({ type: 'joinRoom', roomId, peerId: localRequesterIdRef.current }));
        resolve(ws);
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Unable to connect to PTY WebSocket'));
      };

      ws.onmessage = (event) => {
        try {
          handlePtyEvent(JSON.parse(String(event.data)) as PtyStreamEvent);
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (ptyWsRef.current === ws) {
          ptyWsRef.current = null;
        }
        setInputLock(null);
        setIsInteractive(false);
      };
    });
  }, [handlePtyEvent, roomId]);

  // Re-identify peer on open PTY socket if Yjs clientId arrives or user updates display name
  useEffect(() => {
    const ws = ptyWsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'joinRoom', roomId, peerId: localRequesterId }));
    }
  }, [localRequesterId, roomId]);

  // Connect proactively on room entry so passive peers receive room execution & PTY broadcasts live
  useEffect(() => {
    void connectExecSocket().catch(() => {});
    void connectPtySocket().catch(() => {});

    return () => {
      if (lockNoticeTimerRef.current) {
        clearTimeout(lockNoticeTimerRef.current);
      }
      if (execWsRef.current) {
        execWsRef.current.close();
        execWsRef.current = null;
      }
      if (ptyWsRef.current) {
        ptyWsRef.current.close();
        ptyWsRef.current = null;
      }
    };
  }, [connectExecSocket, connectPtySocket]);

  const runLocalFallback = useCallback(
    (code: string, language: SupportedLanguage) => {
      const fallbackJobId = 'local-eval';
      setRunnerBanner({
        jobId: fallbackJobId,
        requesterName: userName,
        requesterColor: userColor,
        language,
        status: 'running',
        isSelf: true,
      });

      if (language !== 'javascript') {
        const label = getLanguageOption(language).label;
        terminalRef.current?.printRunOutput({
          status: 'error',
          duration: 0,
          logs: [],
          error: `Gateway unavailable: ${label} execution requires the Choreo server & runner daemon.`,
        });
        setRunnerBanner({
          jobId: fallbackJobId,
          requesterName: userName,
          requesterColor: userColor,
          language,
          status: 'error',
          durationMs: 0,
          exitCode: 1,
          isSelf: true,
        });
        setIsRunning(false);
        return;
      }

      const logs: Array<{ type: 'log' | 'err' | 'warn'; text: string }> = [];
      const fakeConsole = {
        log: (...args: unknown[]) => logs.push({ type: 'log', text: args.map(String).join(' ') }),
        error: (...args: unknown[]) => logs.push({ type: 'err', text: args.map(String).join(' ') }),
        warn: (...args: unknown[]) => logs.push({ type: 'warn', text: args.map(String).join(' ') }),
      };

      const startTime = performance.now();
      try {
        const fn = new Function('console', code);
        fn(fakeConsole);
        const duration = Math.round(performance.now() - startTime);
        terminalRef.current?.printRunOutput({
          status: 'success',
          duration,
          logs,
        });
        setRunnerBanner({
          jobId: fallbackJobId,
          requesterName: userName,
          requesterColor: userColor,
          language,
          status: 'success',
          durationMs: duration,
          exitCode: 0,
          isSelf: true,
        });
      } catch (err) {
        const duration = Math.round(performance.now() - startTime);
        terminalRef.current?.printRunOutput({
          status: 'error',
          duration,
          logs,
          error: err instanceof Error ? err.message : String(err),
        });
        setRunnerBanner({
          jobId: fallbackJobId,
          requesterName: userName,
          requesterColor: userColor,
          language,
          status: 'error',
          durationMs: duration,
          exitCode: 1,
          isSelf: true,
        });
      } finally {
        setIsRunning(false);
      }
    },
    [terminalRef, userColor, userName],
  );

  const execute = useCallback(
    async ({ language, code }: ExecuteOptions) => {
      if (isRunning) return;
      setIsRunning(true);

      if (interactiveMode) {
        try {
          const ptyWs = await connectPtySocket();
          const dims = terminalRef.current?.getDimensions() ?? { cols: 80, rows: 24 };
          ptyWs.send(
            JSON.stringify({
              type: 'pty:start',
              roomId,
              language,
              code,
              cols: dims.cols,
              rows: dims.rows,
              requesterId: localRequesterId,
              requesterName: userName,
              requesterColor: userColor,
            }),
          );
          return;
        } catch {
          // Fall through to batch /api/run -> local JS fallback
        }
      }

      try {
        await connectExecSocket();
        const res = await fetch('/api/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            language,
            code,
            roomId,
            requesterId: localRequesterId,
            requesterName: userName,
            requesterColor: userColor,
            stream: true,
          }),
        });

        if (!res.ok) {
          throw new Error(`Gateway returned HTTP ${res.status}`);
        }
      } catch {
        runLocalFallback(code, language);
      }
    },
    [
      connectExecSocket,
      connectPtySocket,
      interactiveMode,
      isRunning,
      localRequesterId,
      roomId,
      runLocalFallback,
      terminalRef,
      userColor,
      userName,
    ],
  );

  const sendTerminalInput = useCallback(
    (data: string) => {
      const ws = ptyWsRef.current;
      if (!isInteractiveRef.current || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const activeLock = inputLockRef.current;
      if (activeLock && activeLock.holderId !== localRequesterIdRef.current) {
        showLockNotice(`Input locked by ${activeLock.holderName} — click Take Control to type`);
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'pty:input',
          roomId,
          sessionId: activePtySessionRef.current,
          peerId: localRequesterIdRef.current,
          peerName: userName,
          peerColor: userColor,
          data,
        }),
      );
    },
    [roomId, showLockNotice, userColor, userName],
  );

  const sendTerminalResize = useCallback(
    (cols: number, rows: number) => {
      const ws = ptyWsRef.current;
      if (!isInteractiveRef.current || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'pty:resize',
          roomId,
          sessionId: activePtySessionRef.current,
          cols,
          rows,
        }),
      );
    },
    [roomId],
  );

  const sendInterrupt = useCallback(() => {
    const ws = ptyWsRef.current;
    if (!isInteractiveRef.current || !ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const activeLock = inputLockRef.current;
    if (activeLock && activeLock.holderId !== localRequesterIdRef.current) {
      showLockNotice(`Input locked by ${activeLock.holderName} — click Take Control first`);
      return;
    }
    ws.send(
      JSON.stringify({
        type: 'pty:signal',
        roomId,
        sessionId: activePtySessionRef.current,
        peerId: localRequesterIdRef.current,
        peerName: userName,
        peerColor: userColor,
        signal: 'SIGINT',
      }),
    );
  }, [roomId, showLockNotice, userColor, userName]);

  const acquireInputLock = useCallback(
    (force = true) => {
      const ws = ptyWsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: 'pty:lock:acquire',
          roomId,
          peerId: localRequesterIdRef.current,
          peerName: userName,
          peerColor: userColor,
          force,
        }),
      );
      terminalRef.current?.focus();
    },
    [roomId, terminalRef, userColor, userName],
  );

  const releaseInputLock = useCallback(() => {
    const ws = ptyWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'pty:lock:release',
        roomId,
        peerId: localRequesterIdRef.current,
      }),
    );
  }, [roomId]);

  const toggleInteractiveMode = useCallback(() => {
    setInteractiveMode((prev) => !prev);
  }, []);

  const dismissBanner = useCallback(() => {
    setRunnerBanner(null);
  }, []);

  return {
    isRunning,
    isInteractive,
    interactiveMode,
    inputLock,
    lockNotice,
    localPeerId: localRequesterId,
    toggleInteractiveMode,
    sendTerminalInput,
    sendTerminalResize,
    sendInterrupt,
    acquireInputLock,
    releaseInputLock,
    runnerBanner,
    dismissBanner,
    execute,
  };
}
