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
