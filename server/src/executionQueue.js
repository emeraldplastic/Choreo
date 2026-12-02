import { randomUUID } from 'node:crypto';

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_QUEUE_SIZE = 50;
const JOB_RETENTION_MS = 5 * 60 * 1000;

/**
 * Parses an NDJSON ReadableStream line-by-line and invokes `onEvent` for each valid JSON line.
 */
export async function consumeNdjsonStream(bodyStream, onEvent) {
  const reader = bodyStream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        onEvent(JSON.parse(line));
      }
      newlineIndex = buffer.indexOf('\n');
    }
  }

  const tail = (buffer + decoder.decode()).trim();
  if (tail) {
    onEvent(JSON.parse(tail));
  }
}

export class ExecutionQueue {
  /**
   * @param {object} options
   * @param {string} options.runnerUrl
   * @param {number} [options.maxConcurrent]
   * @param {number} [options.maxQueueSize]
   * @param {typeof fetch} [options.fetchImpl]
   */
  constructor({
    runnerUrl,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    maxQueueSize = DEFAULT_MAX_QUEUE_SIZE,
    fetchImpl = fetch,
  }) {
    this.runnerUrl = runnerUrl;
    this.maxConcurrent = maxConcurrent;
    this.maxQueueSize = maxQueueSize;
    this.fetchImpl = fetchImpl;

    this.pending = [];
    this.activeCount = 0;
    this.jobs = new Map();
    this.subscribers = new Map();
  }

  /**
   * Enqueues a new execution task and returns job metadata + completion promise.
   */
  enqueue({ language, code, timeoutMs, stdin = '', roomId = null, requesterId = null }) {
    if (this.pending.length >= this.maxQueueSize) {
      const err = new Error('Execution queue is full; please retry shortly');
      err.statusCode = 429;
      throw err;
    }

    const jobId = `job-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const job = {
      jobId,
      language,
      code,
      timeoutMs,
      stdin,
      roomId,
      requesterId,
      status: 'queued',
      queuedAt: now,
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
      events: [],
    };

    this.jobs.set(jobId, job);

    let resolveDone;
    let rejectDone;
    const completion = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const queuePosition = this.pending.length + 1;
    this.#emit(jobId, {
      type: 'exec:queued',
      jobId,
      language,
      roomId,
      requesterId,
      queuePosition,
      timestamp: now,
    });

    this.pending.push({ job, resolveDone, rejectDone });
    queueMicrotask(() => this.#drain());

    return {
      jobId,
      status: job.status,
      queuePosition,
      completion,
    };
  }

  /**
   * Subscribes a listener to a job's event stream, replaying any previously buffered events.
   * Returns an unsubscribe function, or null if the job does not exist.
   */
  subscribe(jobId, listener) {
    const job = this.jobs.get(jobId);
    if (!job) return null;

    for (const event of job.events) {
      listener(event);
    }

    if (job.status === 'completed' || job.status === 'failed' || job.status === 'timeout') {
      return () => {};
    }

    let listeners = this.subscribers.get(jobId);
    if (!listeners) {
      listeners = new Set();
      this.subscribers.set(jobId, listeners);
    }
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.subscribers.delete(jobId);
      }
    };
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      jobId: job.jobId,
      language: job.language,
      roomId: job.roomId,
      requesterId: job.requesterId,
      status: job.status,
      queuedAt: job.queuedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      queueWaitMs: job.startedAt ? job.startedAt - job.queuedAt : Date.now() - job.queuedAt,
      result: job.result,
      error: job.error,
    };
  }

  getStats() {
    return {
      activeCount: this.activeCount,
      queuedCount: this.pending.length,
      maxConcurrent: this.maxConcurrent,
      maxQueueSize: this.maxQueueSize,
      trackedJobs: this.jobs.size,
    };
  }

  #emit(jobId, event) {
    const job = this.jobs.get(jobId);
    if (job) {
      job.events.push(event);
    }

    const listeners = this.subscribers.get(jobId);
    if (listeners) {
      for (const listener of listeners) {
        listener(event);
      }
    }
  }

  #drain() {
    while (this.activeCount < this.maxConcurrent && this.pending.length > 0) {
      const entry = this.pending.shift();
      this.activeCount += 1;
      void this.#runEntry(entry).finally(() => {
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.#drain();
      });
    }
  }

  async #runEntry({ job, resolveDone, rejectDone }) {
    job.status = 'running';
    job.startedAt = Date.now();
    const queueWaitMs = job.startedAt - job.queuedAt;

    try {
      const response = await this.fetchImpl(`${this.runnerUrl}/execute/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId: job.jobId,
          language: job.language,
          code: job.code,
          timeoutMs: job.timeoutMs,
          stdin: job.stdin,
        }),
      });

      const contentType = response.headers?.get?.('content-type') || '';

      if (!response.ok) {
        const errorBody = await response.text();
        let message = `Runner responded with status ${response.status}`;
        try {
          const parsed = JSON.parse(errorBody);
          if (parsed?.error) message = parsed.error;
        } catch {
          if (errorBody) message = errorBody;
        }
        throw new Error(message);
      }

      if (contentType.includes('application/x-ndjson') && response.body) {
        let finalResult = null;

        await consumeNdjsonStream(response.body, (runnerEvent) => {
          if (runnerEvent.type === 'started') {
            this.#emit(job.jobId, {
              type: 'exec:started',
              jobId: job.jobId,
              language: job.language,
              queueWaitMs,
              timeoutMs: runnerEvent.timeoutMs,
              timestamp: runnerEvent.timestamp || Date.now(),
            });
          } else if (runnerEvent.type === 'stdout' || runnerEvent.type === 'stderr') {
            this.#emit(job.jobId, {
              type: `exec:${runnerEvent.type}`,
              jobId: job.jobId,
              chunk: runnerEvent.chunk,
              timestamp: runnerEvent.timestamp || Date.now(),
            });
          } else if (runnerEvent.type === 'done') {
            finalResult = { ...runnerEvent.result, jobId: job.jobId, queueWaitMs };
          } else if (runnerEvent.type === 'error') {
            throw new Error(runnerEvent.error || 'Runner streaming failure');
          }
        });

        if (!finalResult) {
          throw new Error('Runner stream ended without a completion event');
        }

        job.result = finalResult;
        job.finishedAt = Date.now();
        job.status = finalResult.status === 'timeout' ? 'timeout' : 'completed';

        this.#emit(job.jobId, {
          type: 'exec:done',
          jobId: job.jobId,
          result: finalResult,
          timestamp: job.finishedAt,
        });

        resolveDone(finalResult);
      } else {
        const result = await response.json();
        const enriched = { ...result, jobId: job.jobId, queueWaitMs };
        job.result = enriched;
        job.finishedAt = Date.now();
        job.status = enriched.status === 'timeout' ? 'timeout' : 'completed';

        this.#emit(job.jobId, {
          type: 'exec:started',
          jobId: job.jobId,
          language: job.language,
          queueWaitMs,
          timestamp: job.startedAt,
        });
        if (enriched.stdout) {
          this.#emit(job.jobId, {
            type: 'exec:stdout',
            jobId: job.jobId,
            chunk: enriched.stdout,
            timestamp: job.finishedAt,
          });
        }
        if (enriched.stderr) {
          this.#emit(job.jobId, {
            type: 'exec:stderr',
            jobId: job.jobId,
            chunk: enriched.stderr,
            timestamp: job.finishedAt,
          });
        }
        this.#emit(job.jobId, {
          type: 'exec:done',
          jobId: job.jobId,
          result: enriched,
          timestamp: job.finishedAt,
        });

        resolveDone(enriched);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      job.status = 'failed';
      job.error = message;
      job.finishedAt = Date.now();

      this.#emit(job.jobId, {
        type: 'exec:error',
        jobId: job.jobId,
        error: message,
        queueWaitMs,
        timestamp: job.finishedAt,
      });

      rejectDone(err);
    } finally {
      this.subscribers.delete(job.jobId);
      const cleanupTimer = setTimeout(() => {
        this.jobs.delete(job.jobId);
      }, JOB_RETENTION_MS);
      if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
    }
  }
}
