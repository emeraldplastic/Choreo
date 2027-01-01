import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { CONFIG, buildSandboxSecurityArgs } from './config.js';
import { SUPPORTED_LANGUAGES } from './languages.js';
import { forceRemoveContainer } from './watchdog.js';

/**
 * Builds `docker run -d` arguments for a long-lived, idle warm worker container.
 */
export function buildWarmWorkerArgs({ workerName, langConfig }) {
  const { MEMORY, MEMORY_SWAP, CPUS, PIDS_LIMIT, NETWORK, READ_ONLY } =
    CONFIG.RESOURCE_LIMITS;

  const args = [
    'run',
    '-d',
    '--name',
    workerName,
    `--memory=${MEMORY}`,
    `--memory-swap=${MEMORY_SWAP}`,
    `--cpus=${CPUS}`,
    `--pids-limit=${PIDS_LIMIT}`,
    `--network=${NETWORK}`,
    ...buildSandboxSecurityArgs(),
  ];

  if (READ_ONLY) {
    args.push('--read-only');
    args.push('--tmpfs', '/tmp:rw,noexec,nosuid,size=32m');
    if (langConfig.compiled) {
      args.push('--tmpfs', '/run/choreo:rw,exec,nosuid,size=32m');
    }
  }

  args.push('--workdir', '/tmp');
  args.push(langConfig.image);
  // BusyBox-compatible idle loop that handles SIGTERM immediately
  args.push('sh', '-c', "trap 'exit 0' TERM INT; while true; do sleep 3600; done");

  return args;
}

/**
 * Builds `docker exec` arguments to compile a source file inside a warm container.
 */
export function buildWarmCompileArgs({ workerName, workDir, binDir = '/run/choreo', langConfig }) {
  const sourcePath = `${workDir}/${langConfig.fileName}`;
  const outputPath = `${binDir}/main`;
  const compileCmd = langConfig
    .compileCommand(sourcePath, outputPath)
    .map((part) => `"${part}"`)
    .join(' ');

  return ['exec', '-i', workerName, 'sh', '-c', `mkdir -p "${binDir}" && ${compileCmd}`];
}

/**
 * Builds `docker exec` arguments to run a previously compiled binary inside a warm container.
 */
export function buildWarmRunArgs({ workerName, binDir = '/run/choreo' }) {
  return ['exec', '-i', workerName, `${binDir}/main`];
}

/**
 * Builds `docker exec` arguments to run code inside an already-warmed container.
 */
export function buildWarmExecArgs({ workerName, workDir, binDir = '/run/choreo', langConfig }) {
  const filePath = `${workDir}/${langConfig.fileName}`;
  if (langConfig.compiled && typeof langConfig.compileCommand === 'function') {
    const outputPath = `${binDir}/main`;
    const compileCmd = langConfig
      .compileCommand(filePath, outputPath)
      .map((part) => `"${part}"`)
      .join(' ');
    return [
      'exec',
      '-i',
      workerName,
      'sh',
      '-c',
      `mkdir -p "${binDir}" && ${compileCmd} && "${outputPath}"`,
    ];
  }

  const runtimeCmd =
    langConfig.fileExtension === 'py'
      ? `python3 -u "${filePath}"`
      : `node "${filePath}"`;

  return ['exec', '-i', workerName, 'sh', '-c', runtimeCmd];
}

function defaultRunDockerCmd(args, { stdin = '', timeoutMs = CONFIG.POOL.WARMUP_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({ exitCode: 124, stdout, stderr: 'Docker command timed out' });
    }, timeoutMs);

    if (stdin && child.stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: err.message });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

/**
 * Manages a pool of pre-warmed Docker containers per language so execution
 * jobs reuse booted runtimes via `docker exec` instead of paying cold `docker run`
 * startup latency (~1.5s -> <150ms).
 */
export class ContainerPool {
  constructor({
    enabled = CONFIG.POOL.ENABLED,
    sizePerLanguage = CONFIG.POOL.SIZE_PER_LANGUAGE,
    maxUsesPerWorker = CONFIG.POOL.MAX_USES_PER_WORKER,
    languages = SUPPORTED_LANGUAGES,
    runDockerCmd = defaultRunDockerCmd,
    removeContainer = forceRemoveContainer,
  } = {}) {
    this.enabled = enabled && sizePerLanguage > 0;
    this.sizePerLanguage = sizePerLanguage;
    this.maxUsesPerWorker = maxUsesPerWorker;
    this.languages = languages;
    this.runDockerCmd = runDockerCmd;
    this.removeContainer = removeContainer;

    this.idleByLang = new Map();
    this.inUse = new Set();
    this.warmingCounts = new Map();
    this.shuttingDown = false;

    this.stats = {
      poolHits: 0,
      poolMisses: 0,
      workersCreated: 0,
      workersRecycled: 0,
      workersTainted: 0,
      warmupFailures: 0,
    };

    for (const lang of Object.keys(this.languages)) {
      this.idleByLang.set(lang, []);
      this.warmingCounts.set(lang, 0);
    }
  }

  /**
   * Pre-warms idle containers across all supported languages.
   */
  async warmupAll() {
    if (!this.enabled || this.shuttingDown) return;
    await Promise.all(
      Object.keys(this.languages).map((lang) => this.replenish(lang)),
    );
  }

  /**
   * Ensures `sizePerLanguage` workers exist (idle + warming) for a language.
   */
  async replenish(language) {
    if (!this.enabled || this.shuttingDown) return;
    const lang = String(language).toLowerCase().trim();
    const langConfig = this.languages[lang];
    if (!langConfig) return;

    const idleList = this.idleByLang.get(lang) || [];
    const currentWarming = this.warmingCounts.get(lang) || 0;
    const deficit = this.sizePerLanguage - (idleList.length + currentWarming);

    if (deficit <= 0) return;

    const tasks = [];
    for (let i = 0; i < deficit; i += 1) {
      tasks.push(this.#spawnWorker(lang, langConfig));
    }
    await Promise.all(tasks);
  }

  async #spawnWorker(language, langConfig) {
    if (this.shuttingDown) return null;
    this.warmingCounts.set(language, (this.warmingCounts.get(language) || 0) + 1);

    const workerName = `choreo-warm-${language}-${randomUUID().slice(0, 8)}`;
    const args = buildWarmWorkerArgs({ workerName, langConfig });

    try {
      const res = await this.runDockerCmd(args);
      if (res.exitCode !== 0 || this.shuttingDown) {
        this.stats.warmupFailures += 1;
        await this.removeContainer(workerName).catch(() => {});
        return null;
      }

      const idleList = this.idleByLang.get(language);
      if (!idleList || idleList.length >= this.sizePerLanguage) {
        await this.removeContainer(workerName).catch(() => {});
        return null;
      }

      const worker = {
        id: workerName,
        containerName: workerName,
        language,
        uses: 0,
        createdAt: Date.now(),
      };

      idleList.push(worker);
      this.stats.workersCreated += 1;
      return worker;
    } catch {
      this.stats.warmupFailures += 1;
      await this.removeContainer(workerName).catch(() => {});
      return null;
    } finally {
      this.warmingCounts.set(
        language,
        Math.max(0, (this.warmingCounts.get(language) || 1) - 1),
      );
    }
  }

  /**
   * Acquires an idle warm worker for the given language, or returns null on miss.
   * Triggers background replenishment automatically.
   */
  acquire(language) {
    const lang = String(language).toLowerCase().trim();
    if (!this.enabled || this.shuttingDown) {
      this.stats.poolMisses += 1;
      return null;
    }

    const idleList = this.idleByLang.get(lang);
    if (!idleList || idleList.length === 0) {
      this.stats.poolMisses += 1;
      void this.replenish(lang);
      return null;
    }

    const worker = idleList.shift();
    this.inUse.add(worker);
    this.stats.poolHits += 1;
    void this.replenish(lang);
    return worker;
  }

  /**
   * Stages code into a fresh per-job directory inside the warm worker container.
   */
  async stageJobFiles({ worker, workDir, fileName, code }) {
    const cmd = `mkdir -p "${workDir}" && cat > "${workDir}/${fileName}"`;
    const res = await this.runDockerCmd(
      ['exec', '-i', worker.containerName, 'sh', '-c', cmd],
      { stdin: code, timeoutMs: 3000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr || 'Failed to stage job files into warm worker');
    }
  }

  /**
   * Cleans up per-job temporary source and compiled binary directories inside a warm worker.
   * Returns true if cleanup succeeded cleanly; false indicates the worker should be tainted.
   */
  async cleanupJobFiles({ worker, workDir, binDir = null }) {
    try {
      const targets = binDir ? [workDir, binDir] : [workDir];
      const res = await this.runDockerCmd(
        ['exec', worker.containerName, 'rm', '-rf', ...targets],
        { timeoutMs: 2000 },
      );
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Returns a worker to the idle pool, or recycles/destroys it if tainted,
   * dirty on cleanup, over maxUses, or exceeding pool capacity.
   */
  async release(worker, { tainted = false, workDir = null, binDir = null } = {}) {
    if (!worker || !this.inUse.has(worker)) return;
    this.inUse.delete(worker);
    worker.uses += 1;

    let cleanupHealthy = true;
    if (!tainted && !this.shuttingDown && workDir) {
      cleanupHealthy = await this.cleanupJobFiles({ worker, workDir, binDir });
    }

    const isTainted = tainted || !cleanupHealthy;
    const idleList = this.idleByLang.get(worker.language);
    const overCapacity = !idleList || idleList.length >= this.sizePerLanguage;
    const shouldDestroy =
      isTainted ||
      this.shuttingDown ||
      worker.uses >= this.maxUsesPerWorker ||
      overCapacity;

    if (shouldDestroy) {
      if (isTainted) this.stats.workersTainted += 1;
      else this.stats.workersRecycled += 1;

      await this.removeContainer(worker.containerName).catch(() => {});
      if (!this.shuttingDown) {
        void this.replenish(worker.language);
      }
      return;
    }

    idleList.push(worker);
  }

  /**
   * Destroys all idle and in-use warm workers gracefully.
   */
  async shutdown() {
    this.shuttingDown = true;
    const allWorkers = [...this.inUse];
    for (const list of this.idleByLang.values()) {
      allWorkers.push(...list);
      list.length = 0;
    }
    this.inUse.clear();

    await Promise.all(
      allWorkers.map((w) => this.removeContainer(w.containerName).catch(() => {})),
    );
  }

  getStats() {
    const idleByLanguage = {};
    let totalIdle = 0;
    for (const [lang, list] of this.idleByLang.entries()) {
      idleByLanguage[lang] = list.length;
      totalIdle += list.length;
    }

    return {
      enabled: this.enabled,
      sizePerLanguage: this.sizePerLanguage,
      maxUsesPerWorker: this.maxUsesPerWorker,
      totalIdle,
      inUse: this.inUse.size,
      totalTracked: totalIdle + this.inUse.size,
      idleByLanguage,
      ...this.stats,
    };
  }
}
