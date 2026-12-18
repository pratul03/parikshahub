import express from 'express';
import cors from 'cors';
import {
  correlationMiddleware,
  createLogger,
  getPgPool,
  getRedis,
  getVirtualNow,
  startStreamConsumer,
  withIdempotentEvent,
  getObjectBuffer,
  type EventEnvelope,
} from '@parikshahub/shared';

const SERVICE_NAME = 'read-model-service';
const PORT = Number(process.env.PORT || 4005);
const logger = createLogger(SERVICE_NAME);
const pool = getPgPool();
const redis = getRedis();

const app = express();
app.use(cors());
app.use(express.json());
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

app.get('/publication-status', async (_req, res) => {
  const now = await getVirtualNow();
  const meta = await pool.query<{ latest_revision: number; publish_at: Date | null }>(
    `SELECT latest_revision, publish_at FROM read_svc.publication_meta WHERE id = 1`
  );
  const publishAt = meta.rows[0]?.publish_at || null;
  const published = Boolean(publishAt && now.getTime() >= publishAt.getTime());
  res.json({
    published,
    latestRevision: meta.rows[0]?.latest_revision || 0,
    publishAt: publishAt ? publishAt.toISOString() : null,
    virtualNow: now.toISOString(),
  });
});

app.get('/admit-cards/:candidateId', async (req, res) => {
  const { candidateId } = req.params;
  if (!checkCandidateAccess(req, candidateId)) {
    return res.status(403).json({ error: 'Forbidden: cannot access another candidate admit card' });
  }

  const cached = await redis.get(`read:admit:${candidateId}`);
  if (cached) {
    return res.json(JSON.parse(cached));
  }

  const row = await pool.query(`SELECT * FROM read_svc.admit_card_views WHERE candidate_id = $1`, [candidateId]);
  if (row.rowCount === 0) return res.status(404).json({ error: 'Admit card record not found' });

  await redis.set(`read:admit:${candidateId}`, JSON.stringify(row.rows[0]), 'EX', 60);
  res.json(row.rows[0]);
});

app.get('/admit-cards/:candidateId/download', async (req, res) => {
  const { candidateId } = req.params;
  if (!checkCandidateAccess(req, candidateId)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const row = await pool.query<{ status: string; pdf_s3_key: string | null }>(
    `SELECT status, pdf_s3_key FROM read_svc.admit_card_views WHERE candidate_id = $1`,
    [candidateId]
  );
  if (row.rowCount === 0) return res.status(404).json({ error: 'Not found' });
  if (row.rows[0].status !== 'VALID' || !row.rows[0].pdf_s3_key) {
    return res.status(202).json({ status: row.rows[0].status, message: 'Admit card not ready yet' });
  }
  const buf = await getObjectBuffer(row.rows[0].pdf_s3_key);
  res.setHeader('Content-Type', 'application/pdf');
  res.send(buf);
});

app.get('/qr/:token', async (req, res) => {
  const { token } = req.params;
  const cached = await redis.get(`read:qr:${token}`);
  if (cached) {
    return res.json(JSON.parse(cached));
  }
  const row = await pool.query(`SELECT * FROM read_svc.qr_registry WHERE qr_token = $1`, [token]);
  if (row.rowCount === 0) {
    return res.status(404).json({ valid: false, reason: 'QR_NOT_FOUND' });
  }
  const item = row.rows[0];
  const resp = {
    valid: item.is_valid,
    type: item.type,
    candidateId: item.candidate_id,
    invalidReason: item.invalid_reason,
    metadata: item.metadata,
  };
  await redis.set(`read:qr:${token}`, JSON.stringify(resp), 'EX', 60);
  res.json(resp);
});

app.get('/results/:candidateId', async (req, res) => {
  const { candidateId } = req.params;
  if (!checkCandidateAccess(req, candidateId)) {
    return res.status(403).json({ error: 'Forbidden: cannot access another candidate result' });
  }

  const now = await getVirtualNow();

  // Check publication gate from Redis first, fallback to DB
  let publishAtIso = await redis.get('read:publish_at');
  if (!publishAtIso) {
    const meta = await pool.query<{ publish_at: Date | null }>(
      `SELECT publish_at FROM read_svc.publication_meta WHERE id = 1`
    );
    if (meta.rows[0]?.publish_at) {
      publishAtIso = meta.rows[0].publish_at.toISOString();
      await redis.set('read:publish_at', publishAtIso, 'EX', 30);
    }
  }

  if (!publishAtIso || now.getTime() < new Date(publishAtIso).getTime()) {
    return res.status(403).json({
      error: 'Results are not published yet',
      publishAt: publishAtIso || null,
      virtualNow: now.toISOString(),
    });
  }

  const cacheKey = `read:result:${candidateId}`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    return res.json(JSON.parse(cached));
  }

  const rows = await pool.query(
    `SELECT * FROM read_svc.result_views WHERE candidate_id = $1 ORDER BY revision_number DESC`,
    [candidateId]
  );
  if (rows.rowCount === 0) {
    return res.status(404).json({ error: 'Result not found' });
  }

  const payload = {
    candidateId,
    latest: rows.rows[0],
    revisions: rows.rows,
  };
  await redis.set(cacheKey, JSON.stringify(payload), 'EX', 120);
  res.json(payload);
});

app.get('/merit', async (_req, res) => {
  const now = await getVirtualNow();
  const meta = await pool.query<{ latest_revision: number; publish_at: Date | null }>(
    `SELECT latest_revision, publish_at FROM read_svc.publication_meta WHERE id = 1`
  );
  const publishAt = meta.rows[0]?.publish_at;
  if (!publishAt || now.getTime() < publishAt.getTime()) {
    return res.status(403).json({ error: 'Merit list not published yet' });
  }
  const rows = await pool.query(
    `SELECT candidate_id, roll_number, candidate_name, rank, normalised_marks, wrong_count, department_id, post_name, selection_status, revision_number
     FROM read_svc.result_views
     WHERE revision_number = $1
     ORDER BY rank ASC
     LIMIT 200`,
    [meta.rows[0].latest_revision]
  );
  res.json({ revisionNumber: meta.rows[0].latest_revision, meritList: rows.rows });
});

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('read_svc', envelope.eventId, SERVICE_NAME, async (client) => {
    if (envelope.eventType === 'CandidateRegistered') {
      const p = envelope.payload as {
        candidateId: string;
        rollNumber: string;
        name: string;
        photoKey: string;
      };
      await client.query(
        `INSERT INTO read_svc.admit_card_views (candidate_id, roll_number, candidate_name, photo_key, status)
         VALUES ($1, $2, $3, $4, 'REGISTERED')
         ON CONFLICT (candidate_id) DO NOTHING`,
        [p.candidateId, p.rollNumber, p.name, p.photoKey]
      );
      await redis.del(`read:admit:${p.candidateId}`);
    } else if (envelope.eventType === 'CandidateAllocated') {
      const p = envelope.payload as {
        candidateId: string;
        centreId: string;
        shiftId: string;
        seatNumber: number;
      };
      await client.query(
        `UPDATE read_svc.admit_card_views
         SET status = CASE WHEN status = 'VALID' THEN status ELSE 'ALLOCATED' END,
             centre_id = $1, shift_id = $2, seat_number = $3, updated_at = NOW()
         WHERE candidate_id = $4`,
        [p.centreId, p.shiftId, p.seatNumber, p.candidateId]
      );
      await redis.del(`read:admit:${p.candidateId}`);
    } else if (envelope.eventType === 'AdmitCardInvalidated') {
      const p = envelope.payload as { candidateId: string; qrToken: string; reason: string };
      await client.query(
        `UPDATE read_svc.qr_registry SET is_valid = FALSE, invalid_reason = $1, updated_at = NOW() WHERE qr_token = $2`,
        [p.reason, p.qrToken]
      );
      await client.query(
        `UPDATE read_svc.admit_card_views SET status = 'REGENERATING', updated_at = NOW() WHERE candidate_id = $1`,
        [p.candidateId]
      );
      await redis.del(`read:qr:${p.qrToken}`, `read:admit:${p.candidateId}`);
    } else if (envelope.eventType === 'AdmitCardGenerated') {
      const p = envelope.payload as {
        candidateId: string;
        rollNumber: string;
        candidateName: string;
        photoKey: string;
        centreId: string;
        shiftId: string;
        seatNumber: number;
        qrToken: string;
        pdfS3Key: string;
        version: number;
      };
      await client.query(
        `INSERT INTO read_svc.admit_card_views (
           candidate_id, roll_number, candidate_name, photo_key, status,
           centre_id, shift_id, seat_number, qr_token, pdf_s3_key, version, updated_at
         ) VALUES ($1,$2,$3,$4,'VALID',$5,$6,$7,$8,$9,$10,NOW())
         ON CONFLICT (candidate_id) DO UPDATE SET
           photo_key = EXCLUDED.photo_key,
           status = 'VALID',
           centre_id = EXCLUDED.centre_id,
           shift_id = EXCLUDED.shift_id,
           seat_number = EXCLUDED.seat_number,
           qr_token = EXCLUDED.qr_token,
           pdf_s3_key = EXCLUDED.pdf_s3_key,
           version = EXCLUDED.version,
           updated_at = NOW()`,
        [
          p.candidateId,
          p.rollNumber,
          p.candidateName,
          p.photoKey,
          p.centreId,
          p.shiftId,
          p.seatNumber,
          p.qrToken,
          p.pdfS3Key,
          p.version,
        ]
      );
      await client.query(
        `INSERT INTO read_svc.qr_registry (qr_token, candidate_id, type, is_valid, metadata)
         VALUES ($1, $2, 'ADMIT_CARD', TRUE, $3)
         ON CONFLICT (qr_token) DO UPDATE SET is_valid = TRUE, metadata = EXCLUDED.metadata, updated_at = NOW()`,
        [
          p.qrToken,
          p.candidateId,
          JSON.stringify({
            rollNumber: p.rollNumber,
            centreId: p.centreId,
            shiftId: p.shiftId,
            seatNumber: p.seatNumber,
            version: p.version,
          }),
        ]
      );
      await redis.del(`read:admit:${p.candidateId}`, `read:qr:${p.qrToken}`);
    } else if (envelope.eventType === 'ResultPublished') {
      const p = envelope.payload as {
        candidateId: string;
        revisionNumber: number;
        rollNumber: string;
        candidateName: string;
        shiftId: string;
        rawMarks: number;
        normalisedMarks: number;
        rank: number;
        wrongCount: number;
        answerKeyVersion: number;
        normalisationVersion: number;
        revisionReason?: string;
        reason?: string;
        scoreTrace: Record<string, unknown>;
        departmentId: string | null;
        postName: string | null;
        selectionStatus: string;
        publishAt: string;
      };
      await client.query(
        `INSERT INTO read_svc.result_views (
           candidate_id, revision_number, roll_number, candidate_name, shift_id,
           raw_marks, normalised_marks, rank, wrong_count, answer_key_version,
           normalisation_version, reason, score_trace, department_id, post_name, selection_status, publish_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (candidate_id, revision_number) DO UPDATE SET
           normalised_marks = EXCLUDED.normalised_marks,
           rank = EXCLUDED.rank,
           reason = EXCLUDED.reason,
           publish_at = EXCLUDED.publish_at`,
        [
          p.candidateId,
          p.revisionNumber,
          p.rollNumber,
          p.candidateName,
          p.shiftId,
          p.rawMarks,
          p.normalisedMarks,
          p.rank,
          p.wrongCount,
          p.answerKeyVersion,
          p.normalisationVersion,
          p.revisionReason || p.reason || 'Published',
          JSON.stringify(p.scoreTrace || {}),
          p.departmentId,
          p.postName,
          p.selectionStatus,
          p.publishAt,
        ]
      );
      await client.query(
        `INSERT INTO read_svc.publication_meta (id, latest_revision, publish_at, updated_at)
         VALUES (1, $1, $2, NOW())
         ON CONFLICT (id) DO UPDATE SET
           latest_revision = GREATEST(read_svc.publication_meta.latest_revision, EXCLUDED.latest_revision),
           publish_at = EXCLUDED.publish_at,
           updated_at = NOW()`,
        [p.revisionNumber, p.publishAt]
      );
      await redis.set('read:publish_at', p.publishAt, 'EX', 60);
      await redis.del(`read:result:${p.candidateId}`);
    }
  });
}

async function start() {
  startStreamConsumer({
    groupName: 'read-svc-group',
    consumerName: `read-${process.pid}`,
    serviceName: SERVICE_NAME,
    shouldHandle: (t) =>
      [
        'CandidateRegistered',
        'CandidateAllocated',
        'AdmitCardInvalidated',
        'AdmitCardGenerated',
        'ResultPublished',
      ].includes(t),
    handler: handleDomainEvent,
  });

  app.listen(PORT, () => {
    logger.info(`${SERVICE_NAME} listening on port ${PORT}`);
  });
}

start().catch((err) => {
  logger.error('Failed to start read-model-service', { error: String(err) });
  process.exit(1);
});
