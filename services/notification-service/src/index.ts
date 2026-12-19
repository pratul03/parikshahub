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
  QUEUES,
  type EventEnvelope,
} from '@parikshahub/shared';

const SERVICE_NAME = 'notification-service';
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

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.get('/notifications', async (req, res) => {
  const candidateId = req.query.candidateId as string | undefined;
  const notifications = candidateId
    ? await prisma.notification.findMany({ where: { candidateId }, orderBy: { createdAt: 'desc' } })
    : await prisma.notification.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ notifications });
});

app.get('/departments/deliveries', async (_req, res) => {
  const deliveries = await prisma.departmentDelivery.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ deliveries });
});

app.post('/notifications/reconcile-sms', async (_req, res) => {
  const sentRows = await prisma.notification.findMany({
    where: { channel: 'SMS', status: 'SENT' },
  });

  let silentDrops = 0;
  let fallbacksQueued = 0;

  for (const row of sentRows) {
    if (!row.vendorMsgId) continue;
    const statusRes = await fetch(`${config.services.simulators}/sms/status/${row.vendorMsgId}`);
    if (!statusRes.ok) continue;
    const statusData = (await statusRes.json()) as { status: 'DELIVERED' | 'DROPPED' | 'PENDING' };
    if (statusData.status === 'DELIVERED') {
      await prisma.notification.update({
        where: { id: row.id },
        data: { status: 'DELIVERED', updatedAt: new Date() },
      });
    } else if (statusData.status === 'DROPPED') {
      silentDrops++;
      await prisma.notification.update({
        where: { id: row.id },
        data: { status: 'FAILED_SILENT', updatedAt: new Date() },
      });
      const notifId = randomUUID();
      const ins = await prisma.notification.createMany({
        data: [
          {
            id: notifId,
            candidateId: row.candidateId,
            eventKey: row.eventKey,
            channel: 'WHATSAPP',
            status: 'QUEUED',
            payload: row.payload as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });
      if (ins.count > 0) {
        await enqueueJob(
          whatsappQueue,
          'send-whatsapp',
          {
            notificationId: notifId,
            candidateId: row.candidateId,
            eventKey: row.eventKey,
            payload: row.payload as Record<string, unknown>,
          },
          { jobId: `wa-${row.candidateId}-${row.eventKey}` }
        );
        fallbacksQueued++;
      }
    }
  }

  res.json({ ok: true, checked: sentRows.length, silentDrops, fallbacksQueued });
});

app.post('/departments/retry-failed', async (_req, res) => {
  const failed = await prisma.departmentDelivery.findMany({
    where: { status: { not: 'DELIVERED' } },
  });

  for (const d of failed) {
    await enqueueJob(deptWebhookQueue, 'deliver-dept-webhook', {
      deliveryId: d.id,
      departmentId: d.departmentId,
      payload: d.payload as Record<string, unknown>,
      signature: d.signature,
    });
  }
  res.json({ ok: true, requeued: failed.length });
});

async function enqueueSmsForCandidate(candidateId: string, eventKey: string, payload: Record<string, unknown>) {
  const notifId = randomUUID();
  const ins = await prisma.notification.createMany({
    data: [
      {
        id: notifId,
        candidateId,
        eventKey,
        channel: 'SMS',
        status: 'QUEUED',
        payload: payload as Prisma.InputJsonValue,
      },
    ],
    skipDuplicates: true,
  });
  if (ins.count > 0) {
    await enqueueJob(
      smsQueue,
      'send-sms',
      { notificationId: notifId, candidateId, eventKey, payload },
      { jobId: `sms-${candidateId}-${eventKey}` }
    );
  }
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
      await tx.department.upsert({
        where: { id: p.departmentId },
        update: {},
        create: { id: p.departmentId, name: `Department ${p.departmentId}`, webhookUrl },
      });
      const bodyStr = JSON.stringify(p);
      const signature = signHmac(bodyStr);
      const deliveryId = randomUUID();
      const ins = await tx.departmentDelivery.createMany({
        data: [
          {
            id: deliveryId,
            departmentId: p.departmentId,
            revisionNumber: p.revisionNumber,
            eventId: envelope.eventId,
            payload: p as Prisma.InputJsonValue,
            signature,
            status: 'PENDING',
          },
        ],
        skipDuplicates: true,
      });
      if (ins.count > 0) {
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
      const contact = await prisma.candidateContact.findUnique({ where: { candidateId } });
      const phone = contact?.phone || '9999999999';
      const res = await fetch(`${config.services.simulators}/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, message: payload.message }),
      });
      if (!res.ok) throw new Error(`SMS vendor error: ${res.status}`);
      const data = (await res.json()) as { msgId: string };
      await prisma.notification.update({
        where: { id: notificationId },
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
      const contact = await prisma.candidateContact.findUnique({ where: { candidateId } });
      const phone = contact?.phone || '9999999999';
      const res = await fetch(`${config.services.simulators}/whatsapp/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, message: payload.message }),
      });
      if (!res.ok) throw new Error(`WhatsApp vendor error: ${res.status}`);
      const data = (await res.json()) as { msgId: string };
      await prisma.notification.update({
        where: { id: notificationId },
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
      const dept = await prisma.department.findUnique({ where: { id: departmentId } });
      const url = dept?.webhookUrl || `${config.services.simulators}/departments/${departmentId}/webhook`;

      await prisma.departmentDelivery.update({
        where: { id: deliveryId },
        data: { attempts: { increment: 1 } },
      });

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
        await prisma.departmentDelivery.update({
          where: { id: deliveryId },
          data: { status: 'FAILED', lastError: `HTTP ${res.status}: ${errText}` },
        });
        throw new Error(`Department webhook ${departmentId} failed: ${res.status}`);
      }

      await prisma.departmentDelivery.update({
        where: { id: deliveryId },
        data: { status: 'DELIVERED', deliveredAt: new Date(), lastError: null },
      });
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
