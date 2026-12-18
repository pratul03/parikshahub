import { getPgPool } from './db.js';
import { buildEvent, publishEventToStream, type EventEnvelope } from './events.js';
import { createLogger } from './logger.js';
import type { PoolClient } from 'pg';

export async function insertOutboxEvent(
  client: PoolClient,
  schema: string,
  producer: string,
  eventType: string,
  payload: Record<string, unknown>,
  version: number = 1,
  correlationId?: string
): Promise<EventEnvelope> {
  const envelope = buildEvent(producer, eventType, payload, version, correlationId);
  await client.query(
    `INSERT INTO ${schema}.outbox_events (id, event_type, version, correlation_id, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, NOW())`,
    [envelope.eventId, envelope.eventType, envelope.version, envelope.correlationId, JSON.stringify(envelope)]
  );
  return envelope;
}

export function startOutboxRelay(schema: string, serviceName: string, intervalMs: number = 150): { stop: () => void } {
  const pool = getPgPool();
  const logger = createLogger(serviceName);
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let busy = false;

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query<{ id: string; payload: EventEnvelope }>(
          `SELECT id, payload FROM ${schema}.outbox_events
           WHERE published_at IS NULL
           ORDER BY created_at ASC
           LIMIT 50
           FOR UPDATE SKIP LOCKED`
        );
        for (const row of res.rows) {
          await publishEventToStream(row.payload);
          await client.query(`UPDATE ${schema}.outbox_events SET published_at = NOW() WHERE id = $1`, [row.id]);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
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
 * Idempotent event consumption helper using each service's own processed_events table.
 */
export async function withIdempotentEvent(
  schema: string,
  eventId: string,
  consumerName: string,
  fn: (client: PoolClient) => Promise<void>
): Promise<boolean> {
  const pool = getPgPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO ${schema}.processed_events (event_id, consumer_name, processed_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (event_id, consumer_name) DO NOTHING
       RETURNING event_id`,
      [eventId, consumerName]
    );
    if (inserted.rowCount === 0) {
      await client.query('COMMIT');
      return false; // Already processed
    }
    await fn(client);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
