import { fileURLToPath } from 'node:url';

export const DEFAULT_SECCOMP_PROFILE_PATH = fileURLToPath(
  new URL('../seccomp-sandbox.json', import.meta.url),
);

export const CONFIG = {
  PORT: process.env.RUNNER_PORT || 3002,
  HOST: process.env.RUNNER_HOST || '0.0.0.0',
  MIN_TIMEOUT_MS: 100,
  DEFAULT_TIMEOUT_MS: 10000,
  MAX_TIMEOUT_MS: 30000,
  COMPILE_TIMEOUT_MS: 15000,
  STATS_POLL_INTERVAL_MS: 150,
  DOCKER_STOP_GRACE_MS: 1000,
  MAX_BUFFER_BYTES: 1024 * 1024, // 1MB buffer limit
  POOL: {
    ENABLED: process.env.RUNNER_POOL_ENABLED !== 'false',
    SIZE_PER_LANGUAGE: Math.max(0, Number(process.env.RUNNER_POOL_SIZE) || 2),
    MAX_USES_PER_WORKER: Math.max(1, Number(process.env.RUNNER_MAX_USES) || 25),
    WARMUP_TIMEOUT_MS: 15000,
  },
  PTY: {
    DEFAULT_TIMEOUT_MS: 60000,
    MAX_TIMEOUT_MS: 180000,
    MAX_SESSIONS: Math.max(1, Number(process.env.RUNNER_MAX_PTY_SESSIONS) || 20),
    DEFAULT_COLS: 80,
    DEFAULT_ROWS: 24,
  },
  RESOURCE_LIMITS: {
    MEMORY: '128m',
    MEMORY_SWAP: '128m',
    CPUS: '0.5',
    PIDS_LIMIT: 64,
    NETWORK: 'none',
    READ_ONLY: true,
  },
  SECURITY: {
    USER: process.env.RUNNER_SANDBOX_USER || '65534:65534', // nobody:nogroup
    CAP_DROP: 'ALL',
    NO_NEW_PRIVILEGES: process.env.RUNNER_NO_NEW_PRIVILEGES !== 'false',
    SECCOMP_PROFILE: process.env.RUNNER_SECCOMP_PROFILE || DEFAULT_SECCOMP_PROFILE_PATH,
  },
  IMAGES: {
    javascript: process.env.DOCKER_IMAGE_JS || 'node:20-alpine',
    python: process.env.DOCKER_IMAGE_PYTHON || 'python:3.11-alpine',
    cpp: process.env.DOCKER_IMAGE_CPP || 'gcc:13-alpine',
    rust: process.env.DOCKER_IMAGE_RUST || 'rust:1.82-alpine',
  },
};

/**
 * Returns hardened Docker CLI security flags enforced on all sandboxed containers.
 */
export function buildSandboxSecurityArgs({
  user = CONFIG.SECURITY.USER,
  capDrop = CONFIG.SECURITY.CAP_DROP,
  noNewPrivileges = CONFIG.SECURITY.NO_NEW_PRIVILEGES,
  seccompProfile = CONFIG.SECURITY.SECCOMP_PROFILE,
} = {}) {
  const args = [];
  if (user) {
    args.push(`--user=${user}`);
  }
  if (capDrop) {
    args.push(`--cap-drop=${capDrop}`);
  }
  if (noNewPrivileges) {
    args.push('--security-opt=no-new-privileges:true');
  }
  if (seccompProfile) {
    args.push(`--security-opt=seccomp=${seccompProfile}`);
  }
  return args;
}
