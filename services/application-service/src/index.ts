import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import {
  config,
  correlationMiddleware,
  createLogger,
  getPrisma,
  insertOutboxEvent,
  startOutboxRelay,
  putObject,
  ensureBucket,
  getVirtualNow,
  setVirtualNow,
  advanceVirtualClockMs,
  getTraceSteps,
  recordTraceStep,
  getCorrelationId,
} from '@parikshahub/shared';

const SERVICE_NAME = 'application-service';
const PORT = Number(process.env.PORT || 4001);
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(correlationMiddleware);

function checkCandidateAccess(req: express.Request, targetCandidateId: string): boolean {
  const role = req.header('x-role') || 'anonymous';
  const userId = req.header('x-user-id') || '';
  if (['admin', 'controller', 'helpdesk', 'internal'].includes(role)) return true;
  return role === 'candidate' && userId === targetCandidateId;
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.get('/clock', async (_req, res) => {
  const now = await getVirtualNow();
  res.json({ virtualNow: now.toISOString() });
});

app.post('/clock', async (req, res) => {
  const { virtualNow, advanceMs } = req.body as { virtualNow?: string | null; advanceMs?: number };
  if (typeof advanceMs === 'number') {
    const next = await advanceVirtualClockMs(advanceMs);
    return res.json({ virtualNow: next.toISOString() });
  }
  const next = await setVirtualNow(virtualNow ?? null);
  res.json({ virtualNow: next.toISOString() });
});

app.get('/trace/:correlationId', async (req, res) => {
  const steps = await getTraceSteps(req.params.correlationId);
  res.json({ correlationId: req.params.correlationId, steps });
});

app.post('/candidates', async (req, res) => {
  const {
    id,
    rollNumber,
    name,
    email,
    phone,
    dob,
    prefDistrict1,
    prefDistrict2,
    prefDistrict3,
    needsGroundFloor = false,
    needsScribe = false,
    feeWaiver = false,
    photoData = 'default-photo-bytes',
  } = req.body;

  const candidateId = id || randomUUID();
  const roll = rollNumber || `PH2026-${candidateId.slice(0, 8).toUpperCase()}`;
  const photoKey = `photos/${candidateId}-v1.png`;

  try {
    await putObject(photoKey, Buffer.from(photoData, 'utf-8'), 'image/png');
  } catch (err) {
    logger.warn('S3 upload warning during registration, continuing', { error: String(err) });
  }

  const now = await getVirtualNow();
  const feeStatus = feeWaiver ? 'WAIVED' : 'PENDING';

  try {
    const candidate = await prisma.$transaction(async (tx) => {
      const created = await tx.candidate.create({
        data: {
          id: candidateId,
          rollNumber: roll,
          name,
          email,
          phone,
          dob: new Date(dob),
          photoKey,
          photoVersion: 1,
          prefDistrict1,
          prefDistrict2,
          prefDistrict3,
          needsGroundFloor: Boolean(needsGroundFloor),
          needsScribe: Boolean(needsScribe),
          feeWaiver: Boolean(feeWaiver),
          feeStatus,
          appliedAt: now,
        },
      });

      await insertOutboxEvent(tx, 'app_svc', SERVICE_NAME, 'CandidateRegistered', {
        candidateId: created.id,
        rollNumber: created.rollNumber,
        name: created.name,
        email: created.email,
        phone: created.phone,
        dob: created.dob.toISOString().slice(0, 10),
        photoKey: created.photoKey,
        photoVersion: created.photoVersion,
        prefDistricts: [created.prefDistrict1, created.prefDistrict2, created.prefDistrict3],
        needsGroundFloor: created.needsGroundFloor,
        needsScribe: created.needsScribe,
        feeStatus: created.feeStatus,
        appliedAt: created.appliedAt.toISOString(),
      });

      return created;
    });

    await recordTraceStep(getCorrelationId(), {
      service: SERVICE_NAME,
      action: 'CANDIDATE_REGISTERED',
      detail: { candidateId, feeStatus },
    });
    res.status(201).json(candidate);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/candidates', async (req, res) => {
  const role = req.header('x-role') || 'anonymous';
  if (!['admin', 'controller', 'helpdesk', 'internal'].includes(role)) {
    return res.status(403).json({ error: 'Forbidden: only staff can list candidates' });
  }
  const limit = Math.min(Number(req.query.limit || 50), 500);
  const offset = Number(req.query.offset || 0);
  const candidates = await prisma.candidate.findMany({
    orderBy: { appliedAt: 'asc' },
    take: limit,
    skip: offset,
  });
  res.json({ candidates, count: candidates.length });
});

app.get('/candidates/:id', async (req, res) => {
  if (!checkCandidateAccess(req, req.params.id)) {
    return res.status(403).json({ error: 'Forbidden: cannot access another candidate details' });
  }
  const candidate = await prisma.candidate.findUnique({ where: { id: req.params.id } });
  if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
  res.json(candidate);
});

app.put('/candidates/:id/photo', async (req, res) => {
  if (!checkCandidateAccess(req, req.params.id)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const { photoData = `updated-photo-${Date.now()}` } = req.body;
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const cur = await tx.candidate.findUnique({ where: { id: req.params.id } });
      if (!cur) return null;

      const nextVersion = cur.photoVersion + 1;
      const photoKey = `photos/${req.params.id}-v${nextVersion}.png`;
      await putObject(photoKey, Buffer.from(photoData, 'utf-8'), 'image/png');

      const upd = await tx.candidate.update({
        where: { id: req.params.id },
        data: { photoKey, photoVersion: nextVersion },
      });

      await insertOutboxEvent(tx, 'app_svc', SERVICE_NAME, 'CandidatePhotoUpdated', {
        candidateId: req.params.id,
        photoKey,
        photoVersion: nextVersion,
        priority: true,
      });

      return upd;
    });

    if (!updated) return res.status(404).json({ error: 'Candidate not found' });
    res.json(updated);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/payments/initiate', async (req, res) => {
  const { candidateId, idempotencyKey } = req.body as { candidateId: string; idempotencyKey?: string };
  const idemKey = idempotencyKey || `exam-fee-${candidateId}`;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const cand = await tx.candidate.findUnique({ where: { id: candidateId } });
      if (!cand) return { notFound: true as const };
      if (cand.feeStatus === 'PAID' || cand.feeStatus === 'WAIVED') {
        return { settled: true as const, status: cand.feeStatus };
      }

      const existing = await tx.payment.findUnique({ where: { idempotencyKey: idemKey } });
      if (existing) return { payment: existing, created: false };

      const created = await tx.payment.create({
        data: {
          id: randomUUID(),
          candidateId,
          idempotencyKey: idemKey,
          amountPaise: 50000,
          status: 'INITIATED',
        },
      });
      return { payment: created, created: true };
    });

    if ('notFound' in result) return res.status(404).json({ error: 'Candidate not found' });
    if ('settled' in result) return res.json({ status: result.status, message: 'Fee already settled' });

    if (result.created && req.body.triggerSimulator) {
      fetch(`${config.services.simulators}/payment-gateway/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-correlation-id': getCorrelationId() },
        body: JSON.stringify({
          paymentId: result.payment.id,
          candidateId,
          amountPaise: 50000,
          callbackUrl: `${config.services.application}/payments/callback`,
        }),
      }).catch((e) => logger.warn('Simulator call failed', { error: String(e) }));
    }

    res.status(result.created ? 201 : 200).json(result.payment);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/payments/callback', async (req, res) => {
  const { paymentId, candidateId, gatewayTxnId, status } = req.body as {
    paymentId: string;
    candidateId: string;
    gatewayTxnId: string;
    status: 'SUCCESS' | 'FAILED';
  };

  try {
    const found = await prisma.$transaction(async (tx) => {
      const cand = await tx.candidate.findUnique({ where: { id: candidateId } });
      if (!cand) return false;

      // Guard against out-of-order FAILED callback overwriting SUCCESS
      await tx.payment.updateMany({
        where: { id: paymentId, status: { not: 'SUCCESS' } },
        data: {
          status,
          gatewayTxnId,
          updatedAt: new Date(),
        },
      });

      if (status === 'SUCCESS') {
        // Invariant 1: UNIQUE (entryType, referenceId) prevents double charging
        const ledger = await tx.ledgerEntry.createMany({
          data: [
            {
              id: randomUUID(),
              candidateId,
              entryType: 'EXAM_FEE',
              referenceId: candidateId,
              amountPaise: 50000,
            },
          ],
          skipDuplicates: true,
        });

        if (ledger.count > 0) {
          await tx.candidate.update({ where: { id: candidateId }, data: { feeStatus: 'PAID' } });
          await insertOutboxEvent(tx, 'app_svc', SERVICE_NAME, 'FeePaid', {
            candidateId,
            paymentId,
            gatewayTxnId,
            amountPaise: 50000,
          });
        }
      }
      return true;
    });

    if (!found) return res.status(404).json({ error: 'Candidate not found' });
    res.json({ ok: true, idempotent: true, status });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/payments/:paymentId/reconcile', async (req, res) => {
  const payment = await prisma.payment.findUnique({ where: { id: req.params.paymentId } });
  if (!payment) return res.status(404).json({ error: 'Payment not found' });

  const gwRes = await fetch(`${config.services.simulators}/payment-gateway/status/${payment.id}`);
  if (!gwRes.ok) return res.status(502).json({ error: 'Gateway status query failed' });
  const gwData = (await gwRes.json()) as { status: 'SUCCESS' | 'FAILED' | 'PENDING'; gatewayTxnId?: string };

  if (gwData.status === 'SUCCESS' && payment.status !== 'SUCCESS') {
    const cbRes = await fetch(`http://localhost:${PORT}/payments/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-correlation-id': getCorrelationId() },
      body: JSON.stringify({
        paymentId: payment.id,
        candidateId: payment.candidateId,
        gatewayTxnId: gwData.gatewayTxnId || `reconciled-${payment.id}`,
        status: 'SUCCESS',
      }),
    });
    return res.json({ reconciled: true, gatewayStatus: gwData.status, callbackResult: await cbRes.json() });
  }

  res.json({ reconciled: false, localStatus: payment.status, gatewayStatus: gwData.status });
});

app.post('/objections', async (req, res) => {
  const { candidateId, shiftId, questionNo, proposedAnswer, reason } = req.body;
  const objectionId = randomUUID();
  try {
    const obj = await prisma.$transaction(async (tx) => {
      const upserted = await tx.objection.upsert({
        where: { candidateId_shiftId_questionNo: { candidateId, shiftId, questionNo } },
        update: { reason },
        create: {
          id: objectionId,
          candidateId,
          shiftId,
          questionNo,
          proposedAnswer,
          reason,
          paymentStatus: 'PAID',
        },
      });

      await tx.ledgerEntry.createMany({
        data: [
          {
            id: randomUUID(),
            candidateId,
            entryType: 'OBJECTION_FEE',
            referenceId: upserted.id,
            amountPaise: 10000,
          },
        ],
        skipDuplicates: true,
      });

      await insertOutboxEvent(tx, 'app_svc', SERVICE_NAME, 'ObjectionFiled', {
        objectionId: upserted.id,
        candidateId,
        shiftId,
        questionNo,
        proposedAnswer,
      });

      return upserted;
    });
    res.status(201).json(obj);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/objections/:id/resolve', async (req, res) => {
  const { status } = req.body as { status: 'UPHELD' | 'REJECTED' };
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const obj = await tx.objection.findUnique({ where: { id: req.params.id } });
      if (!obj) return null;

      let refundStatus = obj.refundStatus;
      if (status === 'UPHELD') {
        const refIns = await tx.ledgerEntry.createMany({
          data: [
            {
              id: randomUUID(),
              candidateId: obj.candidateId,
              entryType: 'OBJECTION_REFUND',
              referenceId: obj.id,
              amountPaise: -10000,
            },
          ],
          skipDuplicates: true,
        });
        if (refIns.count > 0) {
          refundStatus = 'REFUNDED';
          await insertOutboxEvent(tx, 'app_svc', SERVICE_NAME, 'ObjectionUpheld', {
            objectionId: obj.id,
            candidateId: obj.candidateId,
            refundAmountPaise: 10000,
          });
        }
      }

      return tx.objection.update({
        where: { id: obj.id },
        data: { status, refundStatus, resolvedAt: new Date() },
      });
    });

    if (!updated) return res.status(404).json({ error: 'Objection not found' });
    res.json(updated);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/candidates/:id/ledger', async (req, res) => {
  if (!checkCandidateAccess(req, req.params.id)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const entries = await prisma.ledgerEntry.findMany({
    where: { candidateId: req.params.id },
    orderBy: { createdAt: 'asc' },
  });
  res.json({ entries });
});

app.get('/objections', async (_req, res) => {
  const objections = await prisma.objection.findMany({
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  res.json({ objections });
});

async function start() {
  await ensureBucket().catch((e) => logger.warn('Bucket init deferred', { error: String(e) }));
  startOutboxRelay('app_svc', SERVICE_NAME);
  app.listen(PORT, () => {
    logger.info(`${SERVICE_NAME} listening on port ${PORT}`);
  });
}

start().catch((err) => {
  logger.error('Failed to start application-service', { error: String(err) });
  process.exit(1);
});
