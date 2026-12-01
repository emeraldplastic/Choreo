export const CONFIG = {
  PORT: process.env.RUNNER_PORT || 3002,
  HOST: process.env.RUNNER_HOST || '0.0.0.0',
  MIN_TIMEOUT_MS: 100,
  DEFAULT_TIMEOUT_MS: 10000,
  MAX_TIMEOUT_MS: 30000,
  STATS_POLL_INTERVAL_MS: 150,
  DOCKER_STOP_GRACE_MS: 1000,
  MAX_BUFFER_BYTES: 1024 * 1024, // 1MB buffer limit
  RESOURCE_LIMITS: {
    MEMORY: '128m',
    MEMORY_SWAP: '128m',
    CPUS: '0.5',
    PIDS_LIMIT: 64,
    NETWORK: 'none',
    READ_ONLY: true,
  },
  IMAGES: {
    javascript: process.env.DOCKER_IMAGE_JS || 'node:20-alpine',
    python: process.env.DOCKER_IMAGE_PYTHON || 'python:3.11-alpine',
  },
};
