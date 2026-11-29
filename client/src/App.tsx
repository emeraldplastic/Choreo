import { useState, useCallback, useRef } from 'react';
import { Editor } from './components/Editor';
import { TerminalPanel, TerminalPanelRef } from './components/TerminalPanel';
import { Header } from './components/Header';
import { useCollaboration } from './hooks/useCollaboration';

export function App() {
  const [code, setCode] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [language, setLanguage] = useState<'javascript' | 'python'>('javascript');
  const terminalRef = useRef<TerminalPanelRef>(null);

  const {
    ydoc,
    provider,
    peers,
    connected,
    roomId,
    userName,
    userColor,
    updateUserName,
    updateUserColor,
    setLocalTyping,
  } = useCollaboration();

  const handleDocChange = useCallback((value: string) => {
    setCode(value);
  }, []);

  const handleRun = () => {
    if (isRunning) return;
    setIsRunning(true);

    const logs: Array<{ type: 'log' | 'err' | 'warn'; text: string }> = [];
    const fakeConsole = {
      log: (...args: unknown[]) => logs.push({ type: 'log', text: args.map(String).join(' ') }),
      error: (...args: unknown[]) => logs.push({ type: 'err', text: args.map(String).join(' ') }),
      warn: (...args: unknown[]) => logs.push({ type: 'warn', text: args.map(String).join(' ') }),
    };

    // Read latest content from the shared Y.Doc
    const currentCode = ydoc.current
      ? ydoc.current.getText('codemirror').toString()
      : code;

    const startTime = performance.now();

    try {
      const fn = new Function('console', currentCode);
      fn(fakeConsole);
      const duration = Math.round(performance.now() - startTime);

      terminalRef.current?.printRunOutput({
        status: 'success',
        duration,
        logs,
      });
    } catch (err) {
      const duration = Math.round(performance.now() - startTime);
      terminalRef.current?.printRunOutput({
        status: 'error',
        duration,
        logs,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsRunning(false);
    }
  };

  return (
    <div className="app">
      <Header
        language={language}
        onLanguageChange={setLanguage}
        onRun={handleRun}
        connected={connected}
        peers={peers}
        roomId={roomId}
        userName={userName}
        userColor={userColor}
        onUpdateUserName={updateUserName}
        onUpdateUserColor={updateUserColor}
      />
      <main className="workspace">
        <Editor
          language={language}
          ydoc={ydoc}
          provider={provider}
          onDocChange={handleDocChange}
          onTyping={setLocalTyping}
        />
        <TerminalPanel ref={terminalRef} isRunning={isRunning} />
      </main>
    </div>
  );
}
