import { getLanguageOption, type SupportedLanguage } from '../constants/languages.ts';

export interface ProjectFileEntry {
  name: string;
  language: SupportedLanguage | null;
  length: number;
}

/**
 * Normalizes and validates a virtual workspace file path/name.
 * Rejects empty names, path traversal (`..`), and null bytes.
 */
export function normalizeFileName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');

  if (!cleaned) {
    throw new Error('File name cannot be empty');
  }
  if (cleaned.includes('\0')) {
    throw new Error('File name contains invalid characters');
  }
  const segments = cleaned.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error('File path cannot contain empty, ".", or ".." segments');
  }
  return cleaned;
}

/**
 * Infers a supported execution runtime from a file extension, or null for non-code files.
 */
export function inferLanguageFromFileName(fileName: string): SupportedLanguage | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'javascript';
  }
  if (lower.endsWith('.py')) {
    return 'python';
  }
  if (
    lower.endsWith('.cpp') ||
    lower.endsWith('.cc') ||
    lower.endsWith('.cxx') ||
    lower.endsWith('.hpp') ||
    lower.endsWith('.h')
  ) {
    return 'cpp';
  }
  if (lower.endsWith('.rs')) {
    return 'rust';
  }
  return null;
}

/**
 * Returns starter content for a newly created file based on its extension or active language.
 */
export function getStarterContentForFile(
  fileName: string,
  fallbackLanguage: SupportedLanguage = 'javascript',
): string {
  const inferred = inferLanguageFromFileName(fileName);
  if (inferred) {
    return getLanguageOption(inferred).defaultCode;
  }
  if (fileName.toLowerCase().endsWith('.md')) {
    return `# ${fileName}\n\nCollaborative notes for this Choreo room.\n`;
  }
  return `// ${fileName} (${getLanguageOption(fallbackLanguage).label})\n`;
}

/**
 * Sorts workspace file names deterministically with folders/alphabetical ordering.
 */
export function sortFileNames(names: Iterable<string>): string[] {
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}
