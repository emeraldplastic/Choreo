# 🗓️ Choreo: 15-Day Completion & Deployment Checkpoints

A human-paced, day-by-day execution plan to take **Choreo** from Milestone #10 (62.5% complete) through full feature completion, security hardening, CI/CD, and production deployment.

> **How to use:** Say `"again"` on any day to implement, test, and push the next unchecked checkpoint in order.

---

## Week 1 of Remaining Work: Polyglot & Multi-File Workspace (Days 1–5)

- [x] **Day 1 — C++ Runner Runtime & Compile-Then-Run Pipeline** (`Roadmap #11a`)
  - Add `cpp` (`gcc:13-alpine`) support in `runner/src/languages.js` and `runner/src/config.js`.
  - Support two-phase compile + execute for compiled languages inside isolated `/tmp` execution dirs, with clear compiler diagnostics on `stderr`.
- [x] **Day 2 — Rust Runner Runtime & Polyglot Warm Pool Support** (`Roadmap #11b`)
  - Add `rust` (`rust:1.82-alpine`) to `runner/src/languages.js` and `containerPool.js` (`buildWarmExecArgs`).
  - Add unit tests verifying C++ and Rust command vectors, compile-error handling, and warm-pool stats.
- [x] **Day 3 — Collaborative Language Selector Sync via Yjs** (`Roadmap #11c`)
  - Sync active language (`javascript` | `python` | `cpp` | `rust`) through a shared `Y.Map('meta')` in `useCollaboration.ts`.
  - Add C++/Rust syntax highlighting and language selector options in `Editor.tsx` and `Header.tsx`.
- [x] **Day 4 — Multi-File CRDT Store (`Y.Map` of `Y.Text`)** (`Roadmap #12a`)
  - Create `useProjectFiles.ts` managing virtual project files (`Y.Map<Y.Text>`) with create, rename, delete, and active-file selection.
  - Seed language-aware starter files cleanly.
- [ ] **Day 5 — Multi-File Tabs & Collapsible File Tree UI** (`Roadmap #12b`)
  - Add `FileTabs.tsx` and `FileTree.tsx` components in `client/src/components/`.
  - Rebind `Editor.tsx` (`yCollab`) dynamically to the active `Y.Text` and pass the active file to `/api/run`.

---

## Week 2 of Remaining Work: Interactive PTY & Arbitration (Days 6–10)

- [ ] **Day 6 — Runner Interactive PTY Session Manager** (`Roadmap #13a`)
  - Create `runner/src/ptySession.js` for bidirectional interactive sessions (PTY / duplex stdin-stdout streaming, resize, and signal handling) with unit tests.
- [ ] **Day 7 — Gateway Bidirectional PTY WebSocket Bridge** (`Roadmap #13b`)
  - Add `/ws/pty` WebSocket endpoint in `server/src/index.js` forwarding `stdin`, `resize`, and `signal` frames between room peers and the runner.
- [ ] **Day 8 — Client Interactive `xterm.js` Input Wiring** (`Roadmap #13c`)
  - Wire `term.onData` and `term.onResize` in `TerminalPanel.tsx` and `useExecutionStream.ts` so peers can type interactive `stdin` (e.g., Python `input()`, CLI prompts) directly in the terminal.
- [ ] **Day 9 — Terminal Input Lock & Floor-Control Arbitration** (`Roadmap #14`)
  - Add room-scoped input lock arbitration (acquire, release, idle timeout) on the gateway and a live `"Input locked by User X"` / `"Take Control"` indicator in `TerminalPanel.tsx`, plus unit tests.
- [ ] **Day 10 — Seccomp Profile & Non-Root Sandbox Hardening** (`Roadmap #15`)
  - Add `runner/seccomp-sandbox.json` blocking dangerous syscalls (`ptrace`, `mount`, `chroot`, `kexec_load`, `reboot`, etc.).
  - Enforce `--security-opt=seccomp=...`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, and `--user=65534:65534` (`nobody:nogroup`) in `dockerSandbox.js` & `containerPool.js`, with unit tests.

---

## Week 3 of Remaining Work: Packaging, CI/CD & Deployment (Days 11–15)

- [ ] **Day 11 — Environment Configs, Gateway Polish & Build Readiness** (`Pre-deploy`)
  - Add `.env.example` for `client/`, `server/`, and `runner/`, configure CORS/graceful shutdown on gateway, and verify production config wiring.
- [ ] **Day 12 — Service Dockerfiles (`client`, `server`, `runner`)** (`Roadmap #16a`)
  - Add `client/Dockerfile` (Vite build + Nginx reverse proxy for `/api` & `/ws`), `server/Dockerfile`, and `runner/Dockerfile`.
- [ ] **Day 13 — One-Command `docker-compose.yml` & E2E Smoke Test** (`Roadmap #16b`)
  - Add root `docker-compose.yml` connecting `client`, `server`, and `runner` (with healthchecks and Docker socket config) plus an automated smoke-test script.
- [ ] **Day 14 — GitHub Actions CI Workflow** (`Roadmap #16c`)
  - Add `.github/workflows/ci.yml` running runner & server tests, client lint/typecheck/build, and Docker image/compose validation.
- [ ] **Day 15 — Production Deployment Guide & Final Release Polish** (`Launch`)
  - Add `DEPLOYMENT.md` (cloud VM/VPS setup, HTTPS/WSS termination, firewall/Docker security checklist), update `README.md`, and mark `ROADMAP.md` 100% complete.
