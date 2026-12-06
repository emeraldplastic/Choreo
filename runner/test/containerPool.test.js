import test from 'node:test';
import assert from 'node:assert/strict';
import { ContainerPool } from '../src/containerPool.js';

function createFakeDockerHarness({ failSpawns = 0, failCleanups = new Set() } = {}) {
  const activeContainers = new Set();
  const removedContainers = [];
  const execCalls = [];
  let spawnAttempts = 0;
  let remainingSpawnFailures = failSpawns;

  const runDockerCmd = async (args) => {
    const subcommand = args[0];
    if (subcommand === 'run') {
      spawnAttempts += 1;
      const nameIdx = args.indexOf('--name');
      const name = nameIdx !== -1 ? args[nameIdx + 1] : `unknown-${spawnAttempts}`;
      if (remainingSpawnFailures > 0) {
        remainingSpawnFailures -= 1;
        return { exitCode: 1, stdout: '', stderr: 'daemon temporarily busy' };
      }
      activeContainers.add(name);
      return { exitCode: 0, stdout: name, stderr: '' };
    }

    if (subcommand === 'exec') {
      const workerName = args[1] === '-i' ? args[2] : args[1];
      const cmdStr = args.at(-1) || '';
      execCalls.push({ workerName, args, cmdStr });

      if (cmdStr.startsWith('rm') || args.includes('rm')) {
        if (failCleanups.has(workerName)) {
          return { exitCode: 1, stdout: '', stderr: 'cleanup permission error' };
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }

    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const removeContainer = async (name) => {
    activeContainers.delete(name);
    removedContainers.push(name);
  };

  return {
    activeContainers,
    removedContainers,
    execCalls,
    getSpawnAttempts: () => spawnAttempts,
    runDockerCmd,
    removeContainer,
  };
}

test('ContainerPool recycles containers after maxUsesPerWorker and replaces them cleanly', async () => {
  const harness = createFakeDockerHarness();
  const pool = new ContainerPool({
    sizePerLanguage: 1,
    maxUsesPerWorker: 3,
    languages: {
      javascript: { image: 'node:20-alpine', fileExtension: 'js', fileName: 'main.js' },
    },
    runDockerCmd: harness.runDockerCmd,
    removeContainer: harness.removeContainer,
  });

  await pool.warmupAll();
  assert.equal(harness.activeContainers.size, 1);

  const seenWorkerIds = [];
  for (let i = 0; i < 6; i += 1) {
    await pool.replenish('javascript');
    const worker = pool.acquire('javascript');
    assert.ok(worker, `Expected warm worker on iteration ${i}`);
    seenWorkerIds.push(worker.id);
    await pool.release(worker, { workDir: `/tmp/job-${i}` });
  }

  // Allow any asynchronous replenish spawned on final release to settle
  await new Promise((r) => setTimeout(r, 20));

  const stats = pool.getStats();
  assert.ok(stats.workersRecycled >= 1, 'Expected at least one worker recycled after maxUses');
  assert.ok(new Set(seenWorkerIds).size >= 2, 'Expected new worker IDs after recycling');
  assert.equal(stats.inUse, 0);
  assert.equal(harness.activeContainers.size, stats.totalIdle);

  await pool.shutdown();
  assert.equal(harness.activeContainers.size, 0);
});

test('ContainerPool prevents workspace and container leaks on dirty cleanup, bursts, and duplicate release', async () => {
  const failCleanups = new Set();
  const harness = createFakeDockerHarness({ failCleanups });

  const pool = new ContainerPool({
    sizePerLanguage: 2,
    maxUsesPerWorker: 10,
    languages: {
      python: { image: 'python:3.11-alpine', fileExtension: 'py', fileName: 'main.py' },
    },
    runDockerCmd: harness.runDockerCmd,
    removeContainer: harness.removeContainer,
  });

  await pool.warmupAll();
  assert.equal(pool.getStats().totalIdle, 2);

  // 1. Acquire both workers concurrently (replenish spawns replacements in background)
  const w1 = pool.acquire('python');
  const w2 = pool.acquire('python');
  assert.ok(w1 && w2);

  // Wait for background replenishment to refill idle list to 2 while w1 & w2 are still inUse
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.getStats().totalIdle, 2);
  assert.equal(harness.activeContainers.size, 4); // 2 idle + 2 inUse

  // 2. Releasing w1 when idle list is already at capacity destroys excess container (no leak)
  await pool.release(w1, { workDir: '/tmp/job-overflow' });
  assert.equal(pool.getStats().totalIdle, 2);
  assert.ok(harness.removedContainers.includes(w1.containerName));

  // 3. Duplicate release on w1 must be a safe no-op
  const recycledBefore = pool.getStats().workersRecycled;
  await pool.release(w1, { workDir: '/tmp/job-overflow' });
  assert.equal(pool.getStats().workersRecycled, recycledBefore);

  // 4. Dirty cleanup failure on w2 taints & removes w2 instead of returning it to pool
  failCleanups.add(w2.containerName);
  await pool.release(w2, { workDir: '/tmp/job-dirty' });
  assert.equal(pool.getStats().workersTainted, 1);
  assert.ok(harness.removedContainers.includes(w2.containerName));

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.getStats().totalIdle, 2);
  assert.equal(harness.activeContainers.size, 2);

  await pool.shutdown();
  assert.equal(pool.getStats().totalTracked, 0);
  assert.equal(harness.activeContainers.size, 0);
});

test('ContainerPool recovers capacity after transient spawn failures and concurrent mixed load', async () => {
  // First 3 container spawns fail, simulating transient Docker daemon hiccup
  const harness = createFakeDockerHarness({ failSpawns: 3 });

  const pool = new ContainerPool({
    sizePerLanguage: 2,
    maxUsesPerWorker: 4,
    languages: {
      javascript: { image: 'node:20-alpine', fileExtension: 'js', fileName: 'main.js' },
      python: { image: 'python:3.11-alpine', fileExtension: 'py', fileName: 'main.py' },
    },
    runDockerCmd: harness.runDockerCmd,
    removeContainer: harness.removeContainer,
  });

  await pool.warmupAll();
  assert.equal(pool.getStats().warmupFailures, 3);
  assert.ok(pool.getStats().totalIdle < 4);

  // Recover pool now that transient failures have cleared
  await pool.warmupAll();
  assert.equal(pool.getStats().totalIdle, 4);
  assert.equal(harness.activeContainers.size, 4);

  // Run 30 concurrent mixed-language jobs (some hitting, some missing under burst, some tainted)
  const languages = ['javascript', 'python'];
  const jobs = Array.from({ length: 30 }, (_, idx) => async () => {
    const lang = languages[idx % languages.length];
    const worker = pool.acquire(lang);
    if (!worker) {
      // Simulate cold-run fallback when pool temporarily exhausted
      return;
    }
    const workDir = `/tmp/job-load-${idx}`;
    await pool.stageJobFiles({
      worker,
      workDir,
      fileName: lang === 'python' ? 'main.py' : 'main.js',
      code: 'print(1)',
    });
    await new Promise((r) => setTimeout(r, (idx % 4) * 5));
    const tainted = idx % 7 === 0;
    await pool.release(worker, { tainted, workDir });
  });

  await Promise.all(jobs.map((run) => run()));
  // Allow async replenish tasks triggered during the load burst to finish
  await new Promise((r) => setTimeout(r, 40));
  await pool.warmupAll();

  const finalStats = pool.getStats();
  assert.equal(finalStats.poolHits + finalStats.poolMisses, 30);
  assert.equal(finalStats.inUse, 0);
  assert.equal(finalStats.totalIdle, 4);
  assert.deepEqual(finalStats.idleByLanguage, { javascript: 2, python: 2 });
  assert.equal(harness.activeContainers.size, 4);

  await pool.shutdown();
  assert.equal(harness.activeContainers.size, 0);
});
