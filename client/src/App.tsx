import { useState, useCallback, useRef } from 'react';
import { Editor } from './components/Editor';
import { FileTabs } from './components/FileTabs';
import { FileTree } from './components/FileTree';
import { TerminalPanel, TerminalPanelRef } from './components/TerminalPanel';
import { Header } from './components/Header';
import { useCollaboration } from './hooks/useCollaboration';
import { useExecutionStream } from './hooks/useExecutionStream';
import { useProjectFiles } from './hooks/useProjectFiles';
import { inferLanguageFromFileName } from './utils/projectFiles';

export function App() {
  const [code, setCode] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const terminalRef = useRef<TerminalPanelRef>(null);

  const {
    ydoc,
    provider,
    peers,
    connected,
    roomId,
    language,
    setSharedLanguage,
    userName,
    userColor,
    clientId,
    updateUserName,
    updateUserColor,
    setLocalTyping,
  } = useCollaboration();

  const {
    files,
    activeFile,
    activeYText,
    selectFile,
    createFile,
    renameFile,
    deleteFile,
    getActiveContent,
  } = useProjectFiles({
    ydoc,
    provider,
    language,
    connected,
  });

  const {
    isRunning,
    isInteractive,
    interactiveMode,
    inputLock,
    lockNotice,
    localPeerId,
    toggleInteractiveMode,
    sendTerminalInput,
    sendTerminalResize,
    sendInterrupt,
    acquireInputLock,
    releaseInputLock,
    runnerBanner,
    dismissBanner,
    execute,
  } = useExecutionStream(terminalRef, {
    roomId,
    userName,
    userColor,
    clientId,
  });

  const handleDocChange = useCallback((value: string) => {
    setCode(value);
  }, []);

  const handleSelectFile = useCallback(
    (fileName: string) => {
      selectFile(fileName);
      const inferred = inferLanguageFromFileName(fileName);
      if (inferred && inferred !== language) {
        setSharedLanguage(inferred);
      }
    },
    [language, selectFile, setSharedLanguage],
  );

  const handleRun = () => {
    const currentCode = activeYText ? getActiveContent() : code;
    const effectiveLanguage =
      (activeFile && inferLanguageFromFileName(activeFile)) || language;

    void execute({
      language: effectiveLanguage,
      code: currentCode,
    });
  };

  return (
    <div className="app">
      <Header
        language={language}
        onLanguageChange={setSharedLanguage}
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
        <div className="workspace-body">
          <FileTree
            files={files}
            activeFile={activeFile}
            isOpen={sidebarOpen}
            onSelectFile={handleSelectFile}
            onCreateFile={createFile}
            onRenameFile={renameFile}
            onDeleteFile={deleteFile}
          />
          <div className="editor-pane">
            <FileTabs
              files={files}
              activeFile={activeFile}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
              onSelectFile={handleSelectFile}
              onCreateFile={createFile}
              onDeleteFile={deleteFile}
            />
            <Editor
              language={language}
              activeFile={activeFile}
              activeYText={activeYText}
              ydoc={ydoc}
              provider={provider}
              onDocChange={handleDocChange}
              onTyping={setLocalTyping}
            />
          </div>
        </div>
        <TerminalPanel
          ref={terminalRef}
          isRunning={isRunning}
          isInteractive={isInteractive}
          interactiveMode={interactiveMode}
          inputLock={inputLock}
          localPeerId={localPeerId}
          lockNotice={lockNotice}
          onToggleInteractiveMode={toggleInteractiveMode}
          onTerminalInput={sendTerminalInput}
          onTerminalResize={sendTerminalResize}
          onInterrupt={sendInterrupt}
          onTakeControl={() => acquireInputLock(true)}
          onReleaseControl={releaseInputLock}
          runnerBanner={runnerBanner}
          onDismissBanner={dismissBanner}
        />
      </main>
    </div>
  );
}
