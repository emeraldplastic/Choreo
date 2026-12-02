import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionQueue } from '../src/executionQueue.js';

function makeNdjsonResponse(events, delayMs = 0) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for (const evt of events) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        controller.enqueue(encoder.encode(`${JSON.stringify(evt)}\n`));
      }
      controller.close();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

test('ExecutionQueue streams NDJSON stdout/stderr events and replays to late subscribers', async () => {
  const queue = new ExecutionQueue({
    runnerUrl: 'http://runner.local:3002',
    fetchImpl: async () =>
      makeNdjsonResponse([
        { type: 'started', language: 'javascript', timeoutMs: 10000 },
        { type: 'stdout', chunk: 'hello stream\n' },
        { type: 'stderr', chunk: 'warn stream\n' },
        {
          type: 'done',
          result: {
            status: 'success',
            exitCode: 0,
            stdout: 'hello stream',
            stderr: 'warn stream',
            durationMs: 12,
          },
        },
      ]),
  });

  const { jobId, completion } = queue.enqueue({
    language: 'javascript',
    code: 'console.log("hello stream")',
    roomId: 'room-1',
    requesterId: 'peer-1',
  });

  const received = [];
  const unsub = queue.subscribe(jobId, (evt) => received.push(evt));

  const finalResult = await completion;
  unsub?.();

  assert.equal(finalResult.status, 'success');
  assert.equal(finalResult.jobId, jobId);

  const types = received.map((e) => e.type);
  assert.deepEqual(types, [
    'exec:queued',
    'exec:started',
    'exec:stdout',
    'exec:stderr',
    'exec:done',
  ]);
  assert.equal(received[2].chunk, 'hello stream\n');
  assert.equal(received[3].chunk, 'warn stream\n');
  assert.equal(queue.getJob(jobId)?.status, 'completed');
});

test('ExecutionQueue enforces maxConcurrent limit and drains queued tasks', async () => {
  let currentInFlight = 0;
  let peakInFlight = 0;

  const queue = new ExecutionQueue({
    runnerUrl: 'http://runner.local:3002',
    maxConcurrent: 2,
    maxQueueSize: 10,
    fetchImpl: async () => {
      currentInFlight += 1;
      peakInFlight = Math.max(peakInFlight, currentInFlight);
      try {
        return await new Promise((resolve) => {
          setTimeout(() => {
            resolve(
              makeNdjsonResponse([
                { type: 'started', language: 'javascript', timeoutMs: 5000 },
                { type: 'done', result: { status: 'success', exitCode: 0, durationMs: 5 } },
              ]),
            );
          }, 30);
        });
      } finally {
        currentInFlight -= 1;
      }
    },
  });

  const jobs = [1, 2, 3, 4].map((i) =>
    queue.enqueue({ language: 'javascript', code: `console.log(${i})` }),
  );

  assert.equal(jobs[0].queuePosition, 1);
  assert.equal(jobs[3].queuePosition, 4);

  await Promise.all(jobs.map((j) => j.completion));
  assert.ok(peakInFlight <= 2, `Expected peakInFlight <= 2, got ${peakInFlight}`);
  assert.equal(queue.getStats().activeCount, 0);
  assert.equal(queue.getStats().queuedCount, 0);
});

test('ExecutionQueue rejects new jobs with 429 when queue capacity is reached', () => {
  const queue = new ExecutionQueue({
    runnerUrl: 'http://runner.local:3002',
    maxConcurrent: 1,
    maxQueueSize: 2,
    fetchImpl: () => new Promise(() => {}),
  });

  queue.enqueue({ language: 'javascript', code: '1' });
  queue.enqueue({ language: 'javascript', code: '2' });

  assert.throws(
    () => queue.enqueue({ language: 'javascript', code: '3' }),
    (err) => err.statusCode === 429 && /queue is full/i.test(err.message),
  );
});

test('ExecutionQueue emits exec:error when runner is unreachable', async () => {
  const queue = new ExecutionQueue({
    runnerUrl: 'http://runner.local:3002',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });

  const { jobId, completion } = queue.enqueue({
    language: 'python',
    code: 'print(1)',
  });

  const events = [];
  queue.subscribe(jobId, (evt) => events.push(evt));

  await assert.rejects(completion, /ECONNREFUSED/);
  assert.equal(queue.getJob(jobId)?.status, 'failed');
  assert.equal(events.at(-1)?.type, 'exec:error');
  assert.match(events.at(-1)?.error, /ECONNREFUSED/);
});
