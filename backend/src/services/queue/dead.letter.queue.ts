import { SafeLogger } from '../../utils/safe-logger.js';

export interface DLQJob<T = any> {
  id: string;
  actionType: string;
  payload: T;
  attempts: number;
  maxRetries: number;
  lastError: string;
  createdAt: string;
  nextRetryAt: number;
  status: 'pending' | 'retrying' | 'succeeded' | 'dead';
}

export class DeadLetterQueue {
  private queue: DLQJob[] = [];

  /**
   * Enqueues a failed side-effect job for automated retry without leaking raw PHI in logs.
   */
  enqueue<T>(actionType: string, payload: T, error: string, maxRetries: number = 3): DLQJob<T> {
    const safeError = SafeLogger.sanitizeText(error);
    const job: DLQJob<T> = {
      id: `dlq-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      actionType,
      payload,
      attempts: 1,
      maxRetries,
      lastError: safeError,
      createdAt: new Date().toISOString(),
      nextRetryAt: Date.now() + 60000, // 1 minute exponential backoff
      status: 'pending',
    };

    this.queue.push(job);
    SafeLogger.warn('DLQ', `Enqueued ${job.id} (${actionType}) for retry: ${safeError}`);
    return job;
  }

  /**
   * Returns all active DLQ jobs
   */
  getJobs(): DLQJob[] {
    return [...this.queue];
  }

  /**
   * Marks a job as resolved/succeeded
   */
  resolveJob(jobId: string): void {
    const job = this.queue.find((j) => j.id === jobId);
    if (job) {
      job.status = 'succeeded';
      SafeLogger.info('DLQ', `Job ${jobId} (${job.actionType}) succeeded.`);
    }
  }

  /**
   * Executes due pending jobs (or all pending jobs when forceDue is true) with bounded exponential backoff.
   */
  async processPending(
    handler: (job: DLQJob) => Promise<void>,
    options?: { actionType?: string; forceDue?: boolean }
  ): Promise<{ attempted: number; succeeded: number; failed: number; dead: number }> {
    const now = Date.now();
    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    let dead = 0;

    for (const job of this.queue) {
      if (job.status !== 'pending' && job.status !== 'retrying') continue;
      if (options?.actionType && job.actionType !== options.actionType) continue;
      if (!options?.forceDue && job.nextRetryAt > now) continue;

      attempted += 1;
      job.status = 'retrying';
      try {
        await handler(job);
        this.resolveJob(job.id);
        succeeded += 1;
      } catch (err: any) {
        job.attempts += 1;
        job.lastError = SafeLogger.sanitizeText(err?.message || String(err));
        if (job.attempts >= job.maxRetries) {
          job.status = 'dead';
          dead += 1;
        } else {
          job.status = 'pending';
          job.nextRetryAt = Date.now() + 60000 * Math.pow(2, job.attempts - 1);
          failed += 1;
        }
      }
    }

    return { attempted, succeeded, failed, dead };
  }
}

export const deadLetterQueue = new DeadLetterQueue();
