import { useState, useCallback, useRef } from 'react';
import { Editor } from './components/Editor';
import { TerminalPanel, TerminalPanelRef } from './components/TerminalPanel';
import { Header } from './components/Header';
import { useCollaboration } from './hooks/useCollaboration';
import { useExecutionStream } from './hooks/useExecutionStream';

export function App() {
  const [code, setCode] = useState('');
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
    clientId,
    updateUserName,
    updateUserColor,
    setLocalTyping,
  } = useCollaboration();

  const { isRunning, runnerBanner, dismissBanner, execute } = useExecutionStream(terminalRef, {
    roomId,
    userName,
    userColor,
    clientId,
  });

  const handleDocChange = useCallback((value: string) => {
    setCode(value);
  }, []);

  const handleRun = () => {
    const currentCode = ydoc.current
      ? ydoc.current.getText('codemirror').toString()
      : code;

    void execute({
      language,
      code: currentCode,
    });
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
        <TerminalPanel
          ref={terminalRef}
          isRunning={isRunning}
          runnerBanner={runnerBanner}
          onDismissBanner={dismissBanner}
        />
      </main>
    </div>
  );
}
