import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import {
  config,
  correlationMiddleware,
  createLogger,
  getPgPool,
  startOutboxRelay,
  startStreamConsumer,
  withIdempotentEvent,
  createQueue,
  createManagedWorker,
  enqueueJob,
  signHmac,
  QUEUES,
  type EventEnvelope,
} from '@parikshahub/shared';

const SERVICE_NAME = 'notification-service';
const PORT = Number(process.env.PORT || 4004);
const logger = createLogger(SERVICE_NAME);
const pool = getPgPool();

const smsQueue = createQueue(QUEUES.SMS_DISPATCH);
const whatsappQueue = createQueue(QUEUES.WHATSAPP_DISPATCH);
const deptWebhookQueue = createQueue(QUEUES.DEPT_WEBHOOK);

const app = express();
app.use(cors());
app.use(express.json());
app.use(correlationMiddleware);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.get('/notifications', async (req, res) => {
  const candidateId = req.query.candidateId as string | undefined;
  const rows = candidateId
    ? await pool.query(`SELECT * FROM notif_svc.notifications WHERE candidate_id = $1 ORDER BY created_at DESC`, [
        candidateId,
      ])
    : await pool.query(`SELECT * FROM notif_svc.notifications ORDER BY created_at DESC LIMIT 200`);
  res.json({ notifications: rows.rows });
});

app.get('/departments/deliveries', async (_req, res) => {
  const rows = await pool.query(`SELECT * FROM notif_svc.department_deliveries ORDER BY created_at DESC LIMIT 200`);
  res.json({ deliveries: rows.rows });
});

app.post('/notifications/reconcile-sms', async (_req, res) => {
  const sentRows = await pool.query<{
    id: string;
    candidate_id: string;
    event_key: string;
    vendor_msg_id: string;
    payload: Record<string, unknown>;
  }>(`SELECT id, candidate_id, event_key, vendor_msg_id, payload FROM notif_svc.notifications WHERE channel = 'SMS' AND status = 'SENT'`);

  let silentDrops = 0;
  let fallbacksQueued = 0;

  for (const row of sentRows.rows) {
    const statusRes = await fetch(`${config.services.simulators}/sms/status/${row.vendor_msg_id}`);
    if (!statusRes.ok) continue;
    const statusData = (await statusRes.json()) as { status: 'DELIVERED' | 'DROPPED' | 'PENDING' };
    if (statusData.status === 'DELIVERED') {
      await pool.query(`UPDATE notif_svc.notifications SET status = 'DELIVERED', updated_at = NOW() WHERE id = $1`, [
        row.id,
      ]);
    } else if (statusData.status === 'DROPPED') {
      silentDrops++;
      await pool.query(`UPDATE notif_svc.notifications SET status = 'FAILED_SILENT', updated_at = NOW() WHERE id = $1`, [
        row.id,
      ]);
      const ins = await pool.query(
        `INSERT INTO notif_svc.notifications (id, candidate_id, event_key, channel, status, payload)
         VALUES ($1, $2, $3, 'WHATSAPP', 'QUEUED', $4)
         ON CONFLICT (candidate_id, event_key, channel) DO NOTHING
         RETURNING id`,
        [randomUUID(), row.candidate_id, row.event_key, JSON.stringify(row.payload)]
      );
      if ((ins.rowCount ?? 0) > 0) {
        await enqueueJob(
          whatsappQueue,
          'send-whatsapp',
          { notificationId: ins.rows[0].id, candidateId: row.candidate_id, eventKey: row.event_key, payload: row.payload },
          { jobId: `wa-${row.candidate_id}-${row.event_key}` }
        );
        fallbacksQueued++;
      }
    }
  }

  res.json({ ok: true, checked: sentRows.rowCount, silentDrops, fallbacksQueued });
});

app.post('/departments/retry-failed', async (_req, res) => {
  const failed = await pool.query<{
    id: string;
    department_id: string;
    revision_number: number;
    payload: Record<string, unknown>;
    signature: string;
  }>(`SELECT id, department_id, revision_number, payload, signature FROM notif_svc.department_deliveries WHERE status != 'DELIVERED'`);

  for (const d of failed.rows) {
    await enqueueJob(deptWebhookQueue, 'deliver-dept-webhook', {
      deliveryId: d.id,
      departmentId: d.department_id,
      payload: d.payload,
      signature: d.signature,
    });
  }
  res.json({ ok: true, requeued: failed.rowCount });
});

async function enqueueSmsForCandidate(candidateId: string, eventKey: string, payload: Record<string, unknown>) {
  const ins = await pool.query<{ id: string }>(
    `INSERT INTO notif_svc.notifications (id, candidate_id, event_key, channel, status, payload)
     VALUES ($1, $2, $3, 'SMS', 'QUEUED', $4)
     ON CONFLICT (candidate_id, event_key, channel) DO NOTHING
     RETURNING id`,
    [randomUUID(), candidateId, eventKey, JSON.stringify(payload)]
  );
  if ((ins.rowCount ?? 0) > 0) {
    await enqueueJob(
      smsQueue,
      'send-sms',
      { notificationId: ins.rows[0].id, candidateId, eventKey, payload },
      { jobId: `sms-${candidateId}-${eventKey}` }
    );
  }
}

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('notif_svc', envelope.eventId, SERVICE_NAME, async (client) => {
    if (envelope.eventType === 'CandidateRegistered') {
      const p = envelope.payload as { candidateId: string; name: string; email: string; phone: string };
      await client.query(
        `INSERT INTO notif_svc.candidate_contacts (candidate_id, name, email, phone)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (candidate_id) DO UPDATE SET phone = EXCLUDED.phone`,
        [p.candidateId, p.name, p.email, p.phone]
      );
    } else if (envelope.eventType === 'CentreCancelledReallocated') {
      const p = envelope.payload as {
        candidateId: string;
        oldCentreId: string;
        newCentreId: string;
        newSeatNumber: number;
        version: number;
      };
      await enqueueSmsForCandidate(p.candidateId, `CENTRE_REALLOC_V${p.version}`, {
        message: `Centre ${p.oldCentreId} cancelled. New centre: ${p.newCentreId}, Seat: ${p.newSeatNumber}. Download updated admit card.`,
      });
    } else if (envelope.eventType === 'ResultPublished') {
      const p = envelope.payload as {
        candidateId: string;
        revisionNumber: number;
        normalisedMarks: number;
        rank: number;
        selectionStatus: string;
      };
      await enqueueSmsForCandidate(p.candidateId, `RESULT_REV_${p.revisionNumber}`, {
        message: `ParikshaHub Result Rev ${p.revisionNumber}: Marks ${p.normalisedMarks}, Rank ${p.rank}, Status: ${p.selectionStatus}`,
      });
    } else if (envelope.eventType === 'DepartmentSelectionUpdated') {
      const p = envelope.payload as {
        departmentId: string;
        revisionNumber: number;
        reason: string;
        selectedCandidates: Array<{ candidateId: string; rank: number; postName: string }>;
      };
      const webhookUrl = `${config.services.simulators}/departments/${p.departmentId}/webhook`;
      await client.query(
        `INSERT INTO notif_svc.departments (id, name, webhook_url) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [p.departmentId, `Department ${p.departmentId}`, webhookUrl]
      );
      const bodyStr = JSON.stringify(p);
      const signature = signHmac(bodyStr);
      const deliveryId = randomUUID();
      const ins = await client.query(
        `INSERT INTO notif_svc.department_deliveries (id, department_id, revision_number, event_id, payload, signature, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
         ON CONFLICT (department_id, revision_number, event_id) DO NOTHING
         RETURNING id`,
        [deliveryId, p.departmentId, p.revisionNumber, envelope.eventId, bodyStr, signature]
      );
      if ((ins.rowCount ?? 0) > 0) {
        await enqueueJob(deptWebhookQueue, 'deliver-dept-webhook', {
          deliveryId,
          departmentId: p.departmentId,
          payload: p,
          signature,
        });
      }
    }
  });
}

function startWorkers() {
  // SMS Worker: Rate-limited to 100 messages/second (Scenario 13)
  createManagedWorker<{
    notificationId: string;
    candidateId: string;
    eventKey: string;
    payload: Record<string, unknown>;
  }>(
    QUEUES.SMS_DISPATCH,
    SERVICE_NAME,
    async (job) => {
      const { notificationId, candidateId, payload } = job.data;
      const contact = await pool.query<{ phone: string }>(
        `SELECT phone FROM notif_svc.candidate_contacts WHERE candidate_id = $1`,
        [candidateId]
      );
      const phone = contact.rows[0]?.phone || '9999999999';
      const res = await fetch(`${config.services.simulators}/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, message: payload.message }),
      });
      if (!res.ok) throw new Error(`SMS vendor error: ${res.status}`);
      const data = (await res.json()) as { msgId: string };
      await pool.query(
        `UPDATE notif_svc.notifications SET status = 'SENT', vendor_msg_id = $1, updated_at = NOW() WHERE id = $2`,
        [data.msgId, notificationId]
      );
      return data;
    },
    { concurrency: 20, limiter: { max: 100, duration: 1000 } }
  );

  // WhatsApp Fallback Worker
  createManagedWorker<{
    notificationId: string;
    candidateId: string;
    eventKey: string;
    payload: Record<string, unknown>;
  }>(
    QUEUES.WHATSAPP_DISPATCH,
    SERVICE_NAME,
    async (job) => {
      const { notificationId, candidateId, payload } = job.data;
      const contact = await pool.query<{ phone: string }>(
        `SELECT phone FROM notif_svc.candidate_contacts WHERE candidate_id = $1`,
        [candidateId]
      );
      const phone = contact.rows[0]?.phone || '9999999999';
      const res = await fetch(`${config.services.simulators}/whatsapp/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, message: payload.message }),
      });
      if (!res.ok) throw new Error(`WhatsApp vendor error: ${res.status}`);
      const data = (await res.json()) as { msgId: string };
      await pool.query(
        `UPDATE notif_svc.notifications SET status = 'DELIVERED', vendor_msg_id = $1, updated_at = NOW() WHERE id = $2`,
        [data.msgId, notificationId]
      );
      return data;
    },
    { concurrency: 10 }
  );

  // Department Signed Webhook Worker
  createManagedWorker<{
    deliveryId: string;
    departmentId: string;
    payload: Record<string, unknown>;
    signature: string;
  }>(
    QUEUES.DEPT_WEBHOOK,
    SERVICE_NAME,
    async (job) => {
      const { deliveryId, departmentId, payload, signature } = job.data;
      const dept = await pool.query<{ webhook_url: string }>(
        `SELECT webhook_url FROM notif_svc.departments WHERE id = $1`,
        [departmentId]
      );
      const url = dept.rows[0]?.webhook_url || `${config.services.simulators}/departments/${departmentId}/webhook`;

      await pool.query(`UPDATE notif_svc.department_deliveries SET attempts = attempts + 1 WHERE id = $1`, [
        deliveryId,
      ]);

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ParikshaHub-Signature': `sha256=${signature}`,
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errText = await res.text();
        await pool.query(
          `UPDATE notif_svc.department_deliveries SET status = 'FAILED', last_error = $1 WHERE id = $2`,
          [`HTTP ${res.status}: ${errText}`, deliveryId]
        );
        throw new Error(`Department webhook ${departmentId} failed: ${res.status}`);
      }

      await pool.query(
        `UPDATE notif_svc.department_deliveries SET status = 'DELIVERED', delivered_at = NOW(), last_error = NULL WHERE id = $1`,
        [deliveryId]
      );
      return { delivered: true };
    },
    { concurrency: 5 }
  );
}

async function start() {
  startOutboxRelay('notif_svc', SERVICE_NAME);
  startWorkers();
  startStreamConsumer({
    groupName: 'notif-svc-group',
    consumerName: `notif-${process.pid}`,
    serviceName: SERVICE_NAME,
    shouldHandle: (t) =>
      ['CandidateRegistered', 'CentreCancelledReallocated', 'ResultPublished', 'DepartmentSelectionUpdated'].includes(t),
    handler: handleDomainEvent,
  });

  app.listen(PORT, () => {
    logger.info(`${SERVICE_NAME} listening on port ${PORT}`);
  });
}

start().catch((err) => {
  logger.error('Failed to start notification-service', { error: String(err) });
  process.exit(1);
});
