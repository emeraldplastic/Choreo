import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTerminalLockView } from '../src/utils/terminalLock.ts';

test('resolveTerminalLockView reports locked holder and allows Take Control for non-holders', () => {
  const view = resolveTerminalLockView(
    {
      holderId: '42',
      holderName: 'Vivid Coder',
      holderColor: '#7ee787',
      acquiredAt: 1000,
      lastActivityAt: 1500,
      expiresAt: 16500,
    },
    '99',
    true,
  );

  assert.equal(view.ownership, 'other');
  assert.equal(view.label, 'Input locked by Vivid Coder');
  assert.equal(view.canType, false);
  assert.equal(view.canTakeControl, true);
  assert.equal(view.canReleaseControl, false);
});

test('resolveTerminalLockView reports self control and unlocked states accurately', () => {
  const selfView = resolveTerminalLockView(
    {
      holderId: '99',
      holderName: 'Swift Builder',
      holderColor: '#58a6ff',
      acquiredAt: 1000,
      lastActivityAt: 1500,
      expiresAt: 16500,
    },
    '99',
    true,
  );

  assert.equal(selfView.ownership, 'self');
  assert.equal(selfView.label, 'You have control');
  assert.equal(selfView.canType, true);
  assert.equal(selfView.canTakeControl, false);
  assert.equal(selfView.canReleaseControl, true);

  const unlockedView = resolveTerminalLockView(null, '99', true);
  assert.equal(unlockedView.ownership, 'unlocked');
  assert.equal(unlockedView.label, 'Input unlocked');
  assert.equal(unlockedView.canType, true);
  assert.equal(unlockedView.canTakeControl, true);
});
