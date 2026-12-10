import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunnerBannerInfo, TerminalPanelRef } from '../components/TerminalPanel';
import { getLanguageOption, type SupportedLanguage } from '../constants/languages';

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

function getExecWsUrl(roomId: string): string {
  const base =
    import.meta.env.VITE_EXEC_WS_URL ||
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/exec`;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}roomId=${encodeURIComponent(roomId)}`;
}

export function useExecutionStream(
  terminalRef: React.RefObject<TerminalPanelRef | null>,
  { roomId, userName, userColor, clientId }: UseExecutionStreamOptions,
) {
  const [isRunning, setIsRunning] = useState(false);
  const [runnerBanner, setRunnerBanner] = useState<RunnerBannerInfo | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const startedJobsRef = useRef<Set<string>>(new Set());
  const localRequesterId = clientId ? String(clientId) : userName;
  const localRequesterIdRef = useRef(localRequesterId);
  localRequesterIdRef.current = localRequesterId;

  const handleStreamEvent = useCallback(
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

  const connectRoomSocket = useCallback((): Promise<WebSocket> => {
    const existing = wsRef.current;
    if (existing && existing.readyState === WebSocket.OPEN) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(getExecWsUrl(roomId));
      wsRef.current = ws;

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
          const msg = JSON.parse(String(event.data)) as ExecStreamEvent;
          handleStreamEvent(msg);
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
      };
    });
  }, [handleStreamEvent, roomId]);

  // Connect proactively on room entry so passive peers receive room broadcasts live
  useEffect(() => {
    void connectRoomSocket().catch(() => {
      // Gateway may be offline during standalone frontend dev
    });

    return () => {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [connectRoomSocket]);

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

      try {
        await connectRoomSocket();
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
        // Fallback to local browser JS evaluation when gateway/runner stack is offline
        runLocalFallback(code, language);
      }
    },
    [connectRoomSocket, isRunning, localRequesterId, roomId, runLocalFallback, userColor, userName],
  );

  const dismissBanner = useCallback(() => {
    setRunnerBanner(null);
  }, []);

  return {
    isRunning,
    runnerBanner,
    dismissBanner,
    execute,
  };
}
