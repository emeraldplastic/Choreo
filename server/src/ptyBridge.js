import { randomUUID } from 'node:crypto';

const MAX_REPLAY_BYTES = 64 * 1024;
const UPSTREAM_CONNECT_TIMEOUT_MS = 5000;
export const DEFAULT_LOCK_IDLE_TIMEOUT_MS = 15_000;

/**
 * Converts an HTTP/HTTPS runner base URL into its `/ws/pty` WebSocket endpoint URL.
 */
export function toRunnerWsUrl(runnerHttpUrl) {
  const url = new URL(runnerHttpUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname = `${basePath}/ws/pty`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * Bridges bidirectional `/ws/pty` client WebSocket connections (grouped by room)
 * to the runner daemon's `/ws/pty` interactive PTY sessions, with room-scoped
 * terminal input lock & floor-control arbitration.
 */
export class PtyBridge {
  /**
   * @param {object} options
   * @param {string} options.runnerUrl
   * @param {(url: string) => any} options.createSocket
   * @param {number} [options.lockIdleTimeoutMs]
   */
  constructor({ runnerUrl, createSocket, lockIdleTimeoutMs = DEFAULT_LOCK_IDLE_TIMEOUT_MS }) {
    this.runnerWsUrl = toRunnerWsUrl(runnerUrl);
    this.createSocket = createSocket;
    this.lockIdleTimeoutMs =
      Number.isFinite(lockIdleTimeoutMs) && lockIdleTimeoutMs > 0
        ? lockIdleTimeoutMs
        : DEFAULT_LOCK_IDLE_TIMEOUT_MS;
    this.roomPeers = new Map(); // roomId -> Set<{ sendJson, peerId }>
    this.roomSessions = new Map(); // roomId -> session record
    this.roomLocks = new Map(); // roomId -> lock record
  }

  /**
   * Registers a connected client listener for a room and replays any active PTY session
   * buffer and current input lock state.
   */
  joinRoom(roomId, sendJson, peerId = null) {
    if (!roomId || typeof sendJson !== 'function') return () => {};

    let peers = this.roomPeers.get(roomId);
    if (!peers) {
      peers = new Set();
      this.roomPeers.set(roomId, peers);
    }

    const peerEntry = { sendJson, peerId };
    peers.add(peerEntry);

    const active = this.roomSessions.get(roomId);
    if (active && active.status !== 'exited') {
      sendJson({
        type: 'pty:started',
        roomId,
        session: active.meta,
        requesterId: active.requesterId,
        requesterName: active.requesterName,
        requesterColor: active.requesterColor,
        replayed: true,
      });
      if (active.replayBuffer) {
        sendJson({
          type: 'pty:data',
          roomId,
          sessionId: active.sessionId,
          data: active.replayBuffer,
          replayed: true,
        });
      }
    }

    const activeLock = this.getLock(roomId);
    if (activeLock) {
      sendJson({
        type: 'pty:lock',
        roomId,
        lock: activeLock,
        reason: 'sync',
        replayed: true,
      });
    }

    return () => {
      const disconnectedPeerId = peerEntry.peerId;
      peers.delete(peerEntry);
      if (peers.size === 0) {
        this.roomPeers.delete(roomId);
      }
      if (disconnectedPeerId) {
        const stillConnectedWithSameId = Array.from(peers).some(
          (p) => p.peerId === disconnectedPeerId,
        );
        if (!stillConnectedWithSameId) {
          this.releaseLock(roomId, disconnectedPeerId, 'peer_disconnected');
        }
      }
    };
  }

  /**
   * Updates the associated peerId for an existing room socket subscription.
   */
  identifyPeer(roomId, sendJson, peerId) {
    if (!roomId || !peerId) return false;
    const peers = this.roomPeers.get(roomId);
    if (!peers) return false;
    for (const entry of peers) {
      if (entry.sendJson === sendJson) {
        entry.peerId = peerId;
        return true;
      }
    }
    return false;
  }

  /**
   * Returns a public snapshot of the current room input lock, or null if unlocked.
   */
  getLock(roomId) {
    return this.#serializeLock(this.roomLocks.get(roomId) || null);
  }

  /**
   * Attempts to acquire (or take over when `force: true`) the room's terminal input lock.
   */
  acquireLock(
    roomId,
    { peerId, peerName = null, peerColor = null, force = false, broadcast = true } = {},
  ) {
    if (!roomId || !peerId) {
      return {
        granted: false,
        reason: 'invalid_request',
        lock: this.getLock(roomId),
      };
    }

    const existing = this.roomLocks.get(roomId);
    if (existing && existing.holderId !== peerId && !force) {
      return {
        granted: false,
        reason: 'locked_by_other',
        lock: this.#serializeLock(existing),
      };
    }

    const reason = !existing ? 'acquired' : existing.holderId === peerId ? 'renewed' : 'taken';
    const previousHolder =
      existing && existing.holderId !== peerId
        ? { holderId: existing.holderId, holderName: existing.holderName }
        : null;

    if (existing?.idleTimer) {
      clearTimeout(existing.idleTimer);
    }

    const now = Date.now();
    const record = {
      roomId,
      holderId: peerId,
      holderName: peerName || (existing?.holderId === peerId ? existing.holderName : null) || peerId,
      holderColor:
        peerColor || (existing?.holderId === peerId ? existing.holderColor : null) || '#58a6ff',
      acquiredAt: existing && existing.holderId === peerId ? existing.acquiredAt : now,
      lastActivityAt: now,
      expiresAt: now + this.lockIdleTimeoutMs,
      idleTimer: null,
    };

    this.roomLocks.set(roomId, record);
    this.#scheduleLockTimeout(roomId, record);

    const snapshot = this.#serializeLock(record);
    if (broadcast && (reason === 'acquired' || reason === 'taken')) {
      this.#broadcastRoom(roomId, {
        type: 'pty:lock',
        roomId,
        lock: snapshot,
        reason,
        ...(previousHolder
          ? {
              previousHolderId: previousHolder.holderId,
              previousHolderName: previousHolder.holderName,
            }
          : {}),
      });
    }

    return {
      granted: true,
      reason,
      lock: snapshot,
    };
  }

  /**
   * Releases the room's terminal input lock (restricted to current holder unless `peerId` is null).
   */
  releaseLock(roomId, peerId = null, reason = 'released') {
    const existing = this.roomLocks.get(roomId);
    if (!existing) return false;
    if (peerId !== null && peerId !== undefined && existing.holderId !== peerId) {
      return false;
    }

    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    this.roomLocks.delete(roomId);

    this.#broadcastRoom(roomId, {
      type: 'pty:lock',
      roomId,
      lock: null,
      reason,
      previousHolderId: existing.holderId,
      previousHolderName: existing.holderName,
    });

    return true;
  }

  /**
   * Starts an interactive PTY session on the runner for the given room.
   */
  async startSession({
    roomId,
    language,
    code,
    cols = 80,
    rows = 24,
    timeoutMs,
    requesterId = null,
    requesterName = null,
    requesterColor = null,
  }) {
    if (!roomId) {
      throw new Error('Missing required field: "roomId"');
    }
    if (!language || typeof language !== 'string') {
      throw new Error('Missing required field: "language"');
    }
    if (typeof code !== 'string') {
      throw new Error('Missing or invalid field: "code" (must be a string)');
    }

    // Close any prior active session in this room before replacing it
    if (this.roomSessions.has(roomId)) {
      await this.closeSession(roomId, 'replaced');
    }

    const sessionId = `pty-${randomUUID().slice(0, 8)}`;
    const actor = {
      requesterId,
      requesterName: requesterName || requesterId || 'Collaborator',
      requesterColor: requesterColor || '#58a6ff',
    };

    const upstream = this.createSocket(this.runnerWsUrl);
    const sessionRecord = {
      sessionId,
      roomId,
      language,
      status: 'connecting',
      meta: { sessionId, language, cols, rows, status: 'starting' },
      replayBuffer: '',
      upstream,
      ...actor,
    };

    this.roomSessions.set(roomId, sessionRecord);

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          upstream.close();
        } catch {
          // ignore
        }
        this.roomSessions.delete(roomId);
        reject(new Error('Timed out connecting to runner PTY WebSocket'));
      }, UPSTREAM_CONNECT_TIMEOUT_MS);

      const handleOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sessionRecord.status = 'running';
        upstream.send(
          JSON.stringify({
            type: 'pty:start',
            sessionId,
            language,
            code,
            cols,
            rows,
            timeoutMs,
          }),
        );
        if (requesterId) {
          this.acquireLock(roomId, {
            peerId: requesterId,
            peerName: actor.requesterName,
            peerColor: actor.requesterColor,
            force: true,
            broadcast: false,
          });
        }
        resolve();
      };

      const handleError = (err) => {
        const msg = err?.message || 'Runner PTY connection failed';
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.roomSessions.delete(roomId);
          reject(new Error(msg));
          return;
        }
        this.#broadcastRoom(roomId, {
          type: 'pty:error',
          roomId,
          sessionId,
          error: msg,
        });
      };

      const handleMessage = (rawData) => {
        const rawText = typeof rawData === 'string' ? rawData : rawData?.data ?? rawData?.toString?.() ?? '';
        let msg;
        try {
          msg = JSON.parse(String(rawText));
        } catch {
          return;
        }

        if (msg.type === 'pty:ready') {
          return;
        }

        if (msg.type === 'pty:started') {
          sessionRecord.meta = msg.session || sessionRecord.meta;
          sessionRecord.status = msg.session?.status || 'running';
          const initialLock = this.getLock(roomId);
          this.#broadcastRoom(roomId, {
            type: 'pty:started',
            roomId,
            session: sessionRecord.meta,
            inputLock: initialLock,
            ...actor,
          });
          if (initialLock) {
            this.#broadcastRoom(roomId, {
              type: 'pty:lock',
              roomId,
              lock: initialLock,
              reason: 'acquired',
            });
          }
          return;
        }

        if (msg.type === 'pty:data') {
          const chunk = String(msg.data ?? '');
          sessionRecord.replayBuffer = (sessionRecord.replayBuffer + chunk).slice(-MAX_REPLAY_BYTES);
          this.#broadcastRoom(roomId, {
            type: 'pty:data',
            roomId,
            sessionId,
            data: chunk,
          });
          return;
        }

        if (msg.type === 'pty:resized') {
          if (sessionRecord.meta) {
            sessionRecord.meta.cols = msg.cols;
            sessionRecord.meta.rows = msg.rows;
          }
          this.#broadcastRoom(roomId, {
            type: 'pty:resized',
            roomId,
            sessionId,
            cols: msg.cols,
            rows: msg.rows,
          });
          return;
        }

        if (msg.type === 'pty:exit') {
          sessionRecord.status = 'exited';
          if (this.roomSessions.get(roomId)?.sessionId === sessionId) {
            this.roomSessions.delete(roomId);
          }
          this.releaseLock(roomId, null, 'session_ended');
          this.#broadcastRoom(roomId, {
            type: 'pty:exit',
            roomId,
            ...msg,
            ...actor,
          });
          try {
            upstream.close();
          } catch {
            // ignore
          }
          return;
        }

        if (msg.type === 'pty:error') {
          this.releaseLock(roomId, null, 'session_ended');
          this.#broadcastRoom(roomId, {
            type: 'pty:error',
            roomId,
            sessionId,
            error: msg.error || 'Runner PTY error',
          });
        }
      };

      const handleClose = () => {
        if (this.roomSessions.get(roomId)?.sessionId === sessionId && sessionRecord.status !== 'exited') {
          sessionRecord.status = 'exited';
          this.roomSessions.delete(roomId);
          this.releaseLock(roomId, null, 'session_ended');
          this.#broadcastRoom(roomId, {
            type: 'pty:exit',
            roomId,
            sessionId,
            exitCode: 0,
            exitReason: 'upstream_closed',
            ...actor,
          });
        }
      };

      if (typeof upstream.on === 'function') {
        upstream.on('open', handleOpen);
        upstream.on('error', handleError);
        upstream.on('message', (data) => handleMessage(data.toString()));
        upstream.on('close', handleClose);
      } else {
        upstream.onopen = handleOpen;
        upstream.onerror = handleError;
        upstream.onmessage = (evt) => handleMessage(evt.data);
        upstream.onclose = handleClose;
      }
    });

    return {
      sessionId,
      roomId,
      language,
      ...actor,
    };
  }

  /**
   * Forwards raw terminal stdin to the room's active runner PTY session if the caller
   * owns (or can auto-acquire) the room input lock.
   */
  sendInput(roomId, data, actor = null) {
    const session = this.roomSessions.get(roomId);
    if (!session || session.status !== 'running') {
      return false;
    }
    if (!this.#authorizeActor(roomId, actor)) {
      return false;
    }
    session.upstream.send(
      JSON.stringify({
        type: 'pty:input',
        sessionId: session.sessionId,
        data: typeof data === 'string' ? data : String(data ?? ''),
      }),
    );
    return true;
  }

  /**
   * Forwards terminal resize dimensions to the room's active runner PTY session.
   */
  sendResize(roomId, cols, rows) {
    const session = this.roomSessions.get(roomId);
    if (!session || session.status !== 'running') {
      return false;
    }
    session.upstream.send(
      JSON.stringify({
        type: 'pty:resize',
        sessionId: session.sessionId,
        cols,
        rows,
      }),
    );
    return true;
  }

  /**
   * Forwards an interrupt/termination signal to the room's active runner PTY session if authorized.
   */
  sendSignal(roomId, signal = 'SIGINT', actor = null) {
    const session = this.roomSessions.get(roomId);
    if (!session || session.status !== 'running') {
      return false;
    }
    if (!this.#authorizeActor(roomId, actor)) {
      return false;
    }
    session.upstream.send(
      JSON.stringify({
        type: 'pty:signal',
        sessionId: session.sessionId,
        signal,
      }),
    );
    return true;
  }

  /**
   * Closes the active PTY session for a room and cleans up its upstream socket and lock.
   */
  async closeSession(roomId, reason = 'client_close') {
    const session = this.roomSessions.get(roomId);
    if (!session) return false;
    this.roomSessions.delete(roomId);
    session.status = 'exited';
    this.releaseLock(roomId, null, 'session_ended');

    try {
      session.upstream.send(
        JSON.stringify({
          type: 'pty:close',
          sessionId: session.sessionId,
          reason,
        }),
      );
    } catch {
      // ignore if socket already closed
    }

    try {
      session.upstream.close();
    } catch {
      // ignore
    }

    return true;
  }

  listSessions() {
    return Array.from(this.roomSessions.values()).map((s) => ({
      sessionId: s.sessionId,
      roomId: s.roomId,
      language: s.language,
      status: s.status,
      requesterId: s.requesterId,
      requesterName: s.requesterName,
      cols: s.meta?.cols ?? 80,
      rows: s.meta?.rows ?? 24,
      inputLock: this.getLock(s.roomId),
    }));
  }

  getStats() {
    return {
      activeSessions: this.roomSessions.size,
      connectedRooms: this.roomPeers.size,
      lockedRooms: this.roomLocks.size,
    };
  }

  async shutdown() {
    const roomIds = Array.from(this.roomSessions.keys());
    await Promise.all(roomIds.map((id) => this.closeSession(id, 'gateway_shutdown')));
    for (const roomId of Array.from(this.roomLocks.keys())) {
      this.releaseLock(roomId, null, 'gateway_shutdown');
    }
  }

  #authorizeActor(roomId, actor) {
    const peerId = typeof actor === 'string' ? actor : actor?.peerId;
    if (!peerId) {
      // Untracked/legacy callers bypass peer lock ownership checks while keeping existing locks alive
      const existing = this.roomLocks.get(roomId);
      if (existing) {
        this.#scheduleLockTimeout(roomId, existing);
      }
      return true;
    }

    const existing = this.roomLocks.get(roomId);
    if (!existing) {
      const result = this.acquireLock(roomId, {
        peerId,
        peerName: typeof actor === 'object' ? actor.peerName : null,
        peerColor: typeof actor === 'object' ? actor.peerColor : null,
      });
      return result.granted;
    }

    if (existing.holderId !== peerId) {
      return false;
    }

    this.#scheduleLockTimeout(roomId, existing);
    return true;
  }

  #scheduleLockTimeout(roomId, record) {
    if (record.idleTimer) {
      clearTimeout(record.idleTimer);
    }
    const now = Date.now();
    record.lastActivityAt = now;
    record.expiresAt = now + this.lockIdleTimeoutMs;
    record.idleTimer = setTimeout(() => {
      if (this.roomLocks.get(roomId) === record) {
        this.releaseLock(roomId, null, 'idle_timeout');
      }
    }, this.lockIdleTimeoutMs);
    record.idleTimer.unref?.();
  }

  #serializeLock(record) {
    if (!record) return null;
    return {
      holderId: record.holderId,
      holderName: record.holderName,
      holderColor: record.holderColor,
      acquiredAt: record.acquiredAt,
      lastActivityAt: record.lastActivityAt,
      expiresAt: record.expiresAt,
    };
  }

  #broadcastRoom(roomId, payload) {
    const peers = this.roomPeers.get(roomId);
    if (!peers) return;
    for (const peer of peers) {
      peer.sendJson(payload);
    }
  }
}
