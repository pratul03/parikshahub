import { Queue, Worker, type JobsOptions, type Processor, type WorkerOptions } from 'bullmq';
import { createRedisClient } from './redis.js';
import { getCorrelationId, runWithCorrelationId } from './correlation.js';
import { createLogger } from './logger.js';
import { recordTraceStep } from './events.js';

export const QUEUES = {
  ADMIT_CARD: 'admit-card-jobs',
  SCAN_INGEST: 'scan-ingest-jobs',
  SCORING: 'scoring-jobs',
  NOTIFICATION: 'notification-jobs',
  SMS_DISPATCH: 'sms-dispatch-jobs',
  WHATSAPP_DISPATCH: 'whatsapp-dispatch-jobs',
  DEPT_WEBHOOK: 'dept-webhook-jobs',
} as const;

export function createQueue(name: string) {
  const connection = createRedisClient();
  const queue = new Queue(name, {
    connection,
    defaultJobOptions: {
      attempts: 4,
      backoff: {
        type: 'exponential',
        delay: 300,
      },
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });
  return queue;
}

export async function enqueueJob<T extends Record<string, unknown>>(
  queue: Queue,
  jobName: string,
  data: T,
  opts?: JobsOptions
) {
  const correlationId = getCorrelationId();
  return queue.add(
    jobName,
    {
      ...data,
      correlationId,
    },
    opts
  );
}

export function createManagedWorker<T extends Record<string, unknown>>(
  queueName: string,
  serviceName: string,
  processor: Processor<T & { correlationId?: string }>,
  extraOpts?: Omit<WorkerOptions, 'connection'>
) {
  const connection = createRedisClient();
  const dlqQueue = createQueue(`${queueName}-dlq`);
  const logger = createLogger(serviceName);

  const worker = new Worker<T & { correlationId?: string }>(
    queueName,
    async (job) => {
      const correlationId = (job.data?.correlationId as string) || 'no-correlation-id';
      return runWithCorrelationId(correlationId, async () => {
        await recordTraceStep(correlationId, {
          service: serviceName,
          action: `JOB_STARTED:${queueName}:${job.name}`,
          detail: { jobId: job.id, attempt: job.attemptsMade + 1 },
        });
        return processor(job);
      });
    },
    {
      connection,
      concurrency: 5,
      ...extraOpts,
    }
  );

  worker.on('failed', async (job, err) => {
    if (!job) return;
    const correlationId = job.data?.correlationId || 'no-correlation-id';
    const maxAttempts = job.opts.attempts || 4;
    logger.warn(`Job failed in ${queueName}`, {
      jobId: job.id,
      name: job.name,
      attemptsMade: job.attemptsMade,
      error: err.message,
    });
    if (job.attemptsMade >= maxAttempts) {
      await dlqQueue.add('dlq-entry', {
        originalQueue: queueName,
        originalJobId: job.id,
        originalName: job.name,
        data: job.data,
        error: err.message,
        failedAt: new Date().toISOString(),
      });
      await recordTraceStep(correlationId, {
        service: serviceName,
        action: `JOB_DLQ:${queueName}:${job.name}`,
        detail: { jobId: job.id, error: err.message },
      });
    }
  });

  return { worker, dlqQueue };
}
