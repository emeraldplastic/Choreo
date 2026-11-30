export const SUPPORTED_LANGUAGES = {
  javascript: {
    name: 'JavaScript',
    fileExtension: 'js',
    fileName: 'main.js',
    image: 'node:20-alpine',
    command: ['node', 'main.js'],
    localCommand: 'node',
    localArgs: (filePath) => [filePath],
  },
  python: {
    name: 'Python',
    fileExtension: 'py',
    fileName: 'main.py',
    image: 'python:3.11-alpine',
    command: ['python3', '-u', 'main.py'], // -u for unbuffered stdout
    localCommand: 'python3',
    localArgs: (filePath) => ['-u', filePath],
  },
};

export function getLanguageConfig(lang) {
  const normalized = String(lang).toLowerCase().trim();
  const config = SUPPORTED_LANGUAGES[normalized];
  if (!config) {
    throw new Error(
      `Unsupported language: "${lang}". Supported: ${Object.keys(SUPPORTED_LANGUAGES).join(', ')}`,
    );
  }
  return config;
}
