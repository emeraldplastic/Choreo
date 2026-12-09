import { CONFIG } from './config.js';

export const SUPPORTED_LANGUAGES = {
  javascript: {
    name: 'JavaScript',
    fileExtension: 'js',
    fileName: 'main.js',
    compiled: false,
    image: CONFIG.IMAGES.javascript,
    command: ['node', 'main.js'],
    localCommand: 'node',
    localArgs: (filePath) => [filePath],
  },
  python: {
    name: 'Python',
    fileExtension: 'py',
    fileName: 'main.py',
    compiled: false,
    image: CONFIG.IMAGES.python,
    command: ['python3', '-u', 'main.py'], // -u for unbuffered stdout
    localCommand: 'python3',
    localArgs: (filePath) => ['-u', filePath],
  },
  cpp: {
    name: 'C++',
    fileExtension: 'cpp',
    fileName: 'main.cpp',
    compiled: true,
    binaryName: process.platform === 'win32' ? 'main.exe' : 'main',
    image: CONFIG.IMAGES.cpp,
    compileCommand: (sourcePath, outputPath) => [
      'g++',
      '-O2',
      '-std=c++20',
      '-Wall',
      sourcePath,
      '-o',
      outputPath,
    ],
    command: [
      'sh',
      '-c',
      'g++ -O2 -std=c++20 -Wall /workspace/main.cpp -o /run/choreo/main && /run/choreo/main',
    ],
    localCommand: 'g++',
    localCompileArgs: (sourcePath, outputPath) => [
      '-O2',
      '-std=c++20',
      '-Wall',
      sourcePath,
      '-o',
      outputPath,
    ],
    localRunArgs: () => [],
  },
  rust: {
    name: 'Rust',
    fileExtension: 'rs',
    fileName: 'main.rs',
    compiled: true,
    binaryName: process.platform === 'win32' ? 'main.exe' : 'main',
    image: CONFIG.IMAGES.rust,
    compileCommand: (sourcePath, outputPath) => [
      'rustc',
      '-O',
      sourcePath,
      '-o',
      outputPath,
    ],
    command: [
      'sh',
      '-c',
      'rustc -O /workspace/main.rs -o /run/choreo/main && /run/choreo/main',
    ],
    localCommand: 'rustc',
    localCompileArgs: (sourcePath, outputPath) => [
      '-O',
      sourcePath,
      '-o',
      outputPath,
    ],
    localRunArgs: () => [],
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
