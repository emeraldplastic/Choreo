import { useState, useRef, useEffect } from 'react';
import type { FileActionResult } from '../hooks/useProjectFiles';
import type { ProjectFileEntry } from '../utils/projectFiles';

interface FileTabsProps {
  files: ProjectFileEntry[];
  activeFile: string;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onSelectFile: (fileName: string) => void;
  onCreateFile: (fileName: string) => FileActionResult;
  onDeleteFile: (fileName: string) => FileActionResult;
}

function getFileBadge(fileName: string): { label: string; className: string } {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return { label: 'JS', className: 'badge-js' };
  if (lower.endsWith('.py')) return { label: 'PY', className: 'badge-py' };
  if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.h')) {
    return { label: 'C++', className: 'badge-cpp' };
  }
  if (lower.endsWith('.rs')) return { label: 'RS', className: 'badge-rs' };
  return { label: 'TXT', className: 'badge-txt' };
}

export function FileTabs({
  files,
  activeFile,
  sidebarOpen,
  onToggleSidebar,
  onSelectFile,
  onCreateFile,
  onDeleteFile,
}: FileTabsProps) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (creating && inputRef.current) {
      inputRef.current.focus();
    }
  }, [creating]);

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const res = onCreateFile(newName);
    if (!res.ok) {
      setErrorMsg(res.error || 'Unable to create file');
      return;
    }
    setErrorMsg(null);
    setNewName('');
    setCreating(false);
  };

  return (
    <div className="file-tabs-bar">
      <button
        type="button"
        className={`sidebar-toggle-btn ${sidebarOpen ? 'active' : ''}`}
        onClick={onToggleSidebar}
        title={sidebarOpen ? 'Hide file explorer' : 'Show file explorer'}
      >
        ☰
      </button>

      <div className="file-tabs-scroll" role="tablist" aria-label="Open files">
        {files.map((file) => {
          const isActive = file.name === activeFile;
          const badge = getFileBadge(file.name);
          return (
            <div
              key={file.name}
              role="tab"
              aria-selected={isActive}
              className={`file-tab ${isActive ? 'active' : ''}`}
              onClick={() => onSelectFile(file.name)}
              title={file.name}
            >
              <span className={`file-ext-badge ${badge.className}`}>{badge.label}</span>
              <span className="file-tab-name">{file.name}</span>
              {files.length > 1 && (
                <button
                  type="button"
                  className="file-tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteFile(file.name);
                  }}
                  title={`Delete ${file.name}`}
                  aria-label={`Delete ${file.name}`}
                >
                  ×
                </button>
              )}
            </div>
          );
        })}

        {creating ? (
          <form onSubmit={handleCreateSubmit} className="tab-create-form">
            <input
              ref={inputRef}
              type="text"
              className="tab-create-input"
              placeholder="e.g. helper.py"
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setCreating(false);
                  setNewName('');
                  setErrorMsg(null);
                }
              }}
            />
            <button type="submit" className="tab-create-confirm" title="Create file">
              ✓
            </button>
            <button
              type="button"
              className="tab-create-cancel"
              onClick={() => {
                setCreating(false);
                setNewName('');
                setErrorMsg(null);
              }}
              title="Cancel"
            >
              ✕
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="new-file-tab-btn"
            onClick={() => setCreating(true)}
            title="New collaborative file"
          >
            +
          </button>
        )}
      </div>

      {errorMsg && <span className="file-action-error">{errorMsg}</span>}
    </div>
  );
}
