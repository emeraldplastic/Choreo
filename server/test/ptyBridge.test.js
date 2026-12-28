import test from 'node:test';
import assert from 'node:assert/strict';
import { PtyBridge, toRunnerWsUrl } from '../src/ptyBridge.js';

function createFakeUpstreamSocket() {
  const sent = [];
  const handlers = new Map();
  let closed = false;

  const socket = {
    sent,
    isClosed: () => closed,
    on: (event, cb) => {
      handlers.set(event, cb);
    },
    send: (raw) => {
      sent.push(JSON.parse(raw));
    },
    close: () => {
      if (closed) return;
      closed = true;
      handlers.get('close')?.();
    },
    emitOpen: () => handlers.get('open')?.(),
    emitServerMsg: (obj) => handlers.get('message')?.(JSON.stringify(obj)),
  };

  return socket;
}

test('toRunnerWsUrl converts http/https runner URLs into /ws/pty WebSocket URLs', () => {
  assert.equal(toRunnerWsUrl('http://localhost:3002'), 'ws://localhost:3002/ws/pty');
  assert.equal(toRunnerWsUrl('https://runner.choreo.dev/'), 'wss://runner.choreo.dev/ws/pty');
});

test('PtyBridge broadcasts PTY session output across room peers and forwards stdin/resize/signal', async () => {
  const sockets = [];
  const bridge = new PtyBridge({
    runnerUrl: 'http://localhost:3002',
    createSocket: () => {
      const sock = createFakeUpstreamSocket();
      sockets.push(sock);
      queueMicrotask(() => sock.emitOpen());
      return sock;
    },
  });

  const peerA = [];
  const peerB = [];
  const otherRoom = [];

  const leaveA = bridge.joinRoom('room-pty', (m) => peerA.push(m), 'peer-a');
  const leaveB = bridge.joinRoom('room-pty', (m) => peerB.push(m), 'peer-b');
  const leaveOther = bridge.joinRoom('room-other', (m) => otherRoom.push(m), 'peer-c');

  const started = await bridge.startSession({
    roomId: 'room-pty',
    language: 'python',
    code: 'name = input("Name: ")\nprint(f"Hi {name}")',
    cols: 100,
    rows: 30,
    requesterId: 'peer-a',
    requesterName: 'Keen Pilot',
    requesterColor: '#7ee787',
  });

  assert.equal(sockets.length, 1);
  const upstream = sockets[0];
  assert.equal(upstream.sent[0].type, 'pty:start');
  assert.equal(upstream.sent[0].sessionId, started.sessionId);

  upstream.emitServerMsg({
    type: 'pty:started',
    session: { sessionId: started.sessionId, language: 'python', cols: 100, rows: 30, status: 'running' },
  });
  upstream.emitServerMsg({ type: 'pty:data', sessionId: started.sessionId, data: 'Name: ' });

  // Peer B types stdin, resizes, and sends SIGINT
  assert.equal(bridge.sendInput('room-pty', 'Ada\r'), true);
  assert.equal(bridge.sendResize('room-pty', 120, 40), true);
  assert.equal(bridge.sendSignal('room-pty', 'SIGINT'), true);

  assert.deepEqual(
    upstream.sent.slice(1),
    [
      { type: 'pty:input', sessionId: started.sessionId, data: 'Ada\r' },
      { type: 'pty:resize', sessionId: started.sessionId, cols: 120, rows: 40 },
      { type: 'pty:signal', sessionId: started.sessionId, signal: 'SIGINT' },
    ],
  );

  // Late-joining Peer C receives replayed pty:started and buffered output
  const latePeer = [];
  const leaveLate = bridge.joinRoom('room-pty', (m) => latePeer.push(m), 'peer-late');
  assert.equal(latePeer[0].type, 'pty:started');
  assert.equal(latePeer[0].replayed, true);
  assert.equal(latePeer[1].type, 'pty:data');
  assert.equal(latePeer[1].data, 'Name: ');

  upstream.emitServerMsg({
    type: 'pty:exit',
    sessionId: started.sessionId,
    exitCode: 0,
    exitReason: 'completed',
  });

  assert.equal(otherRoom.length, 0);
  assert.equal(peerA.at(-1).type, 'pty:exit');
  assert.equal(peerB.at(-1).type, 'pty:exit');
  assert.equal(peerB[0].requesterName, 'Keen Pilot');
  assert.equal(bridge.listSessions().length, 0);

  leaveA();
  leaveB();
  leaveLate();
  leaveOther();
});

test('PtyBridge closes previous upstream session when replaced or shut down', async () => {
  const sockets = [];
  const bridge = new PtyBridge({
    runnerUrl: 'http://localhost:3002',
    createSocket: () => {
      const sock = createFakeUpstreamSocket();
      sockets.push(sock);
      queueMicrotask(() => sock.emitOpen());
      return sock;
    },
  });

  await bridge.startSession({
    roomId: 'room-1',
    language: 'javascript',
    code: 'setInterval(() => {}, 100)',
  });

  assert.equal(sockets[0].isClosed(), false);

  await bridge.startSession({
    roomId: 'room-1',
    language: 'javascript',
    code: 'console.log(2)',
  });

  assert.equal(sockets[0].isClosed(), true);
  assert.ok(sockets[0].sent.some((m) => m.type === 'pty:close' && m.reason === 'replaced'));
  assert.equal(sockets[1].isClosed(), false);

  await bridge.shutdown();
  assert.equal(sockets[1].isClosed(), true);
  assert.equal(bridge.getStats().activeSessions, 0);
});

test('PtyBridge enforces room input lock ownership, Take Control takeover, and late-join sync', async () => {
  const sockets = [];
  const bridge = new PtyBridge({
    runnerUrl: 'http://localhost:3002',
    lockIdleTimeoutMs: 5000,
    createSocket: () => {
      const sock = createFakeUpstreamSocket();
      sockets.push(sock);
      queueMicrotask(() => sock.emitOpen());
      return sock;
    },
  });

  const peerA = [];
  const peerB = [];
  const leaveA = bridge.joinRoom('room-lock', (m) => peerA.push(m), 'peer-a');
  const leaveB = bridge.joinRoom('room-lock', (m) => peerB.push(m), 'peer-b');

  const started = await bridge.startSession({
    roomId: 'room-lock',
    language: 'python',
    code: 'input()',
    requesterId: 'peer-a',
    requesterName: 'Alice',
    requesterColor: '#7ee787',
  });

  assert.equal(bridge.getLock('room-lock')?.holderId, 'peer-a');
  assert.equal(bridge.getStats().lockedRooms, 1);

  // Holder can type and send SIGINT; non-holder is blocked
  assert.equal(bridge.sendInput('room-lock', 'hello\r', { peerId: 'peer-a', peerName: 'Alice' }), true);
  assert.equal(bridge.sendInput('room-lock', 'intrude', { peerId: 'peer-b', peerName: 'Bob' }), false);
  assert.equal(bridge.sendSignal('room-lock', 'SIGINT', { peerId: 'peer-b', peerName: 'Bob' }), false);

  // Acquire without force is denied; acquire with force steals control
  const denied = bridge.acquireLock('room-lock', { peerId: 'peer-b', peerName: 'Bob', force: false });
  assert.equal(denied.granted, false);
  assert.equal(denied.reason, 'locked_by_other');

  const taken = bridge.acquireLock('room-lock', {
    peerId: 'peer-b',
    peerName: 'Bob',
    peerColor: '#ff7b72',
    force: true,
  });
  assert.equal(taken.granted, true);
  assert.equal(taken.reason, 'taken');
  assert.equal(taken.lock.holderId, 'peer-b');

  const takenEvent = peerA.find((m) => m.type === 'pty:lock' && m.reason === 'taken');
  assert.ok(takenEvent);
  assert.equal(takenEvent.previousHolderId, 'peer-a');
  assert.equal(takenEvent.lock.holderName, 'Bob');

  // Late-joining peer receives synced input lock state
  const peerC = [];
  const leaveC = bridge.joinRoom('room-lock', (m) => peerC.push(m), 'peer-c');
  const syncLockMsg = peerC.find((m) => m.type === 'pty:lock' && m.replayed === true);
  assert.ok(syncLockMsg);
  assert.equal(syncLockMsg.lock.holderId, 'peer-b');

  // Now Bob can type and Alice is blocked until released
  assert.equal(bridge.sendInput('room-lock', 'bob-cmd\r', { peerId: 'peer-b', peerName: 'Bob' }), true);
  assert.equal(bridge.sendInput('room-lock', 'alice-cmd\r', { peerId: 'peer-a', peerName: 'Alice' }), false);

  assert.equal(
    sockets[0].sent.filter((m) => m.type === 'pty:input').map((m) => m.data).join('|'),
    'hello\r|bob-cmd\r',
  );

  // Non-holder cannot release another peer's lock; holder release clears lock
  assert.equal(bridge.releaseLock('room-lock', 'peer-a'), false);
  assert.equal(bridge.releaseLock('room-lock', 'peer-b'), true);
  assert.equal(bridge.getLock('room-lock'), null);

  // Auto-acquire on input when unlocked
  assert.equal(
    bridge.sendInput('room-lock', 'alice-again\r', { peerId: 'peer-a', peerName: 'Alice' }),
    true,
  );
  assert.equal(bridge.getLock('room-lock')?.holderId, 'peer-a');

  // Ending session clears room lock cleanly
  sockets[0].emitServerMsg({
    type: 'pty:exit',
    sessionId: started.sessionId,
    exitCode: 0,
    exitReason: 'completed',
  });
  assert.equal(bridge.getLock('room-lock'), null);
  assert.equal(bridge.getStats().lockedRooms, 0);

  leaveA();
  leaveB();
  leaveC();
  await bridge.shutdown();
});

test('PtyBridge releases room input lock after idle timeout or holder disconnect', async () => {
  const bridge = new PtyBridge({
    runnerUrl: 'http://localhost:3002',
    lockIdleTimeoutMs: 40,
    createSocket: () => {
      const sock = createFakeUpstreamSocket();
      queueMicrotask(() => sock.emitOpen());
      return sock;
    },
  });

  const peerA = [];
  const peerB = [];
  const leaveA1 = bridge.joinRoom('room-timeout', (m) => peerA.push(m), 'peer-a');
  const leaveA2 = bridge.joinRoom('room-timeout', (m) => peerA.push(m), 'peer-a');
  const leaveB = bridge.joinRoom('room-timeout', (m) => peerB.push(m), 'peer-b');

  await bridge.startSession({
    roomId: 'room-timeout',
    language: 'javascript',
    code: 'process.stdin.resume()',
    requesterId: 'peer-a',
    requesterName: 'Alice',
  });

  assert.equal(bridge.getLock('room-timeout')?.holderId, 'peer-a');

  // Wait past idle timeout -> lock should expire automatically
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(bridge.getLock('room-timeout'), null);
  const timeoutEvent = peerB.find((m) => m.type === 'pty:lock' && m.reason === 'idle_timeout');
  assert.ok(timeoutEvent);

  // Peer A re-acquires; closing only one of A's two sockets keeps lock alive until last closes
  bridge.acquireLock('room-timeout', { peerId: 'peer-a', peerName: 'Alice' });
  leaveA1();
  assert.equal(bridge.getLock('room-timeout')?.holderId, 'peer-a');

  leaveA2();
  assert.equal(bridge.getLock('room-timeout'), null);
  const disconnectEvent = peerB.find((m) => m.type === 'pty:lock' && m.reason === 'peer_disconnected');
  assert.ok(disconnectEvent);

  leaveB();
  await bridge.shutdown();
});
