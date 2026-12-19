import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import {
  config,
  correlationMiddleware,
  createLogger,
  getPrisma,
  Prisma,
  startOutboxRelay,
  startStreamConsumer,
  withIdempotentEvent,
  createQueue,
  createManagedWorker,
  enqueueJob,
  signHmac,
  getVirtualNow,
  QUEUES,
  type EventEnvelope,
  authMiddleware,
  requireRole,
  internalAuthHeaders,
  STAFF_ROLES,
  OPS_ROLES,
} from '@parikshahub/shared';

const SERVICE_NAME = 'notification-service';
/** Staff-facing alert, stored with notifications but never sent to a vendor. */
const OPS_ALERT = 'OPS_ALERT';
const PORT = Number(process.env.PORT || 4004);
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();

const smsQueue = createQueue(QUEUES.SMS_DISPATCH);
const whatsappQueue = createQueue(QUEUES.WHATSAPP_DISPATCH);
const deptWebhookQueue = createQueue(QUEUES.DEPT_WEBHOOK);

const app = express();
app.use(cors());
app.use(express.json());
app.use(correlationMiddleware);
app.use(authMiddleware);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.get('/notifications', async (req, res) => {
  if (!req.auth) return res.status(401).json({ error: 'Authentication required' });
  const isStaff = STAFF_ROLES.includes(req.auth.role);
  // A candidate sees only their own notifications, whatever they ask for.
  const candidateId = isStaff ? (req.query.candidateId as string | undefined) : req.auth.sub;
  if (!isStaff && req.auth.role !== 'candidate') return res.status(403).json({ error: 'Forbidden' });
  // Operations alerts are for staff, not the candidate they concern.
  const channel = isStaff ? undefined : { not: OPS_ALERT };
  const notifications = candidateId
    ? await prisma.notification.findMany({ where: { candidateId, channel }, orderBy: { createdAt: 'desc' } })
    : await prisma.notification.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ notifications });
});

/** Open operations alerts (corrupt sheets), for the scanning desk. */
app.get('/alerts', requireRole(...STAFF_ROLES), async (_req, res) => {
  const alerts = await prisma.notification.findMany({
    where: { channel: OPS_ALERT, status: 'OPEN' },
    orderBy: { createdAt: 'desc' },
    take: 500,
  });
  res.json({ alerts });
});

app.post('/alerts/:id/acknowledge', requireRole(...OPS_ROLES), async (req, res) => {
  const updated = await prisma.notification.updateMany({
    where: { id: String(req.params.id), channel: OPS_ALERT, status: 'OPEN' },
    data: { status: 'ACKNOWLEDGED', updatedAt: new Date() },
  });
  res.json({ acknowledged: updated.count === 1 });
});

app.get('/departments/deliveries', requireRole(...STAFF_ROLES), async (_req, res) => {
  const deliveries = await prisma.departmentDelivery.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ deliveries });
});

/**
 * Scenario 13: the SMS vendor accepts everything and silently drops ~2%.
 * Ask the vendor for the delivery status of every SENT SMS; anything DROPPED is
 * marked FAILED_SILENT and a WhatsApp notification is scheduled for the same
 * eventKey. UNIQUE(candidate_id, event_key, channel) means a candidate can never
 * get two WhatsApp messages for the same result, however often this runs.
 */
async function reconcileSms(limit = 500): Promise<{ checked: number; silentDrops: number; fallbacksQueued: number }> {
  const sentRows = await prisma.notification.findMany({
    where: { channel: 'SMS', status: 'SENT' },
    orderBy: { updatedAt: 'asc' },
    take: limit,
  });

  let silentDrops = 0;
  let fallbacksQueued = 0;

  for (const row of sentRows) {
    if (!row.vendorMsgId) continue;
    const statusRes = await fetch(`${config.services.simulators}/sms/status/${row.vendorMsgId}`, {
      headers: internalAuthHeaders(SERVICE_NAME),
    }).catch(() => null);
    if (!statusRes || !statusRes.ok) continue;
    const statusData = (await statusRes.json()) as { status: 'DELIVERED' | 'DROPPED' | 'PENDING' };
    if (statusData.status === 'DELIVERED') {
      await prisma.notification.update({
        where: { id: row.id },
        data: { status: 'DELIVERED', updatedAt: new Date() },
      });
    } else if (statusData.status === 'DROPPED') {
      silentDrops++;
      const created = await prisma.$transaction(async (tx) => {
        await tx.notification.update({
          where: { id: row.id },
          data: { status: 'FAILED_SILENT', updatedAt: new Date() },
        });
        const ins = await tx.notification.createMany({
          data: [
            {
              id: randomUUID(),
              candidateId: row.candidateId,
              eventKey: row.eventKey,
              channel: 'WHATSAPP',
              status: 'SCHEDULED',
              sendAfter: null,
              payload: row.payload as Prisma.InputJsonValue,
            },
          ],
          skipDuplicates: true,
        });
        return ins.count;
      });
      fallbacksQueued += created;
    }
  }
  return { checked: sentRows.length, silentDrops, fallbacksQueued };
}

app.post('/notifications/reconcile-sms', requireRole(...OPS_ROLES), async (_req, res) => {
  const result = await reconcileSms(5000);
  await dispatchDueNotifications();
  res.json({ ok: true, ...result });
});

/** Operator shortcut: retry every undelivered department webhook now instead of waiting for its back-off. */
app.post('/departments/retry-failed', requireRole(...OPS_ROLES), async (_req, res) => {
  const reset = await prisma.departmentDelivery.updateMany({
    where: { status: 'FAILED' },
    data: { nextAttemptAt: null, updatedAt: new Date() },
  });
  await dispatchDueDepartmentDeliveries();
  res.json({ ok: true, requeued: reset.count });
});

/**
 * Records an SMS notification in the same transaction as the processed-event
 * marker. Nothing is sent here: the dispatcher picks it up once sendAfter has
 * passed on the virtual clock. So a crash can't lose it (no gap between
 * commit and enqueue) and a result can't reach a phone before publishAt.
 */
async function scheduleSms(
  tx: Prisma.TransactionClient,
  candidateId: string,
  eventKey: string,
  payload: Record<string, unknown>,
  sendAfter: Date | null
) {
  await tx.notification.createMany({
    data: [
      {
        id: randomUUID(),
        candidateId,
        eventKey,
        channel: 'SMS',
        status: 'SCHEDULED',
        sendAfter,
        payload: payload as Prisma.InputJsonValue,
      },
    ],
    skipDuplicates: true,
  });
}

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('notif_svc', envelope.eventId, SERVICE_NAME, async (tx) => {
    if (envelope.eventType === 'CandidateRegistered') {
      const p = envelope.payload as { candidateId: string; name: string; email: string; phone: string };
      await tx.candidateContact.upsert({
        where: { candidateId: p.candidateId },
        update: { phone: p.phone, email: p.email, name: p.name },
        create: { candidateId: p.candidateId, name: p.name, email: p.email, phone: p.phone },
      });
    } else if (envelope.eventType === 'CorruptSheetDetected') {
      // Scenario 16: someone is told. An operations alert for the scanning
      // desk, kept until a person acknowledges it; one per sheet however often
      // the event is redelivered (unique candidate + event key + channel).
      const p = envelope.payload as { sheetId: string; candidateId: string; shiftId: string; reason: string };
      await tx.notification.createMany({
        data: [
          {
            id: randomUUID(),
            candidateId: p.candidateId,
            eventKey: `CORRUPT_SHEET_${p.sheetId}`,
            channel: OPS_ALERT,
            status: 'OPEN',
            payload: {
              message: `Answer sheet ${p.sheetId} (shift ${p.shiftId}) could not be read: ${p.reason}. Request a rescan from the hub.`,
              sheetId: p.sheetId,
              shiftId: p.shiftId,
            } as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });
      logger.warn('Corrupt answer sheet: operations alert raised', { sheetId: p.sheetId });
    } else if (envelope.eventType === 'CentreCancelledReallocated') {
      const p = envelope.payload as {
        candidateId: string;
        oldCentreId: string;
        newCentreId: string;
        newSeatNumber: number;
        version: number;
      };
      await scheduleSms(
        tx,
        p.candidateId,
        `CENTRE_REALLOC_V${p.version}`,
        {
          message: `Centre ${p.oldCentreId} cancelled. New centre: ${p.newCentreId}, Seat: ${p.newSeatNumber}. Download updated admit card.`,
        },
        null
      );
    } else if (envelope.eventType === 'ResultPublished') {
      const p = envelope.payload as {
        candidateId: string;
        revisionNumber: number;
        normalisedMarks: number;
        rank: number;
        selectionStatus: string;
        publishAt?: string;
      };
      // Invariant 6: held until the announced minute, not sent on consumption.
      await scheduleSms(
        tx,
        p.candidateId,
        `RESULT_REV_${p.revisionNumber}`,
        {
          message: `ParikshaHub Result Rev ${p.revisionNumber}: Marks ${p.normalisedMarks}, Rank ${p.rank}, Status: ${p.selectionStatus}`,
        },
        p.publishAt ? new Date(p.publishAt) : null
      );
    } else if (envelope.eventType === 'DepartmentSelectionUpdated') {
      const p = envelope.payload as {
        departmentId: string;
        revisionNumber: number;
        reason: string;
        publishAt?: string;
        selectedCandidates: Array<{ candidateId: string; rank: number; postName: string }>;
      };
      const webhookUrl = `${config.services.simulators}/departments/${p.departmentId}/webhook`;
      await tx.department.upsert({
        where: { id: p.departmentId },
        update: {},
        create: { id: p.departmentId, name: `Department ${p.departmentId}`, webhookUrl },
      });
      const bodyStr = JSON.stringify(p);
      const signature = signHmac(bodyStr);
      await tx.departmentDelivery.createMany({
        data: [
          {
            id: randomUUID(),
            departmentId: p.departmentId,
            revisionNumber: p.revisionNumber,
            eventId: envelope.eventId,
            payload: p as Prisma.InputJsonValue,
            signature,
            status: 'SCHEDULED',
            sendAfter: p.publishAt ? new Date(p.publishAt) : null,
          },
        ],
        skipDuplicates: true,
      });
    }
  });
}

function startWorkers() {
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
      const row = await prisma.notification.findUnique({ where: { id: notificationId } });
      if (!row || row.status !== 'QUEUED') return { skipped: true, status: row?.status };
      const contact = await prisma.candidateContact.findUnique({ where: { candidateId } });
      const phone = contact?.phone || '9999999999';
      // clientRef = notificationId: if we crash after the vendor accepted but
      // before we record SENT, the retry is deduplicated by the vendor.
      const res = await fetch(`${config.services.simulators}/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...internalAuthHeaders(SERVICE_NAME) },
        body: JSON.stringify({ phone, message: payload.message, clientRef: notificationId }),
      });
      if (!res.ok) throw new Error(`SMS vendor error: ${res.status}`);
      const data = (await res.json()) as { msgId: string };
      await prisma.notification.updateMany({
        where: { id: notificationId, status: 'QUEUED' },
        data: { status: 'SENT', vendorMsgId: data.msgId, updatedAt: new Date() },
      });
      return data;
    },
    { concurrency: 20, limiter: { max: 100, duration: 1000 } }
  );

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
      const row = await prisma.notification.findUnique({ where: { id: notificationId } });
      if (!row || row.status !== 'QUEUED') return { skipped: true, status: row?.status };
      const contact = await prisma.candidateContact.findUnique({ where: { candidateId } });
      const phone = contact?.phone || '9999999999';
      const res = await fetch(`${config.services.simulators}/whatsapp/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...internalAuthHeaders(SERVICE_NAME) },
        body: JSON.stringify({ phone, message: payload.message, clientRef: notificationId }),
      });
      if (!res.ok) throw new Error(`WhatsApp vendor error: ${res.status}`);
      const data = (await res.json()) as { msgId: string };
      await prisma.notification.updateMany({
        where: { id: notificationId, status: 'QUEUED' },
        data: { status: 'DELIVERED', vendorMsgId: data.msgId, updatedAt: new Date() },
      });
      return data;
    },
    { concurrency: 10 }
  );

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
      const delivery = await prisma.departmentDelivery.findUnique({ where: { id: deliveryId } });
      if (!delivery || delivery.status !== 'QUEUED') return { skipped: true, status: delivery?.status };
      const dept = await prisma.department.findUnique({ where: { id: departmentId } });
      const url = dept?.webhookUrl || `${config.services.simulators}/departments/${departmentId}/webhook`;

      const attempts = delivery.attempts + 1;
      let errorText: string | null = null;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-ParikshaHub-Signature': `sha256=${signature}`,
            'X-ParikshaHub-Delivery-Id': deliveryId,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) errorText = `HTTP ${res.status}: ${await res.text()}`;
      } catch (err) {
        errorText = err instanceof Error ? err.message : String(err);
      }

      if (errorText) {
        // Retry on a capped exponential schedule (5s, 10s, ... up to 10 min) for
        // as long as it takes: a department that is down for a day still gets it.
        const delayMs = Math.min(5_000 * 2 ** Math.min(attempts - 1, 7), 10 * 60_000);
        await prisma.departmentDelivery.update({
          where: { id: deliveryId },
          data: {
            status: 'FAILED',
            attempts,
            lastError: errorText,
            nextAttemptAt: new Date(Date.now() + delayMs),
            updatedAt: new Date(),
          },
        });
        return { delivered: false, attempts, retryInMs: delayMs };
      }

      await prisma.departmentDelivery.update({
        where: { id: deliveryId },
        data: { status: 'DELIVERED', attempts, deliveredAt: new Date(), lastError: null, updatedAt: new Date() },
      });
      return { delivered: true };
    },
    { concurrency: 5 }
  );
}

const STALE_QUEUED_MS = 60_000;

/**
 * Moves due notifications SCHEDULED -> QUEUED and enqueues them. Claiming with
 * FOR UPDATE SKIP LOCKED lets several notification-service replicas run this
 * without double-claiming. QUEUED rows whose job vanished (crash between claim
 * and enqueue, or a job that ended in the DLQ) are re-enqueued; the workers
 * check status first and the vendor dedupes on clientRef, so a re-enqueue
 * never produces a second message on the same channel.
 */
async function dispatchDueNotifications(batch = 1000): Promise<number> {
  const now = await getVirtualNow();
  const staleBefore = new Date(Date.now() - STALE_QUEUED_MS);
  const wallNow = new Date();
  const claimed = await prisma.$queryRaw<
    Array<{ id: string; candidate_id: string; event_key: string; channel: string; payload: Record<string, unknown> }>
  >`
    UPDATE notif_svc.notifications SET status = 'QUEUED', updated_at = ${wallNow}
    WHERE id IN (
      SELECT id FROM notif_svc.notifications
      WHERE (status = 'SCHEDULED' AND (send_after IS NULL OR send_after <= ${now}))
         OR (status = 'QUEUED' AND updated_at < ${staleBefore})
      ORDER BY created_at
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, candidate_id, event_key, channel, payload`;

  for (const n of claimed) {
    const queue = n.channel === 'WHATSAPP' ? whatsappQueue : smsQueue;
    await enqueueJob(
      queue,
      n.channel === 'WHATSAPP' ? 'send-whatsapp' : 'send-sms',
      { notificationId: n.id, candidateId: n.candidate_id, eventKey: n.event_key, payload: n.payload },
      { jobId: `${n.channel.toLowerCase()}-${n.id}` }
    );
  }
  return claimed.length;
}

async function dispatchDueDepartmentDeliveries(batch = 200): Promise<number> {
  const now = await getVirtualNow();
  const wallNow = new Date();
  const staleBefore = new Date(Date.now() - STALE_QUEUED_MS);
  const claimed = await prisma.$queryRaw<
    Array<{ id: string; department_id: string; payload: Record<string, unknown>; signature: string; attempts: number }>
  >`
    UPDATE notif_svc.department_deliveries SET status = 'QUEUED', updated_at = ${wallNow}
    WHERE id IN (
      SELECT id FROM notif_svc.department_deliveries
      WHERE (status IN ('SCHEDULED', 'PENDING') AND (send_after IS NULL OR send_after <= ${now}))
         OR (status = 'FAILED' AND (next_attempt_at IS NULL OR next_attempt_at <= ${wallNow}))
         OR (status = 'QUEUED' AND updated_at < ${staleBefore})
      ORDER BY created_at
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, department_id, payload, signature, attempts`;

  for (const d of claimed) {
    await enqueueJob(
      deptWebhookQueue,
      'deliver-dept-webhook',
      { deliveryId: d.id, departmentId: d.department_id, payload: d.payload, signature: d.signature },
      { jobId: `dept-${d.id}-a${d.attempts}` }
    );
  }
  return claimed.length;
}

function startDispatcher(intervalMs = 1000) {
  let busy = false;
  let lastReconcile = 0;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await dispatchDueNotifications();
      await dispatchDueDepartmentDeliveries();
      if (Date.now() - lastReconcile > 30_000) {
        lastReconcile = Date.now();
        const r = await reconcileSms();
        if (r.fallbacksQueued > 0) logger.info('SMS reconciliation scheduled WhatsApp fallbacks', r);
      }
    } catch (err) {
      logger.error('Dispatcher tick failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      busy = false;
    }
  }, intervalMs);
}

async function start() {
  startOutboxRelay('notif_svc', SERVICE_NAME);
  startWorkers();
  startDispatcher();
  startStreamConsumer({
    groupName: 'notif-svc-group',
    consumerName: `notif-${process.pid}`,
    serviceName: SERVICE_NAME,
    shouldHandle: (t) =>
      [
        'CandidateRegistered',
        'CentreCancelledReallocated',
        'ResultPublished',
        'DepartmentSelectionUpdated',
        'CorruptSheetDetected',
      ].includes(t),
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
