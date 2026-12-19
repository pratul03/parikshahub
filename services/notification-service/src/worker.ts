/**
 * Notification workers: SMS, WhatsApp and department webhooks. They run in
 * their own process so each can be scaled on its own on result day:
 *   docker compose up -d --scale notification-worker=4
 * The SMS limiter is BullMQ's queue-wide limiter, so the vendor's 100/s cap
 * holds however many copies run. The API (index.ts) decides what is due and
 * enqueues it; these only send and record the outcome.
 */
import { config, createLogger, getPrisma, createQueue, enqueueJob, createManagedWorker, internalAuthHeaders, QUEUES } from '@parikshahub/shared';

const SERVICE_NAME = 'notification-worker';
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();
const smsQueue = createQueue(QUEUES.SMS_DISPATCH);
const whatsappQueue = createQueue(QUEUES.WHATSAPP_DISPATCH);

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

// Reconciliation sweeper: if Redis blipped right after a DB commit left a
// notification in QUEUED, re-enqueue it with the same idempotent jobId.
setInterval(async () => {
  try {
    const cutoff = new Date(Date.now() - 15_000);
    const stuck = await prisma.notification.findMany({
      where: { status: 'QUEUED', updatedAt: { lt: cutoff } },
      take: 100,
    });
    for (const row of stuck) {
      const queue = row.channel === 'WHATSAPP' ? whatsappQueue : smsQueue;
      const jobName = row.channel === 'WHATSAPP' ? 'send-whatsapp' : 'send-sms';
      const prefix = row.channel === 'WHATSAPP' ? 'wa' : 'sms';
      await enqueueJob(
        queue,
        jobName,
        {
          notificationId: row.id,
          candidateId: row.candidateId,
          eventKey: row.eventKey,
          payload: row.payload as Record<string, unknown>,
        },
        { jobId: `${prefix}-${row.candidateId}-${row.eventKey}` }
      );
    }
    if (stuck.length > 0) {
      logger.info('Re-enqueued stuck QUEUED notifications', { count: stuck.length });
    }
  } catch (err) {
    logger.warn('Notification sweeper error', { error: err instanceof Error ? err.message : String(err) });
  }
}, 30_000).unref();

logger.info('Notification workers started (sms, whatsapp, department webhooks, sweeper)');
