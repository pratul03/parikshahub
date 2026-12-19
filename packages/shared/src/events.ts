import { randomUUID } from 'node:crypto';
import { createRedisClient, getRedis } from './redis.js';
import { getCorrelationId, runWithCorrelationId } from './correlation.js';
import { createLogger } from './logger.js';

export const EVENTS_STREAM = 'parikshahub:events';
export const EVENTS_DLQ_STREAM = 'parikshahub:events:dlq';
export const TRACE_LIST_PREFIX = 'parikshahub:trace:';
export const EVENTS_STREAM_MAXLEN = Number(process.env.EVENTS_STREAM_MAXLEN || 100_000);

export interface EventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  version: number;
  occurredAt: string;
  correlationId: string;
  producer: string;
  payload: T;
}

export function buildEvent<T>(
  producer: string,
  eventType: string,
  payload: T,
  version: number = 1,
  correlationId?: string
): EventEnvelope<T> {
  return {
    eventId: randomUUID(),
    eventType,
    version,
    occurredAt: new Date().toISOString(),
    correlationId: correlationId || getCorrelationId(),
    producer,
    payload,
  };
}

/**
 * Upcasts older event versions to the latest shape so services on v1 and v2
 * can run side-by-side without breaking (Scenario 17).
 */
export function upcastEvent(envelope: EventEnvelope): EventEnvelope {
  if (envelope.eventType === 'CandidateAllocated' && envelope.version === 1) {
    const p = envelope.payload as Record<string, unknown>;
    return {
      ...envelope,
      version: 2,
      payload: {
        ...p,
        seatType: p.isGroundFloor ? 'GROUND_FLOOR' : 'REGULAR',
        scribeAssigned: Boolean(p.needsScribe ?? false),
        upcastedFrom: 1,
      },
    };
  }
  if (envelope.eventType === 'ResultPublished' && envelope.version === 1) {
    const p = envelope.payload as Record<string, unknown>;
    return {
      ...envelope,
      version: 2,
      payload: {
        ...p,
        revisionReason: p.reason ?? 'Initial publication',
        upcastedFrom: 1,
      },
    };
  }
  return envelope;
}

export async function recordTraceStep(
  correlationId: string,
  step: { service: string; action: string; detail?: Record<string, unknown>; ts?: string }
): Promise<void> {
  if (!correlationId || correlationId === 'no-correlation-id') return;
  const redis = getRedis();
  const key = `${TRACE_LIST_PREFIX}${correlationId}`;
  await redis.rpush(
    key,
    JSON.stringify({
      ts: step.ts || new Date().toISOString(),
      service: step.service,
      action: step.action,
      detail: step.detail || {},
    })
  );
  await redis.expire(key, 60 * 60 * 24);
}

export async function getTraceSteps(correlationId: string): Promise<Array<Record<string, unknown>>> {
  const redis = getRedis();
  const items = await redis.lrange(`${TRACE_LIST_PREFIX}${correlationId}`, 0, -1);
  return items.map((i) => JSON.parse(i));
}

export async function publishEventToStream(envelope: EventEnvelope): Promise<string> {
  const redis = getRedis();
  const id = await redis.xadd(
    EVENTS_STREAM,
    'MAXLEN',
    '~',
    String(EVENTS_STREAM_MAXLEN),
    '*',
    'eventId',
    envelope.eventId,
    'eventType',
    envelope.eventType,
    'version',
    String(envelope.version),
    'correlationId',
    envelope.correlationId,
    'producer',
    envelope.producer,
    'data',
    JSON.stringify(envelope)
  );
  await recordTraceStep(envelope.correlationId, {
    service: envelope.producer,
    action: `EVENT_PUBLISHED:${envelope.eventType}:v${envelope.version}`,
    detail: { eventId: envelope.eventId },
  });
  return id || '';
}

export interface StreamConsumerOptions {
  groupName: string;
  consumerName: string;
  serviceName: string;
  handler: (envelope: EventEnvelope) => Promise<void>;
  shouldHandle?: (eventType: string) => boolean;
}

export function startStreamConsumer(opts: StreamConsumerOptions): { stop: () => void } {
  const redis = createRedisClient();
  const logger = createLogger(opts.serviceName);
  let running = true;

  async function ensureGroup() {
    try {
      await redis.xgroup('CREATE', EVENTS_STREAM, opts.groupName, '0', 'MKSTREAM');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('BUSYGROUP')) {
        logger.error('Failed to create consumer group', { error: msg });
      }
    }
  }

  async function processEntry(entryId: string, fields: string[]) {
    let rawData = '';
    for (let i = 0; i < fields.length; i += 2) {
      if (fields[i] === 'data') {
        rawData = fields[i + 1];
        break;
      }
    }
    if (!rawData) {
      await redis.xack(EVENTS_STREAM, opts.groupName, entryId);
      return;
    }

    const parsed = JSON.parse(rawData) as EventEnvelope;
    if (opts.shouldHandle && !opts.shouldHandle(parsed.eventType)) {
      await redis.xack(EVENTS_STREAM, opts.groupName, entryId);
      return;
    }

    const upcasted = upcastEvent(parsed);
    await runWithCorrelationId(upcasted.correlationId, async () => {
      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await opts.handler(upcasted);
          await recordTraceStep(upcasted.correlationId, {
            service: opts.serviceName,
            action: `EVENT_CONSUMED:${upcasted.eventType}:v${upcasted.version}`,
            detail: { eventId: upcasted.eventId },
          });
          await redis.xack(EVENTS_STREAM, opts.groupName, entryId);
          return;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn('Event handler failed', {
            eventId: upcasted.eventId,
            eventType: upcasted.eventType,
            attempt,
            error: msg,
          });
          if (attempt === maxAttempts) {
            await redis.xadd(
              EVENTS_DLQ_STREAM,
              '*',
              'group',
              opts.groupName,
              'eventId',
              upcasted.eventId,
              'eventType',
              upcasted.eventType,
              'error',
              msg,
              'data',
              rawData
            );
            await redis.xack(EVENTS_STREAM, opts.groupName, entryId);
          } else {
            await new Promise((r) => setTimeout(r, 150 * attempt));
          }
        }
      }
    });
  }

  async function loop() {
    await ensureGroup();
    // First reclaim any pending entries for this consumer
    let cursor = '0-0';
    while (running) {
      try {
        const res = (await redis.xreadgroup(
          'GROUP',
          opts.groupName,
          opts.consumerName,
          'COUNT',
          20,
          'BLOCK',
          1000,
          'STREAMS',
          EVENTS_STREAM,
          cursor
        )) as Array<[string, Array<[string, string[]]>]> | null;

        if (!res || res.length === 0) {
          cursor = '>';
          continue;
        }

        const [, entries] = res[0];
        if (entries.length === 0) {
          cursor = '>';
          continue;
        }

        for (const [entryId, fields] of entries) {
          await processEntry(entryId, fields);
        }
      } catch (err: unknown) {
        if (!running) break;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('NOGROUP')) {
          await ensureGroup();
        } else {
          logger.error('Stream loop error', { error: msg });
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
  }

  void loop();

  return {
    stop: () => {
      running = false;
      redis.disconnect();
    },
  };
}
