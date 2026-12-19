import { getPrisma, Prisma } from './db.js';
import { buildEvent, publishEventToStream, type EventEnvelope } from './events.js';
import { createLogger } from './logger.js';

export type OutboxSchema = 'app_svc' | 'alloc_svc' | 'scoring_svc' | 'notif_svc';
export type EventSchema = OutboxSchema | 'read_svc';

export async function insertOutboxEvent(
  tx: Prisma.TransactionClient,
  schema: OutboxSchema,
  producer: string,
  eventType: string,
  payload: Record<string, unknown>,
  version: number = 1,
  correlationId?: string
): Promise<EventEnvelope> {
  const envelope = buildEvent(producer, eventType, payload, version, correlationId);
  const data = {
    id: envelope.eventId,
    eventType: envelope.eventType,
    version: envelope.version,
    correlationId: envelope.correlationId,
    payload: envelope as unknown as Prisma.InputJsonValue,
  };

  if (schema === 'app_svc') await tx.appOutboxEvent.create({ data });
  else if (schema === 'alloc_svc') await tx.allocOutboxEvent.create({ data });
  else if (schema === 'scoring_svc') await tx.scoringOutboxEvent.create({ data });
  else await tx.notifOutboxEvent.create({ data });

  return envelope;
}

export function startOutboxRelay(schema: OutboxSchema, serviceName: string, intervalMs: number = 150): { stop: () => void } {
  const prisma = getPrisma();
  const logger = createLogger(serviceName);
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let busy = false;
  let tickCount = 0;
  const retentionMs = Number(process.env.OUTBOX_RETENTION_DAYS || 7) * 24 * 60 * 60 * 1000;

  async function prunePublished() {
    const cutoff = new Date(Date.now() - retentionMs);
    if (schema === 'app_svc') {
      await prisma.appOutboxEvent.deleteMany({ where: { publishedAt: { lt: cutoff } } });
    } else if (schema === 'alloc_svc') {
      await prisma.allocOutboxEvent.deleteMany({ where: { publishedAt: { lt: cutoff } } });
    } else if (schema === 'scoring_svc') {
      await prisma.scoringOutboxEvent.deleteMany({ where: { publishedAt: { lt: cutoff } } });
    } else {
      await prisma.notifOutboxEvent.deleteMany({ where: { publishedAt: { lt: cutoff } } });
    }
  }

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      tickCount += 1;
      if (tickCount % 1000 === 0) {
        await prunePublished();
      }
      await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRawUnsafe<Array<{ id: string; payload: EventEnvelope }>>(
          `SELECT id, payload FROM ${schema}.outbox_events
           WHERE published_at IS NULL
           ORDER BY created_at ASC
           LIMIT 50
           FOR UPDATE SKIP LOCKED`
        );
        for (const row of rows) {
          await publishEventToStream(row.payload);
          const now = new Date();
          if (schema === 'app_svc') {
            await tx.appOutboxEvent.update({ where: { id: row.id }, data: { publishedAt: now } });
          } else if (schema === 'alloc_svc') {
            await tx.allocOutboxEvent.update({ where: { id: row.id }, data: { publishedAt: now } });
          } else if (schema === 'scoring_svc') {
            await tx.scoringOutboxEvent.update({ where: { id: row.id }, data: { publishedAt: now } });
          } else {
            await tx.notifOutboxEvent.update({ where: { id: row.id }, data: { publishedAt: now } });
          }
        }
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Outbox relay error on ${schema}`, { error: msg });
    } finally {
      busy = false;
      if (!stopped) {
        timer = setTimeout(() => void tick(), intervalMs);
      }
    }
  }

  timer = setTimeout(() => void tick(), intervalMs);

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Idempotent event consumption helper using each service's own processed_events table via Prisma.
 */
export async function withIdempotentEvent(
  schema: EventSchema,
  eventId: string,
  consumerName: string,
  fn: (tx: Prisma.TransactionClient) => Promise<void>
): Promise<boolean> {
  const prisma = getPrisma();
  return prisma.$transaction(async (tx) => {
    const data = { eventId, consumerName };
    let insertedCount = 0;
    if (schema === 'app_svc') {
      insertedCount = (await tx.appProcessedEvent.createMany({ data: [data], skipDuplicates: true })).count;
    } else if (schema === 'alloc_svc') {
      insertedCount = (await tx.allocProcessedEvent.createMany({ data: [data], skipDuplicates: true })).count;
    } else if (schema === 'scoring_svc') {
      insertedCount = (await tx.scoringProcessedEvent.createMany({ data: [data], skipDuplicates: true })).count;
    } else if (schema === 'notif_svc') {
      insertedCount = (await tx.notifProcessedEvent.createMany({ data: [data], skipDuplicates: true })).count;
    } else {
      insertedCount = (await tx.readProcessedEvent.createMany({ data: [data], skipDuplicates: true })).count;
    }
    if (insertedCount === 0) return false;
    await fn(tx);
    return true;
  });
}
