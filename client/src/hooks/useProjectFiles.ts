import { useCallback, useEffect, useState } from 'react';
import * as Y from 'yjs';
import type { WebsocketProvider } from 'y-websocket';
import { getLanguageOption, type SupportedLanguage } from '../constants/languages';
import {
  getStarterContentForFile,
  inferLanguageFromFileName,
  normalizeFileName,
  sortFileNames,
  type ProjectFileEntry,
} from '../utils/projectFiles';

interface UseProjectFilesOptions {
  ydoc: React.RefObject<Y.Doc | null>;
  provider: React.RefObject<WebsocketProvider | null>;
  language: SupportedLanguage;
  connected: boolean;
}

export interface FileActionResult {
  ok: boolean;
  fileName?: string;
  error?: string;
}

export function useProjectFiles({
  ydoc,
  provider,
  language,
  connected,
}: UseProjectFilesOptions) {
  const [files, setFiles] = useState<ProjectFileEntry[]>([]);
  const [activeFile, setActiveFile] = useState<string>('');
  const [activeYText, setActiveYText] = useState<Y.Text | null>(null);

  // Sync file list & ensure starter file exists once room doc is ready
  useEffect(() => {
    const doc = ydoc.current;
    if (!doc) return;

    const yfiles = doc.getMap<Y.Text>('files');

    const seedIfEmpty = () => {
      if (yfiles.size > 0) return;

      const starterOption = getLanguageOption(language);
      const legacyText = doc.getText('codemirror').toString();
      const initialContent = legacyText.length > 0 ? legacyText : starterOption.defaultCode;

      doc.transact(() => {
        if (yfiles.size === 0) {
          const ytext = new Y.Text();
          ytext.insert(0, initialContent);
          yfiles.set(starterOption.fileName, ytext);
        }
      });
    };

    const syncFromYMap = () => {
      const sortedNames = sortFileNames(yfiles.keys());
      const nextFiles: ProjectFileEntry[] = sortedNames.map((name) => {
        const ytext = yfiles.get(name);
        return {
          name,
          language: inferLanguageFromFileName(name),
          length: ytext ? ytext.length : 0,
        };
      });

      setFiles(nextFiles);

      setActiveFile((prevActive) => {
        if (prevActive && yfiles.has(prevActive)) {
          setActiveYText(yfiles.get(prevActive) || null);
          return prevActive;
        }
        const fallback = sortedNames[0] || '';
        setActiveYText(fallback ? yfiles.get(fallback) || null : null);
        return fallback;
      });
    };

    const prov = provider.current;
    const handleSync = (isSynced: boolean) => {
      if (isSynced) {
        seedIfEmpty();
        syncFromYMap();
      }
    };

    // Seed immediately when offline or already synced, and re-check after initial sync
    seedIfEmpty();
    syncFromYMap();

    yfiles.observe(syncFromYMap);
    prov?.on('sync', handleSync);

    return () => {
      yfiles.unobserve(syncFromYMap);
      prov?.off('sync', handleSync);
    };
  }, [ydoc, provider, connected, language]);

  // Keep activeYText synchronized whenever activeFile changes
  useEffect(() => {
    const doc = ydoc.current;
    if (!doc || !activeFile) {
      setActiveYText(null);
      return;
    }
    const yfiles = doc.getMap<Y.Text>('files');
    setActiveYText(yfiles.get(activeFile) || null);
  }, [ydoc, activeFile, files]);

  const selectFile = useCallback((fileName: string) => {
    const doc = ydoc.current;
    if (!doc) return;
    const yfiles = doc.getMap<Y.Text>('files');
    if (yfiles.has(fileName)) {
      setActiveFile(fileName);
      setActiveYText(yfiles.get(fileName) || null);
    }
  }, [ydoc]);

  const createFile = useCallback(
    (rawName: string, initialContent?: string): FileActionResult => {
      const doc = ydoc.current;
      if (!doc) return { ok: false, error: 'Workspace document is not ready' };

      let fileName: string;
      try {
        fileName = normalizeFileName(rawName);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid file name',
        };
      }

      const yfiles = doc.getMap<Y.Text>('files');
      if (yfiles.has(fileName)) {
        return { ok: false, error: `File "${fileName}" already exists` };
      }

      const content =
        initialContent !== undefined
          ? initialContent
          : getStarterContentForFile(fileName, language);

      doc.transact(() => {
        const ytext = new Y.Text();
        if (content.length > 0) {
          ytext.insert(0, content);
        }
        yfiles.set(fileName, ytext);
      });

      setActiveFile(fileName);
      setActiveYText(yfiles.get(fileName) || null);
      return { ok: true, fileName };
    },
    [ydoc, language],
  );

  const renameFile = useCallback(
    (oldName: string, rawNewName: string): FileActionResult => {
      const doc = ydoc.current;
      if (!doc) return { ok: false, error: 'Workspace document is not ready' };

      let newName: string;
      try {
        newName = normalizeFileName(rawNewName);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid file name',
        };
      }

      if (oldName === newName) {
        return { ok: true, fileName: newName };
      }

      const yfiles = doc.getMap<Y.Text>('files');
      const existing = yfiles.get(oldName);
      if (!existing) {
        return { ok: false, error: `File "${oldName}" not found` };
      }
      if (yfiles.has(newName)) {
        return { ok: false, error: `File "${newName}" already exists` };
      }

      doc.transact(() => {
        const nextText = new Y.Text();
        const content = existing.toString();
        if (content.length > 0) {
          nextText.insert(0, content);
        }
        yfiles.set(newName, nextText);
        yfiles.delete(oldName);
      });

      if (activeFile === oldName) {
        setActiveFile(newName);
        setActiveYText(yfiles.get(newName) || null);
      }

      return { ok: true, fileName: newName };
    },
    [ydoc, activeFile],
  );

  const deleteFile = useCallback(
    (fileName: string): FileActionResult => {
      const doc = ydoc.current;
      if (!doc) return { ok: false, error: 'Workspace document is not ready' };

      const yfiles = doc.getMap<Y.Text>('files');
      if (!yfiles.has(fileName)) {
        return { ok: false, error: `File "${fileName}" not found` };
      }
      if (yfiles.size <= 1) {
        return { ok: false, error: 'Cannot delete the last remaining file' };
      }

      doc.transact(() => {
        yfiles.delete(fileName);
      });

      const remaining = sortFileNames(yfiles.keys());
      if (activeFile === fileName) {
        const nextActive = remaining[0] || '';
        setActiveFile(nextActive);
        setActiveYText(nextActive ? yfiles.get(nextActive) || null : null);
      }

      return { ok: true, fileName };
    },
    [ydoc, activeFile],
  );

  const getActiveContent = useCallback((): string => {
    const doc = ydoc.current;
    if (!doc || !activeFile) return '';
    const ytext = doc.getMap<Y.Text>('files').get(activeFile);
    return ytext ? ytext.toString() : '';
  }, [ydoc, activeFile]);

  return {
    files,
    activeFile,
    activeYText,
    selectFile,
    createFile,
    renameFile,
    deleteFile,
    getActiveContent,
  };
}
