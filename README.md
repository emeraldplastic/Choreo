# Choreo 🎭

> **Low-Latency Collaborative Code Execution Engine**  
> Real-time collaborative code editor and isolated multi-tenant execution engine powered by **CRDTs**, **Docker sandboxing**, and **PTY multiplexing**.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## ⚡ Core Architecture

Choreo synchronizes code state across distributed peers with zero conflicts, routes execution jobs into strict, resource-capped containerized sandboxes, and multiplexes terminal I/O back to all connected collaborators in real-time.

```
┌─────────────────────────────────┐
│     Client (Browser / IDE)      │
│  - CodeMirror 6 / Monaco Editor │
│  - Yjs CRDT + Awareness         │
│  - xterm.js Terminal Output     │
└──────────────┬──────────────────┘
               │ WebSocket / WebRTC
┌──────────────▼──────────────────┐
│         Choreo Gateway          │
│  - y-websocket Sync Server      │
│  - Room & Session Orchestrator  │
│  - Execution Job Queue          │
└──────────────┬──────────────────┘
               │ gRPC / Docker API
┌──────────────▼──────────────────┐
│      Execution Engine Pool      │
│  - Pre-warmed Worker Pool       │
│  - Capped Resources & seccomp   │
│  - Node-PTY Stream Multiplexing │
└─────────────────────────────────┘
```

---

## 🔑 Key Pillars

1. **CRDT (Conflict-free Replicated Data Types)**: Deterministic, distributed multi-file state synchronization (`Y.Map<Y.Text>`) and shared language metadata using Yjs, with multi-cursor awareness and undo/redo preservation.
2. **Polyglot Containerized Sandboxing**: Pre-warmed container pools for **JavaScript** (`node:20-alpine`), **Python** (`python:3.11-alpine`), **C++** (`gcc:13-alpine`), and **Rust** (`rust:1.82-alpine`) with strict CPU/memory/PID quotas, network isolation (`--network none`), and wall-clock watchdogs.
3. **Interactive PTY Multiplexing & Floor Control**: Bidirectional pseudo-terminal I/O (`xterm.js` ↔ `/ws/pty` ↔ `node-pty`) with room-scoped input lock arbitration (`Take Control`, `Release Lock`, and idle-timeout expiry).

---

## 🚀 Quick Start (Local Development)

```bash
# Install workspace dependencies
npm install

# Start services in separate terminals
npm run dev:runner   # Execution daemon (:3002)
npm run dev:server   # Yjs + Execution + PTY Gateway (:3001)
npm run dev:client   # Vite React Client (:5173)

# Run runner & gateway test suites
npm test
```

---

## 🗺️ Roadmap & Checkpoints

See [ROADMAP.md](ROADMAP.md) for the milestone breakdown and [CHECKPOINTS.md](CHECKPOINTS.md) for daily implementation checkpoints.

---

## 📜 License

[MIT](LICENSE) © 2026 Choreo Team
