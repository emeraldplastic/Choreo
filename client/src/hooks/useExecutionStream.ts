import { useCallback, useEffect, useRef, useState } from 'react';
import type { TerminalPanelRef } from '../components/TerminalPanel';

interface ExecuteOptions {
  language: 'javascript' | 'python';
  code: string;
  roomId?: string;
  requesterId?: string;
}

interface ExecStreamEvent {
  type: string;
  jobId?: string;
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

function getExecWsUrl(): string {
  const base =
    import.meta.env.VITE_EXEC_WS_URL ||
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/exec`;
  return base;
}

export function useExecutionStream(terminalRef: React.RefObject<TerminalPanelRef | null>) {
  const [isRunning, setIsRunning] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const activeJobRef = useRef<string | null>(null);
  const startedJobRef = useRef<boolean>(false);

  const ensureSocket = useCallback((): Promise<WebSocket> => {
    const existing = wsRef.current;
    if (existing && existing.readyState === WebSocket.OPEN) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(getExecWsUrl());
      wsRef.current = ws;

      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('WebSocket execution stream connection timed out'));
      }, 4000);

      ws.onopen = () => {
        clearTimeout(timeout);
        resolve(ws);
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Unable to connect to execution stream WebSocket'));
      };

      ws.onmessage = (event) => {
        let msg: ExecStreamEvent;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }

        if (!msg.jobId || msg.jobId !== activeJobRef.current) return;

        if (msg.type === 'exec:started' && !startedJobRef.current) {
          startedJobRef.current = true;
          terminalRef.current?.startStream({
            jobId: msg.jobId,
            language: msg.language || 'code',
            engineLabel: 'gateway-stream',
          });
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
          activeJobRef.current = null;
          setIsRunning(false);
        } else if (msg.type === 'exec:error') {
          terminalRef.current?.finishStream({
            status: 'error',
            exitCode: 1,
            durationMs: 0,
            error: msg.error || 'Execution stream error',
          });
          activeJobRef.current = null;
          setIsRunning(false);
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
      };
    });
  }, [terminalRef]);

  useEffect(() => {
    return () => {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, []);

  const runLocalFallback = useCallback(
    (code: string, language: 'javascript' | 'python') => {
      if (language !== 'javascript') {
        terminalRef.current?.printRunOutput({
          status: 'error',
          duration: 0,
          logs: [],
          error: 'Gateway unavailable: Python execution requires the Choreo server & runner daemon.',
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
        terminalRef.current?.printRunOutput({
          status: 'success',
          duration: Math.round(performance.now() - startTime),
          logs,
        });
      } catch (err) {
        terminalRef.current?.printRunOutput({
          status: 'error',
          duration: Math.round(performance.now() - startTime),
          logs,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setIsRunning(false);
      }
    },
    [terminalRef],
  );

  const execute = useCallback(
    async ({ language, code, roomId, requesterId }: ExecuteOptions) => {
      if (isRunning) return;
      setIsRunning(true);
      startedJobRef.current = false;

      try {
        const ws = await ensureSocket();
        const res = await fetch('/api/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            language,
            code,
            roomId,
            requesterId,
            stream: true,
          }),
        });

        if (!res.ok) {
          throw new Error(`Gateway returned HTTP ${res.status}`);
        }

        const data = (await res.json()) as { jobId: string };
        activeJobRef.current = data.jobId;
        ws.send(JSON.stringify({ type: 'subscribe', jobId: data.jobId }));
      } catch {
        // Fallback to local browser JS evaluation when gateway/runner stack is offline
        runLocalFallback(code, language);
      }
    },
    [ensureSocket, isRunning, runLocalFallback],
  );

  return {
    isRunning,
    execute,
  };
}
