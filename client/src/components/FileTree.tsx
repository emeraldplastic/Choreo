import { useState, useRef, useEffect } from 'react';
import type { FileActionResult } from '../hooks/useProjectFiles';
import type { ProjectFileEntry } from '../utils/projectFiles';

interface FileTreeProps {
  files: ProjectFileEntry[];
  activeFile: string;
  isOpen: boolean;
  onSelectFile: (fileName: string) => void;
  onCreateFile: (fileName: string) => FileActionResult;
  onRenameFile: (oldName: string, newName: string) => FileActionResult;
  onDeleteFile: (fileName: string) => FileActionResult;
}

export function FileTree({
  files,
  activeFile,
  isOpen,
  onSelectFile,
  onCreateFile,
  onRenameFile,
  onDeleteFile,
}: FileTreeProps) {
  const [creating, setCreating] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [renamingFile, setRenamingFile] = useState<string | null>(null);
  const [renameInput, setRenameInput] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const createInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (creating && createInputRef.current) {
      createInputRef.current.focus();
    }
  }, [creating]);

  useEffect(() => {
    if (renamingFile && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingFile]);

  if (!isOpen) {
    return null;
  }

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const res = onCreateFile(newFileName);
    if (!res.ok) {
      setErrorMsg(res.error || 'Could not create file');
      return;
    }
    setErrorMsg(null);
    setNewFileName('');
    setCreating(false);
  };

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingFile) return;
    const res = onRenameFile(renamingFile, renameInput);
    if (!res.ok) {
      setErrorMsg(res.error || 'Could not rename file');
      return;
    }
    setErrorMsg(null);
    setRenamingFile(null);
    setRenameInput('');
  };

  return (
    <aside className="file-tree-sidebar" aria-label="Project files">
      <div className="file-tree-header">
        <span className="file-tree-title">FILES ({files.length})</span>
        <button
          type="button"
          className="file-tree-add-btn"
          onClick={() => {
            setCreating((prev) => !prev);
            setErrorMsg(null);
          }}
          title="Create new file"
        >
          + New
        </button>
      </div>

      {creating && (
        <form onSubmit={handleCreateSubmit} className="file-tree-inline-form">
          <input
            ref={createInputRef}
            type="text"
            className="file-tree-input"
            placeholder="e.g. main.rs or utils.py"
            value={newFileName}
            onChange={(e) => {
              setNewFileName(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setCreating(false);
                setNewFileName('');
                setErrorMsg(null);
              }
            }}
          />
        </form>
      )}

      {errorMsg && <div className="file-tree-error">{errorMsg}</div>}

      <ul className="file-tree-list">
        {files.map((file) => {
          const isActive = file.name === activeFile;
          const isRenaming = renamingFile === file.name;

          return (
            <li
              key={file.name}
              className={`file-tree-item ${isActive ? 'active' : ''}`}
              onClick={() => {
                if (!isRenaming) onSelectFile(file.name);
              }}
            >
              {isRenaming ? (
                <form
                  onSubmit={handleRenameSubmit}
                  className="file-tree-rename-form"
                  onClick={(e) => e.stopPropagation()}
                >
                  <input
                    ref={renameInputRef}
                    type="text"
                    className="file-tree-input"
                    value={renameInput}
                    onChange={(e) => {
                      setRenameInput(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    onBlur={() => {
                      setRenamingFile(null);
                      setErrorMsg(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setRenamingFile(null);
                        setErrorMsg(null);
                      }
                    }}
                  />
                </form>
              ) : (
                <>
                  <span className="file-tree-name" title={file.name}>
                    📄 {file.name}
                  </span>
                  <div className="file-tree-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="tree-action-btn"
                      onClick={() => {
                        setRenamingFile(file.name);
                        setRenameInput(file.name);
                        setErrorMsg(null);
                      }}
                      title={`Rename ${file.name}`}
                    >
                      ✎
                    </button>
                    {files.length > 1 && (
                      <button
                        type="button"
                        className="tree-action-btn danger"
                        onClick={() => {
                          const res = onDeleteFile(file.name);
                          if (!res.ok) setErrorMsg(res.error || 'Cannot delete file');
                        }}
                        title={`Delete ${file.name}`}
                      >
                        🗑
                      </button>
                    )}
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
