import { useRef, useEffect } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, indentWithTab, history, historyKeymap } from '@codemirror/commands';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { cpp } from '@codemirror/lang-cpp';
import { rust } from '@codemirror/lang-rust';
import { autocompletion, closeBrackets } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { lintGutter } from '@codemirror/lint';
import { vscodeDark } from '@uiw/codemirror-theme-vscode';
import * as Y from 'yjs';
import { yCollab } from 'y-codemirror.next';
import type { WebsocketProvider } from 'y-websocket';
import { getLanguageOption, type SupportedLanguage } from '../constants/languages';

interface EditorProps {
  language: SupportedLanguage;
  activeFile?: string;
  activeYText?: Y.Text | null;
  ydoc: React.RefObject<Y.Doc | null>;
  provider: React.RefObject<WebsocketProvider | null>;
  onDocChange?: (value: string) => void;
  onTyping?: (isTyping: boolean) => void;
}

function getLanguageExtension(language: SupportedLanguage) {
  switch (language) {
    case 'python':
      return python();
    case 'cpp':
      return cpp();
    case 'rust':
      return rust();
    case 'javascript':
    default:
      return javascript();
  }
}

export function Editor({
  language,
  activeFile,
  activeYText = null,
  ydoc,
  provider,
  onDocChange,
  onTyping,
}: EditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartmentRef = useRef(new Compartment());
  const onDocChangeRef = useRef(onDocChange);
  onDocChangeRef.current = onDocChange;
  const onTypingRef = useRef(onTyping);
  onTypingRef.current = onTyping;
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!containerRef.current || !ydoc.current || !provider.current) return;

    const doc = ydoc.current;
    const prov = provider.current;

    // Bind to active multi-file Y.Text when available; fall back to legacy "codemirror" text
    const ytext = activeYText ?? doc.getText('codemirror');

    // Seed legacy text only when running without multi-file binding
    if (!activeYText && ytext.length === 0) {
      ytext.insert(0, getLanguageOption(language).defaultCode);
    }

    const undoManager = new Y.UndoManager(ytext);

    const state = EditorState.create({
      doc: ytext.toString(),
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        closeBrackets(),
        autocompletion(),
        highlightSelectionMatches(),
        lintGutter(),
        languageCompartmentRef.current.of(getLanguageExtension(language)),
        vscodeDark,
        // ---- Yjs collaborative binding & awareness cursors ----
        yCollab(ytext, prov.awareness, { undoManager }),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            if (onDocChangeRef.current) {
              onDocChangeRef.current(update.state.doc.toString());
            }
            if (onTypingRef.current) {
              onTypingRef.current(true);
              if (typingTimerRef.current) {
                clearTimeout(typingTimerRef.current);
              }
              typingTimerRef.current = setTimeout(() => {
                onTypingRef.current?.(false);
              }, 1200);
            }
          }
        }),
        EditorView.theme({
          '&': { height: '100%', fontSize: '14px' },
          '.cm-scroller': { overflow: 'auto' },
          '.cm-content': { fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace" },
          '.cm-gutters': { borderRight: '1px solid #333' },
          // ---- Remote peer cursor & selection styling ----
          '.cm-ySelection': {
            borderRadius: '2px',
            transition: 'background-color 0.15s ease',
          },
          '.cm-ySelectionCaret': {
            position: 'relative',
            borderLeft: '2px solid',
            marginLeft: '-1px',
            marginRight: '-1px',
            boxSizing: 'border-box',
            display: 'inline',
          },
          '.cm-ySelectionCaretDot': {
            borderRadius: '50%',
            position: 'absolute',
            width: '6px',
            height: '6px',
            top: '-3px',
            left: '-2px',
          },
          '.cm-ySelectionInfo': {
            position: 'absolute',
            top: '-1.4em',
            left: '-1px',
            fontSize: '10px',
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
            fontWeight: '600',
            lineHeight: '1.2',
            padding: '1px 5px',
            borderRadius: '3px',
            color: '#ffffff',
            boxShadow: '0 2px 4px rgba(0, 0, 0, 0.4)',
            whiteSpace: 'nowrap',
            userSelect: 'none',
            pointerEvents: 'none',
            zIndex: '100',
            transition: 'opacity 0.2s ease, transform 0.2s ease',
          },
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });

    viewRef.current = view;
    if (onDocChangeRef.current) {
      onDocChangeRef.current(ytext.toString());
    }

    return () => {
      if (typingTimerRef.current) {
        clearTimeout(typingTimerRef.current);
      }
      undoManager.destroy();
      view.destroy();
      viewRef.current = null;
    };
    // Rebind EditorView cleanly when switching active file Y.Text
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeYText, activeFile, ydoc, provider]);

  // Reconfigure CodeMirror syntax mode seamlessly when shared language changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartmentRef.current.reconfigure(getLanguageExtension(language)),
    });
  }, [language]);

  return <div ref={containerRef} className="editor-container" />;
}
