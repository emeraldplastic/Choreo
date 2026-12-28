import { useEffect, useRef, useState, useCallback, useImperativeHandle, forwardRef } from 'react';
import { Terminal } from 'xterm';
import { FitAddon } from 'xterm-addon-fit';
import 'xterm/css/xterm.css';
import { resolveTerminalLockView, type TerminalInputLock } from '../utils/terminalLock';

export interface RunLog {
  type: 'log' | 'err' | 'warn';
  text: string;
}

export interface RunResult {
  status: 'success' | 'error' | 'timeout';
  duration: number;
  logs: RunLog[];
  error?: string;
  exitCode?: number;
  memoryPeakMb?: number;
}

export interface StreamStartMeta {
  jobId: string;
  language: string;
  engineLabel?: string;
  requesterName?: string;
  isSelf?: boolean;
}

export interface StreamFinishMeta {
  status: 'success' | 'error' | 'timeout';
  exitCode: number;
  durationMs: number;
  memoryPeakMb?: number;
  engine?: string;
  error?: string;
}

export interface RunnerBannerInfo {
  jobId: string;
  requesterName: string;
  requesterColor: string;
  language: string;
  status: 'running' | 'success' | 'error' | 'timeout';
  durationMs?: number;
  exitCode?: number;
  isSelf: boolean;
}

export interface TerminalPanelRef {
  printRunOutput: (result: RunResult) => void;
  startStream: (meta: StreamStartMeta) => void;
  appendStreamChunk: (stream: 'stdout' | 'stderr', chunk: string) => void;
  finishStream: (meta: StreamFinishMeta) => void;
  getDimensions: () => { cols: number; rows: number };
  focus: () => void;
  clear: () => void;
  reset: () => void;
  write: (data: string) => void;
  writeln: (data: string) => void;
}

interface TerminalPanelProps {
  isRunning?: boolean;
  isInteractive?: boolean;
  interactiveMode?: boolean;
  inputLock?: TerminalInputLock | null;
  localPeerId?: string | null;
  lockNotice?: string | null;
  onToggleInteractiveMode?: () => void;
  onTerminalInput?: (data: string) => void;
  onTerminalResize?: (cols: number, rows: number) => void;
  onInterrupt?: () => void;
  onTakeControl?: () => void;
  onReleaseControl?: () => void;
  runnerBanner?: RunnerBannerInfo | null;
  onDismissBanner?: () => void;
  onClear?: () => void;
}

type PanelHeight = 'collapsed' | 'normal' | 'expanded';

export const TerminalPanel = forwardRef<TerminalPanelRef, TerminalPanelProps>(function TerminalPanel(
  {
    isRunning = false,
    isInteractive = false,
    interactiveMode = true,
    inputLock = null,
    localPeerId = null,
    lockNotice = null,
    onToggleInteractiveMode,
    onTerminalInput,
    onTerminalResize,
    onInterrupt,
    onTakeControl,
    onReleaseControl,
    runnerBanner = null,
    onDismissBanner,
    onClear,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const onTerminalInputRef = useRef(onTerminalInput);
  onTerminalInputRef.current = onTerminalInput;
  const onTerminalResizeRef = useRef(onTerminalResize);
  onTerminalResizeRef.current = onTerminalResize;

  const [panelState, setPanelState] = useState<PanelHeight>('normal');
  const [copied, setCopied] = useState(false);
  const [lineCount, setLineCount] = useState(0);
  const lockView = resolveTerminalLockView(inputLock, localPeerId, isInteractive);

  const printBanner = useCallback((term: Terminal) => {
    term.writeln('\x1b[1;35m╭─────────────────────────────────────────────────────────────╮\x1b[0m');
    term.writeln('\x1b[1;35m│\x1b[0m  \x1b[1;36m🎭 Choreo Interactive Terminal\x1b[0m \x1b[90mv0.4.0\x1b[0m                     \x1b[1;35m│\x1b[0m');
    term.writeln('\x1b[1;35m│\x1b[0m  \x1b[90mBidirectional PTY multiplexer & room execution stream\x1b[0m      \x1b[1;35m│\x1b[0m');
    term.writeln('\x1b[1;35m╰─────────────────────────────────────────────────────────────╯\x1b[0m');
    term.writeln('\x1b[90mClick \x1b[1;32m▶ Run\x1b[90m to execute code and interact via live stdin.\x1b[0m');
    term.writeln('');
  }, []);

  const handleClear = useCallback(() => {
    if (termRef.current) {
      termRef.current.clear();
      setLineCount(0);
      onClear?.();
    }
  }, [onClear]);

  const handleReset = useCallback(() => {
    if (termRef.current) {
      termRef.current.reset();
      printBanner(termRef.current);
      setLineCount(0);
      onClear?.();
    }
  }, [printBanner, onClear]);

  const handleCopy = useCallback(() => {
    if (!termRef.current) return;
    const term = termRef.current;
    let fullText = '';
    const buffer = term.buffer.active;
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (line) {
        fullText += line.translateToString(true) + '\n';
      }
    }
    const trimmed = fullText.trimEnd();
    if (trimmed) {
      navigator.clipboard.writeText(trimmed);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, []);

  // Expose buffered & streaming methods to parent via ref
  useImperativeHandle(
    ref,
    () => ({
      startStream: (meta: StreamStartMeta) => {
        const term = termRef.current;
        if (!term) return;
        const timeStr = new Date().toLocaleTimeString();
        const actor = meta.requesterName
          ? ` \x1b[1;35m· Ran by ${meta.requesterName}${meta.isSelf ? ' (You)' : ''}\x1b[0m`
          : '';
        const engine = meta.engineLabel ? ` \x1b[90m[${meta.engineLabel}]\x1b[0m` : '';
        term.writeln(
          `\x1b[90m[${timeStr}]\x1b[0m \x1b[1;34m▶ Running ${meta.language}\x1b[0m${actor} \x1b[90m(${meta.jobId})\x1b[0m${engine}`,
        );
        setLineCount((prev) => prev + 1);
      },
      appendStreamChunk: (stream: 'stdout' | 'stderr', chunk: string) => {
        const term = termRef.current;
        if (!term || !chunk) return;
        if (stream === 'stderr') {
          term.write(`\x1b[31m${chunk}\x1b[0m`);
        } else {
          term.write(chunk);
        }
        const chunkLines = chunk.split('\n').length - 1;
        setLineCount((prev) => prev + Math.max(1, chunkLines));
      },
      finishStream: (meta: StreamFinishMeta) => {
        const term = termRef.current;
        if (!term) return;
        term.writeln('');
        const memInfo =
          meta.memoryPeakMb && meta.memoryPeakMb > 0 ? ` · ${meta.memoryPeakMb}MB peak` : '';
        const engineInfo = meta.engine ? ` · ${meta.engine}` : '';

        if (meta.status === 'timeout') {
          term.writeln(
            `\x1b[1;33m⏱ Execution timed out (code ${meta.exitCode})\x1b[0m \x1b[90m(${meta.durationMs}ms${memInfo}${engineInfo})\x1b[0m\r\n`,
          );
        } else if (meta.status === 'error') {
          if (meta.error) {
            term.writeln(`\x1b[1;41;37m ERROR \x1b[0m \x1b[31m${meta.error}\x1b[0m`);
          }
          term.writeln(
            `\x1b[1;31m✖ Process exited with code ${meta.exitCode}\x1b[0m \x1b[90m(${meta.durationMs}ms${memInfo}${engineInfo})\x1b[0m\r\n`,
          );
        } else {
          term.writeln(
            `\x1b[1;32m✔ Process exited successfully (code 0)\x1b[0m \x1b[90m(${meta.durationMs}ms${memInfo}${engineInfo})\x1b[0m\r\n`,
          );
        }
        setLineCount((prev) => prev + 1);
      },
      printRunOutput: (result: RunResult) => {
        const term = termRef.current;
        if (!term) return;

        const timeStr = new Date().toLocaleTimeString();
        term.writeln(`\x1b[90m[${timeStr}]\x1b[0m \x1b[1;34m▶ Execution started...\x1b[0m`);

        if (result.logs.length === 0 && !result.error) {
          term.writeln('\x1b[90m(no output produced)\x1b[0m');
        }

        result.logs.forEach((log) => {
          if (log.type === 'err') {
            term.writeln(`\x1b[1;31m[ERR]\x1b[0m \x1b[31m${log.text}\x1b[0m`);
          } else if (log.type === 'warn') {
            term.writeln(`\x1b[1;33m[WARN]\x1b[0m \x1b[33m${log.text}\x1b[0m`);
          } else {
            term.writeln(`\x1b[37m${log.text}\x1b[0m`);
          }
        });

        if (result.status === 'error' && result.error) {
          term.writeln(`\x1b[1;41;37m ERROR \x1b[0m \x1b[31m${result.error}\x1b[0m`);
          term.writeln(
            `\x1b[1;31m✖ Process terminated with error\x1b[0m \x1b[90m(${result.duration}ms)\x1b[0m\r\n`,
          );
        } else {
          term.writeln(
            `\x1b[1;32m✔ Process exited successfully (code 0)\x1b[0m \x1b[90m(${result.duration}ms)\x1b[0m\r\n`,
          );
        }

        setLineCount((prev) => prev + result.logs.length + 3);
      },
      getDimensions: () => ({
        cols: termRef.current?.cols ?? 80,
        rows: termRef.current?.rows ?? 24,
      }),
      focus: () => termRef.current?.focus(),
      clear: handleClear,
      reset: handleReset,
      write: (data: string) => {
        if (!termRef.current || !data) return;
        termRef.current.write(data);
        setLineCount((prev) => prev + 1);
      },
      writeln: (data: string) => termRef.current?.writeln(data),
    }),
    [handleClear, handleReset],
  );

  // Initialize xterm and wire bidirectional stdin (onData) & resize (onResize)
  useEffect(() => {
    if (!containerRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 13,
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
      lineHeight: 1.35,
      theme: {
        background: '#0d1117',
        foreground: '#e6edf3',
        cursor: '#58a6ff',
        cursorAccent: '#0d1117',
        selectionBackground: '#264f78',
        black: '#484f58',
        red: '#ff7b72',
        green: '#3fb950',
        yellow: '#d29922',
        blue: '#58a6ff',
        magenta: '#bc8cff',
        cyan: '#39c5cf',
        white: '#b1bac4',
        brightBlack: '#6e7681',
        brightRed: '#ffa198',
        brightGreen: '#56d364',
        brightYellow: '#e3b341',
        brightBlue: '#79c0ff',
        brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd',
        brightWhite: '#ffffff',
      },
      convertEol: true,
      scrollback: 5000,
      allowTransparency: false,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    term.open(containerRef.current);
    termRef.current = term;
    fitAddonRef.current = fitAddon;

    printBanner(term);

    const dataDisp = term.onData((data) => {
      onTerminalInputRef.current?.(data);
    });

    const resizeDisp = term.onResize(({ cols, rows }) => {
      onTerminalResizeRef.current?.(cols, rows);
    });

    const fitTimer = setTimeout(() => {
      try {
        fitAddon.fit();
      } catch {
        // ignore
      }
    }, 50);

    const observer = new ResizeObserver(() => {
      try {
        fitAddon.fit();
      } catch {
        // ignore
      }
    });
    observer.observe(containerRef.current);

    return () => {
      clearTimeout(fitTimer);
      observer.disconnect();
      dataDisp.dispose();
      resizeDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [printBanner]);

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        fitAddonRef.current?.fit();
      } catch {
        // ignore
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [panelState, runnerBanner]);

  return (
    <div className={`terminal-drawer ${panelState}`}>
      {/* Drawer Header */}
      <div className="terminal-header">
        <div className="terminal-header-left">
          <span className="terminal-title">⬡ Terminal</span>
          <span className={`terminal-status-badge ${isRunning ? 'running' : 'idle'}`}>
            <span className="status-indicator-dot" />
            {isInteractive ? 'Interactive PTY' : isRunning ? 'Running...' : 'Idle'}
          </span>
          {onToggleInteractiveMode && (
            <button
              type="button"
              className={`terminal-mode-btn ${interactiveMode ? 'active' : ''}`}
              onClick={onToggleInteractiveMode}
              title={
                interactiveMode
                  ? 'Interactive PTY mode enabled (click to switch to batch run)'
                  : 'Batch run mode (click to enable interactive PTY stdin)'
              }
            >
              {interactiveMode ? '⚡ PTY Stdin' : '⏻ Batch'}
            </button>
          )}
          {isInteractive && (
            <span
              className={`terminal-lock-pill ownership-${lockView.ownership}`}
              title={
                lockView.ownership === 'other'
                  ? 'Another collaborator holds terminal input control'
                  : lockView.ownership === 'self'
                    ? 'You currently own terminal stdin control'
                    : 'Any peer can type or claim terminal control'
              }
            >
              <span
                className="terminal-lock-dot"
                style={lockView.holderColor ? { backgroundColor: lockView.holderColor } : undefined}
              />
              {lockView.label}
            </span>
          )}
          {isInteractive && lockView.canTakeControl && onTakeControl && (
            <button
              type="button"
              className="terminal-take-control-btn"
              onClick={onTakeControl}
              title={
                lockView.ownership === 'other'
                  ? 'Take terminal input control from current holder'
                  : 'Claim terminal input control'
              }
            >
              {lockView.ownership === 'other' ? 'Take Control' : 'Claim Input'}
            </button>
          )}
          {isInteractive && lockView.canReleaseControl && onReleaseControl && (
            <button
              type="button"
              className="terminal-release-lock-btn"
              onClick={onReleaseControl}
              title="Release terminal input lock so peers can type"
            >
              Release Lock
            </button>
          )}
          {lineCount > 0 && (
            <span className="terminal-meta">{lineCount} events</span>
          )}
        </div>

        <div className="terminal-header-right">
          {isInteractive && onInterrupt && (
            <button
              type="button"
              className="terminal-stop-btn"
              onClick={onInterrupt}
              disabled={!lockView.canType}
              title={
                lockView.canType
                  ? 'Send SIGINT (Ctrl+C) to interactive session'
                  : `${lockView.label} — take control to send Ctrl+C`
              }
            >
              ■ Ctrl+C
            </button>
          )}
          <button
            type="button"
            className="terminal-action-btn"
            onClick={handleCopy}
            title="Copy terminal buffer to clipboard"
          >
            {copied ? '✓ Copied' : '📋 Copy'}
          </button>
          <button
            type="button"
            className="terminal-action-btn"
            onClick={handleClear}
            title="Clear terminal buffer"
          >
            ⌫ Clear
          </button>
          <button
            type="button"
            className="terminal-action-btn"
            onClick={handleReset}
            title="Reset terminal"
          >
            ↺ Reset
          </button>

          {/* Size Controls */}
          <div className="terminal-size-controls">
            <button
              type="button"
              className={`size-btn ${panelState === 'collapsed' ? 'active' : ''}`}
              onClick={() => setPanelState(panelState === 'collapsed' ? 'normal' : 'collapsed')}
              title={panelState === 'collapsed' ? 'Expand drawer' : 'Minimize drawer'}
            >
              {panelState === 'collapsed' ? '▲' : '▼'}
            </button>
            <button
              type="button"
              className={`size-btn ${panelState === 'expanded' ? 'active' : ''}`}
              onClick={() => setPanelState(panelState === 'expanded' ? 'normal' : 'expanded')}
              title={panelState === 'expanded' ? 'Restore size' : 'Maximize drawer'}
            >
              {panelState === 'expanded' ? '⤢' : '⤡'}
            </button>
          </div>
        </div>
      </div>

      {/* Room-Wide Execution Attribution Banner */}
      {runnerBanner && panelState !== 'collapsed' && (
        <div className={`runner-banner status-${runnerBanner.status}`}>
          <div className="runner-banner-left">
            <span
              className="runner-avatar-dot"
              style={{ backgroundColor: runnerBanner.requesterColor }}
            >
              {runnerBanner.requesterName.charAt(0).toUpperCase()}
            </span>
            <span className="runner-banner-text">
              Ran by <strong>{runnerBanner.requesterName}</strong>
              {runnerBanner.isSelf && <span className="runner-you-tag">You</span>}
            </span>
            <span className="runner-lang-pill">{runnerBanner.language}</span>
          </div>
          <div className="runner-banner-right">
            <span className="runner-outcome-pill">
              {runnerBanner.status === 'running'
                ? isInteractive
                  ? 'Interactive TTY active (type in terminal)...'
                  : 'Streaming output...'
                : runnerBanner.status === 'timeout'
                  ? `Timed out (${runnerBanner.durationMs ?? 0}ms)`
                  : runnerBanner.status === 'error'
                    ? `Exit ${runnerBanner.exitCode ?? 1} (${runnerBanner.durationMs ?? 0}ms)`
                    : `Exit 0 (${runnerBanner.durationMs ?? 0}ms)`}
            </span>
            {onDismissBanner && (
              <button
                type="button"
                className="runner-banner-dismiss"
                onClick={onDismissBanner}
                title="Dismiss notification"
              >
                ✕
              </button>
            )}
          </div>
        </div>
      )}

      {/* Terminal Input Lock Warning Notice */}
      {lockNotice && panelState !== 'collapsed' && (
        <div className="terminal-lock-notice" role="status">
          <span>🔒 {lockNotice}</span>
          {onTakeControl && (
            <button
              type="button"
              className="terminal-take-control-btn"
              onClick={onTakeControl}
            >
              Take Control
            </button>
          )}
        </div>
      )}

      {/* Terminal Canvas Container */}
      <div
        ref={containerRef}
        className={`terminal-canvas-container ${panelState === 'collapsed' ? 'hidden' : ''} ${
          isInteractive && lockView.ownership === 'other' ? 'input-locked' : ''
        }`}
      />
    </div>
  );
});
