import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import {
  config,
  correlationMiddleware,
  createLogger,
  getPgPool,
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
const pool = getPgPool();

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
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO app_svc.candidates (
        id, roll_number, name, email, phone, dob, photo_key, photo_version,
        pref_district_1, pref_district_2, pref_district_3,
        needs_ground_floor, needs_scribe, fee_waiver, fee_status, applied_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10,$11,$12,$13,$14,$15)
      RETURNING *`,
      [
        candidateId,
        roll,
        name,
        email,
        phone,
        dob,
        photoKey,
        prefDistrict1,
        prefDistrict2,
        prefDistrict3,
        Boolean(needsGroundFloor),
        Boolean(needsScribe),
        Boolean(feeWaiver),
        feeStatus,
        now,
      ]
    );

    const candidate = result.rows[0];
    await insertOutboxEvent(client, 'app_svc', SERVICE_NAME, 'CandidateRegistered', {
      candidateId: candidate.id,
      rollNumber: candidate.roll_number,
      name: candidate.name,
      email: candidate.email,
      phone: candidate.phone,
      dob: candidate.dob,
      photoKey: candidate.photo_key,
      photoVersion: candidate.photo_version,
      prefDistricts: [candidate.pref_district_1, candidate.pref_district_2, candidate.pref_district_3],
      needsGroundFloor: candidate.needs_ground_floor,
      needsScribe: candidate.needs_scribe,
      feeStatus: candidate.fee_status,
      appliedAt: candidate.applied_at,
    });

    await client.query('COMMIT');
    await recordTraceStep(getCorrelationId(), {
      service: SERVICE_NAME,
      action: 'CANDIDATE_REGISTERED',
      detail: { candidateId, feeStatus },
    });
    res.status(201).json(candidate);
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    const msg = err instanceof Error ? err.message : String(err);
    res.status(400).json({ error: msg });
  } finally {
    client.release();
  }
});

app.get('/candidates', async (req, res) => {
  const role = req.header('x-role') || 'anonymous';
  if (!['admin', 'controller', 'helpdesk', 'internal'].includes(role)) {
    return res.status(403).json({ error: 'Forbidden: only staff can list candidates' });
  }
  const limit = Math.min(Number(req.query.limit || 50), 500);
  const offset = Number(req.query.offset || 0);
  const result = await pool.query(
    `SELECT * FROM app_svc.candidates ORDER BY applied_at ASC LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  res.json({ candidates: result.rows, count: result.rowCount });
});

app.get('/candidates/:id', async (req, res) => {
  if (!checkCandidateAccess(req, req.params.id)) {
    return res.status(403).json({ error: 'Forbidden: cannot access another candidate details' });
  }
  const result = await pool.query(`SELECT * FROM app_svc.candidates WHERE id = $1`, [req.params.id]);
  if (result.rowCount === 0) return res.status(404).json({ error: 'Candidate not found' });
  res.json(result.rows[0]);
});

app.put('/candidates/:id/photo', async (req, res) => {
  if (!checkCandidateAccess(req, req.params.id)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const { photoData = `updated-photo-${Date.now()}` } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(`SELECT * FROM app_svc.candidates WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (cur.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Candidate not found' });
    }
    const nextVersion = cur.rows[0].photo_version + 1;
    const photoKey = `photos/${req.params.id}-v${nextVersion}.png`;
    await putObject(photoKey, Buffer.from(photoData, 'utf-8'), 'image/png');

    const updated = await client.query(
      `UPDATE app_svc.candidates SET photo_key = $1, photo_version = $2 WHERE id = $3 RETURNING *`,
      [photoKey, nextVersion, req.params.id]
    );

    await insertOutboxEvent(client, 'app_svc', SERVICE_NAME, 'CandidatePhotoUpdated', {
      candidateId: req.params.id,
      photoKey,
      photoVersion: nextVersion,
      priority: true,
    });

    await client.query('COMMIT');
    res.json(updated.rows[0]);
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.post('/payments/initiate', async (req, res) => {
  const { candidateId, idempotencyKey } = req.body as { candidateId: string; idempotencyKey?: string };
  const idemKey = idempotencyKey || `exam-fee-${candidateId}`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cand = await client.query(`SELECT * FROM app_svc.candidates WHERE id = $1 FOR UPDATE`, [candidateId]);
    if (cand.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Candidate not found' });
    }
    if (cand.rows[0].fee_status === 'PAID' || cand.rows[0].fee_status === 'WAIVED') {
      await client.query('COMMIT');
      return res.json({ status: cand.rows[0].fee_status, message: 'Fee already settled' });
    }

    const existing = await client.query(`SELECT * FROM app_svc.payments WHERE idempotency_key = $1`, [idemKey]);
    if ((existing.rowCount ?? 0) > 0) {
      await client.query('COMMIT');
      return res.json(existing.rows[0]);
    }

    const paymentId = randomUUID();
    const inserted = await client.query(
      `INSERT INTO app_svc.payments (id, candidate_id, idempotency_key, amount_paise, status)
       VALUES ($1, $2, $3, 50000, 'INITIATED') RETURNING *`,
      [paymentId, candidateId, idemKey]
    );
    await client.query('COMMIT');

    // Trigger simulator if requested
    if (req.body.triggerSimulator) {
      fetch(`${config.services.simulators}/payment-gateway/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-correlation-id': getCorrelationId() },
        body: JSON.stringify({
          paymentId,
          candidateId,
          amountPaise: 50000,
          callbackUrl: `${config.services.application}/payments/callback`,
        }),
      }).catch((e) => logger.warn('Simulator call failed', { error: String(e) }));
    }

    res.status(201).json(inserted.rows[0]);
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.post('/payments/callback', async (req, res) => {
  const { paymentId, candidateId, gatewayTxnId, status } = req.body as {
    paymentId: string;
    candidateId: string;
    gatewayTxnId: string;
    status: 'SUCCESS' | 'FAILED';
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const candRes = await client.query(`SELECT * FROM app_svc.candidates WHERE id = $1 FOR UPDATE`, [candidateId]);
    if (candRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Candidate not found' });
    }

    await client.query(
      `UPDATE app_svc.payments
       SET status = $1, gateway_txn_id = COALESCE(gateway_txn_id, $2), updated_at = NOW()
       WHERE id = $3 AND status != 'SUCCESS'`,
      [status, gatewayTxnId, paymentId]
    );

    if (status === 'SUCCESS') {
      // Invariant 1: UNIQUE (entry_type, reference_id) prevents charging more than once
      const ledgerInsert = await client.query(
        `INSERT INTO app_svc.ledger_entries (id, candidate_id, entry_type, reference_id, amount_paise)
         VALUES ($1, $2, 'EXAM_FEE', $3, 50000)
         ON CONFLICT (entry_type, reference_id) DO NOTHING
         RETURNING id`,
        [randomUUID(), candidateId, candidateId]
      );

      if ((ledgerInsert.rowCount ?? 0) > 0) {
        await client.query(`UPDATE app_svc.candidates SET fee_status = 'PAID' WHERE id = $1`, [candidateId]);
        await insertOutboxEvent(client, 'app_svc', SERVICE_NAME, 'FeePaid', {
          candidateId,
          paymentId,
          gatewayTxnId,
          amountPaise: 50000,
        });
      }
    }

    await client.query('COMMIT');
    res.json({ ok: true, idempotent: true, status });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.post('/payments/:paymentId/reconcile', async (req, res) => {
  const payRes = await pool.query(`SELECT * FROM app_svc.payments WHERE id = $1`, [req.params.paymentId]);
  if (payRes.rowCount === 0) return res.status(404).json({ error: 'Payment not found' });
  const payment = payRes.rows[0];

  const gwRes = await fetch(`${config.services.simulators}/payment-gateway/status/${payment.id}`);
  if (!gwRes.ok) return res.status(502).json({ error: 'Gateway status query failed' });
  const gwData = (await gwRes.json()) as { status: 'SUCCESS' | 'FAILED' | 'PENDING'; gatewayTxnId?: string };

  if (gwData.status === 'SUCCESS' && payment.status !== 'SUCCESS') {
    const cbRes = await fetch(`http://localhost:${PORT}/payments/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-correlation-id': getCorrelationId() },
      body: JSON.stringify({
        paymentId: payment.id,
        candidateId: payment.candidate_id,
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
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO app_svc.objections (id, candidate_id, shift_id, question_no, proposed_answer, reason, payment_status)
       VALUES ($1, $2, $3, $4, $5, $6, 'PAID')
       ON CONFLICT (candidate_id, shift_id, question_no) DO UPDATE SET reason = EXCLUDED.reason
       RETURNING *`,
      [objectionId, candidateId, shiftId, questionNo, proposedAnswer, reason]
    );
    const obj = inserted.rows[0];

    await client.query(
      `INSERT INTO app_svc.ledger_entries (id, candidate_id, entry_type, reference_id, amount_paise)
       VALUES ($1, $2, 'OBJECTION_FEE', $3, 10000)
       ON CONFLICT (entry_type, reference_id) DO NOTHING`,
      [randomUUID(), candidateId, obj.id]
    );

    await insertOutboxEvent(client, 'app_svc', SERVICE_NAME, 'ObjectionFiled', {
      objectionId: obj.id,
      candidateId,
      shiftId,
      questionNo,
      proposedAnswer,
    });

    await client.query('COMMIT');
    res.status(201).json(obj);
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.post('/objections/:id/resolve', async (req, res) => {
  const { status } = req.body as { status: 'UPHELD' | 'REJECTED' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const objRes = await client.query(`SELECT * FROM app_svc.objections WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (objRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Objection not found' });
    }
    const obj = objRes.rows[0];

    let refundStatus = obj.refund_status;
    if (status === 'UPHELD') {
      const refIns = await client.query(
        `INSERT INTO app_svc.ledger_entries (id, candidate_id, entry_type, reference_id, amount_paise)
         VALUES ($1, $2, 'OBJECTION_REFUND', $3, -10000)
         ON CONFLICT (entry_type, reference_id) DO NOTHING
         RETURNING id`,
        [randomUUID(), obj.candidate_id, obj.id]
      );
      if ((refIns.rowCount ?? 0) > 0) {
        refundStatus = 'REFUNDED';
        await insertOutboxEvent(client, 'app_svc', SERVICE_NAME, 'ObjectionUpheld', {
          objectionId: obj.id,
          candidateId: obj.candidate_id,
          refundAmountPaise: 10000,
        });
      }
    }

    const updated = await client.query(
      `UPDATE app_svc.objections SET status = $1, refund_status = $2, resolved_at = NOW() WHERE id = $3 RETURNING *`,
      [status, refundStatus, obj.id]
    );
    await client.query('COMMIT');
    res.json(updated.rows[0]);
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.get('/candidates/:id/ledger', async (req, res) => {
  if (!checkCandidateAccess(req, req.params.id)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const rows = await pool.query(
    `SELECT * FROM app_svc.ledger_entries WHERE candidate_id = $1 ORDER BY created_at ASC`,
    [req.params.id]
  );
  res.json({ entries: rows.rows });
});

app.get('/objections', async (_req, res) => {
  const rows = await pool.query(`SELECT * FROM app_svc.objections ORDER BY created_at DESC LIMIT 200`);
  res.json({ objections: rows.rows });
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
