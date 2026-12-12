import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getStarterContentForFile,
  inferLanguageFromFileName,
  normalizeFileName,
  sortFileNames,
} from '../src/utils/projectFiles.ts';

test('normalizeFileName sanitizes paths and blocks traversal', () => {
  assert.equal(normalizeFileName('  /src//utils.py '), 'src/utils.py');
  assert.equal(normalizeFileName('lib\\math.rs'), 'lib/math.rs');
  assert.throws(() => normalizeFileName('   '), /empty/i);
  assert.throws(() => normalizeFileName('../secret.js'), /\.\./);
  assert.throws(() => normalizeFileName('src/./main.cpp'), /"\."/);
});

test('inferLanguageFromFileName maps polyglot extensions accurately', () => {
  assert.equal(inferLanguageFromFileName('main.js'), 'javascript');
  assert.equal(inferLanguageFromFileName('worker.mjs'), 'javascript');
  assert.equal(inferLanguageFromFileName('app.py'), 'python');
  assert.equal(inferLanguageFromFileName('solver.cpp'), 'cpp');
  assert.equal(inferLanguageFromFileName('lib.rs'), 'rust');
  assert.equal(inferLanguageFromFileName('README.md'), null);
});

test('getStarterContentForFile seeds language-appropriate starter code', () => {
  assert.match(getStarterContentForFile('algo.py', 'javascript'), /def fibonacci/);
  assert.match(getStarterContentForFile('main.cpp', 'javascript'), /#include <iostream>/);
  assert.match(getStarterContentForFile('main.rs', 'javascript'), /fn main\(\)/);
  assert.match(getStarterContentForFile('README.md', 'python'), /^# README\.md/);
});

test('sortFileNames returns deterministic alphabetical order', () => {
  assert.deepEqual(
    sortFileNames(['zebra.py', 'alpha.js', 'lib/helper.rs']),
    ['alpha.js', 'lib/helper.rs', 'zebra.py'],
  );
});
