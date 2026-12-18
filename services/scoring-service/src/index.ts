import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  correlationMiddleware,
  createLogger,
  getPgPool,
  insertOutboxEvent,
  startOutboxRelay,
  startStreamConsumer,
  withIdempotentEvent,
  createQueue,
  enqueueJob,
  putObject,
  ensureBucket,
  getVirtualNow,
  QUEUES,
  type EventEnvelope,
} from '@parikshahub/shared';

const SERVICE_NAME = 'scoring-service';
const PORT = Number(process.env.PORT || 4003);
const logger = createLogger(SERVICE_NAME);
const pool = getPgPool();
const scanIngestQueue = createQueue(QUEUES.SCAN_INGEST);
const scoringQueue = createQueue(QUEUES.SCORING);

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

// ==================== RESUMABLE SCAN BATCH UPLOAD (Scenario 7) ====================
app.post('/scans/batches/init', async (req, res) => {
  const { hubId, batchChecksum, totalSheets } = req.body as {
    hubId: string;
    batchChecksum: string;
    totalSheets: number;
  };
  const existing = await pool.query(`SELECT * FROM scoring_svc.scan_batches WHERE batch_checksum = $1`, [
    batchChecksum,
  ]);
  if ((existing.rowCount ?? 0) > 0) {
    return res.json({ ...existing.rows[0], deduplicated: true });
  }
  const id = randomUUID();
  const inserted = await pool.query(
    `INSERT INTO scoring_svc.scan_batches (id, hub_id, batch_checksum, total_sheets)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [id, hubId, batchChecksum, totalSheets]
  );
  res.status(201).json({ ...inserted.rows[0], deduplicated: false });
});

app.post('/scans/batches/:batchId/chunk', async (req, res) => {
  const { batchId } = req.params;
  const { chunkIndex, sheets } = req.body as {
    chunkIndex: number;
    sheets: Array<{
      candidateId: string;
      shiftId: string;
      imageChecksum: string;
      isCorrupt?: boolean;
      isUnreadable?: boolean;
      responses?: Record<string, string>;
    }>;
  };

  const batchRes = await pool.query(`SELECT * FROM scoring_svc.scan_batches WHERE id = $1`, [batchId]);
  if (batchRes.rowCount === 0) return res.status(404).json({ error: 'Batch not found' });

  const uploadedChunks: number[] = batchRes.rows[0].uploaded_chunks || [];
  if (uploadedChunks.includes(chunkIndex)) {
    return res.json({ ok: true, chunkIndex, deduplicated: true, enqueued: 0 });
  }

  let enqueued = 0;
  for (const s of sheets) {
    const s3Key = `sheets/${s.shiftId}/${s.candidateId}-${s.imageChecksum.slice(0, 8)}.json`;
    await putObject(s3Key, JSON.stringify(s), 'application/json');

    const sheetId = randomUUID();
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO scoring_svc.answer_sheets (
         id, candidate_id, shift_id, batch_id, s3_key, image_checksum, raw_responses, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING')
       ON CONFLICT (candidate_id, shift_id) DO NOTHING
       RETURNING id`,
      [sheetId, s.candidateId, s.shiftId, batchId, s3Key, s.imageChecksum, JSON.stringify(s.responses || {})]
    );

    if ((ins.rowCount ?? 0) > 0) {
      await enqueueJob(
        scanIngestQueue,
        'ingest-sheet',
        {
          sheetId: ins.rows[0].id,
          candidateId: s.candidateId,
          shiftId: s.shiftId,
          isCorrupt: Boolean(s.isCorrupt),
          isUnreadable: Boolean(s.isUnreadable),
        },
        { jobId: `ingest-${ins.rows[0].id}` }
      );
      enqueued++;
    }
  }

  const nextChunks = [...uploadedChunks, chunkIndex].sort((a, b) => a - b);
  await pool.query(`UPDATE scoring_svc.scan_batches SET uploaded_chunks = $1 WHERE id = $2`, [
    JSON.stringify(nextChunks),
    batchId,
  ]);

  res.json({ ok: true, chunkIndex, enqueued });
});

app.post('/scans/batches/:batchId/complete', async (req, res) => {
  await pool.query(`UPDATE scoring_svc.scan_batches SET status = 'COMPLETE' WHERE id = $1`, [req.params.batchId]);
  res.json({ ok: true });
});

// ==================== ATTENDANCE SYNC (Scenario 15) ====================
app.post('/attendance/sync', async (req, res) => {
  const { records } = req.body as {
    records: Array<{
      candidateId: string;
      shiftId: string;
      centreId: string;
      status: 'PRESENT' | 'ABSENT';
      recordedAt: string;
    }>;
  };

  const client = await pool.connect();
  let flaggedCount = 0;
  try {
    await client.query('BEGIN');
    for (const r of records) {
      await client.query(
        `INSERT INTO scoring_svc.attendance (candidate_id, shift_id, centre_id, status, recorded_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (candidate_id, shift_id) DO UPDATE SET
           status = EXCLUDED.status,
           recorded_at = EXCLUDED.recorded_at,
           synced_at = NOW()`,
        [r.candidateId, r.shiftId, r.centreId, r.status, r.recordedAt]
      );

      if (r.status === 'ABSENT') {
        const flagged = await client.query<{ id: string }>(
          `UPDATE scoring_svc.answer_sheets
           SET status = 'FLAGGED_ABSENT', flag_reason = 'CANDIDATE_MARKED_ABSENT', updated_at = NOW()
           WHERE candidate_id = $1 AND shift_id = $2 AND status != 'FLAGGED_ABSENT'
           RETURNING id`,
          [r.candidateId, r.shiftId]
        );
        if ((flagged.rowCount ?? 0) > 0) {
          flaggedCount++;
          await client.query(`DELETE FROM scoring_svc.scores WHERE candidate_id = $1 AND shift_id = $2`, [
            r.candidateId,
            r.shiftId,
          ]);
          await insertOutboxEvent(client, 'scoring_svc', SERVICE_NAME, 'AbsentSheetFlagged', {
            candidateId: r.candidateId,
            shiftId: r.shiftId,
            sheetId: flagged.rows[0].id,
          });
        }
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, synced: records.length, flaggedCount });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

// ==================== HUMAN REVIEW QUEUE (Scenario 8) ====================
app.get('/review-queue', async (_req, res) => {
  const rows = await pool.query(`SELECT * FROM scoring_svc.review_queue ORDER BY created_at ASC`);
  res.json({ items: rows.rows });
});

app.post('/review-queue/:id/resolve', async (req, res) => {
  const { responses, resolvedBy = 'reviewer-1' } = req.body as {
    responses: Record<string, string>;
    resolvedBy?: string;
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rq = await client.query<{ sheet_id: string; candidate_id: string; shift_id: string }>(
      `UPDATE scoring_svc.review_queue
       SET status = 'RESOLVED', resolved_responses = $1, resolved_by = $2, resolved_at = NOW()
       WHERE id = $3 AND status = 'OPEN'
       RETURNING sheet_id, candidate_id, shift_id`,
      [JSON.stringify(responses), resolvedBy, req.params.id]
    );
    if (rq.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Review item not found or already resolved' });
    }
    const { sheet_id, candidate_id, shift_id } = rq.rows[0];
    await client.query(
      `UPDATE scoring_svc.answer_sheets
       SET raw_responses = $1, status = 'PENDING', updated_at = NOW()
       WHERE id = $2`,
      [JSON.stringify(responses), sheet_id]
    );
    await client.query('COMMIT');

    await enqueueJob(scoringQueue, 'score-sheet', {
      sheetId: sheet_id,
      candidateId: candidate_id,
      shiftId: shift_id,
    });

    res.json({ ok: true, sheetId: sheet_id });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

// ==================== ANSWER KEYS & RE-SCORING (Scenario 10) ====================
app.post('/answer-keys', async (req, res) => {
  const { shiftId, version, keyType, answers } = req.body as {
    shiftId: string;
    version: number;
    keyType: 'PROVISIONAL' | 'REVISED';
    answers: Record<string, string[]>;
  };

  const client = await pool.connect();
  let sheetsToScore: Array<{ id: string; candidate_id: string; shift_id: string }> = [];
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE scoring_svc.answer_keys SET is_active = FALSE WHERE shift_id = $1`, [shiftId]);
    await client.query(
      `INSERT INTO scoring_svc.answer_keys (id, shift_id, version, key_type, answers, is_active)
       VALUES ($1, $2, $3, $4, $5, TRUE)
       ON CONFLICT (shift_id, version) DO UPDATE SET answers = EXCLUDED.answers, is_active = TRUE`,
      [randomUUID(), shiftId, version, keyType, JSON.stringify(answers)]
    );

    const sheetsRes = await client.query<{ id: string; candidate_id: string; shift_id: string }>(
      `SELECT id, candidate_id, shift_id
       FROM scoring_svc.answer_sheets
       WHERE shift_id = $1 AND status IN ('PENDING', 'SCORED')`,
      [shiftId]
    );
    sheetsToScore = sheetsRes.rows;
    await client.query('COMMIT');
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }

  for (const s of sheetsToScore) {
    await enqueueJob(
      scoringQueue,
      'score-sheet',
      { sheetId: s.id, candidateId: s.candidate_id, shiftId: s.shift_id, answerKeyVersion: version },
      { jobId: `score-${s.id}-k${version}` }
    );
  }

  res.status(201).json({ ok: true, shiftId, version, keyType, enqueuedForScoring: sheetsToScore.length });
});

app.get('/scores/stats', async (_req, res) => {
  const sheetStats = await pool.query(
    `SELECT status, COUNT(*)::int AS count FROM scoring_svc.answer_sheets GROUP BY status`
  );
  const scoredCount = await pool.query(`SELECT COUNT(*)::int AS count FROM scoring_svc.scores`);
  res.json({ sheets: sheetStats.rows, scoredCount: scoredCount.rows[0]?.count || 0 });
});

// ==================== NORMALISATION ====================
app.post('/normalisation/run', async (req, res) => {
  const { reason = 'Standard normalisation', shiftBiasCorrection = {} } = (req.body || {}) as {
    reason?: string;
    shiftBiasCorrection?: Record<string, number>;
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const scoresRes = await client.query<{
      id: string;
      candidate_id: string;
      shift_id: string;
      raw_marks: number;
    }>(`SELECT id, candidate_id, shift_id, raw_marks FROM scoring_svc.scores`);

    if (scoresRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No scores available to normalise' });
    }

    const byShift = new Map<string, number[]>();
    const allMarks: number[] = [];
    for (const row of scoresRes.rows) {
      const adjusted = row.raw_marks + (shiftBiasCorrection[row.shift_id] || 0);
      if (!byShift.has(row.shift_id)) byShift.set(row.shift_id, []);
      byShift.get(row.shift_id)!.push(adjusted);
      allMarks.push(adjusted);
    }

    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const std = (arr: number[], m: number) =>
      Math.sqrt(arr.reduce((acc, v) => acc + (v - m) ** 2, 0) / arr.length);

    const overallMean = mean(allMarks);
    const overallStd = std(allMarks, overallMean);

    const shiftStats: Record<string, { mean: number; std: number; count: number }> = {};
    for (const [shiftId, marks] of byShift.entries()) {
      const m = mean(marks);
      shiftStats[shiftId] = { mean: m, std: std(marks, m), count: marks.length };
    }

    const verRes = await client.query<{ max_v: number }>(
      `SELECT COALESCE(MAX(version), 0) AS max_v FROM scoring_svc.normalisation_runs`
    );
    const nextVersion = (verRes.rows[0]?.max_v || 0) + 1;

    await client.query(
      `INSERT INTO scoring_svc.normalisation_runs (id, version, shift_stats, overall_mean, overall_std, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), nextVersion, JSON.stringify(shiftStats), overallMean, overallStd, reason]
    );

    for (const row of scoresRes.rows) {
      const st = shiftStats[row.shift_id];
      const adjustedRaw = row.raw_marks + (shiftBiasCorrection[row.shift_id] || 0);
      let norm = overallMean;
      if (st.std > 0 && overallStd > 0) {
        norm = ((adjustedRaw - st.mean) / st.std) * overallStd + overallMean;
      } else if (st.std === 0) {
        norm = overallMean + (adjustedRaw - st.mean);
      }
      const rounded = Math.round(norm * 100) / 100;
      await client.query(
        `UPDATE scoring_svc.scores SET normalisation_version = $1, normalised_marks = $2, updated_at = NOW() WHERE id = $3`,
        [nextVersion, rounded, row.id]
      );
    }

    await client.query('COMMIT');
    res.json({ ok: true, normalisationVersion: nextVersion, overallMean, overallStd, shiftStats });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

// ==================== PUBLICATION GATE & MERIT LIST (Scenarios 12, 14, 18) ====================
const DEPARTMENTS = [
  { id: 'DEPT-01', post: 'Revenue Inspector' },
  { id: 'DEPT-02', post: 'Assistant Section Officer' },
  { id: 'DEPT-03', post: 'Junior Statistical Officer' },
  { id: 'DEPT-04', post: 'Audit Officer' },
];

async function computeAndPersistMerit(
  client: PoolClient,
  revisionNumber: number,
  reason: string,
  publishAt: Date,
  normalisationVersion: number
) {
  const ranked = await client.query<{
    candidate_id: string;
    roll_number: string;
    name: string;
    dob: string;
    shift_id: string;
    raw_marks: number;
    normalised_marks: number;
    wrong_count: number;
    answer_key_version: number;
    normalisation_version: number;
    score_trace: Record<string, unknown>;
  }>(
    `SELECT s.candidate_id, ci.roll_number, ci.name, ci.dob, s.shift_id,
            s.raw_marks, s.normalised_marks, s.wrong_count,
            s.answer_key_version, s.normalisation_version, s.score_trace
     FROM scoring_svc.scores s
     JOIN scoring_svc.candidate_info ci ON ci.candidate_id = s.candidate_id
     ORDER BY s.normalised_marks DESC, s.wrong_count ASC, ci.dob ASC, s.candidate_id ASC`
  );

  // Select top 50% (or at least 1) for posts
  const selectionCutoff = Math.max(1, Math.ceil(ranked.rows.length * 0.5));
  const snapshot: Array<Record<string, unknown>> = [];
  const deptSelections = new Map<string, Array<{ candidateId: string; rank: number; postName: string }>>();

  for (let i = 0; i < ranked.rows.length; i++) {
    const r = ranked.rows[i];
    const rank = i + 1;
    const isSelected = rank <= selectionCutoff;
    const dept = isSelected ? DEPARTMENTS[i % DEPARTMENTS.length] : null;
    const selectionStatus = isSelected ? 'SELECTED' : 'WAITLISTED';

    await client.query(
      `INSERT INTO scoring_svc.merit_list (
         id, revision_number, candidate_id, rank, normalised_marks, wrong_count, dob, department_id, post_name, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        randomUUID(),
        revisionNumber,
        r.candidate_id,
        rank,
        r.normalised_marks,
        r.wrong_count,
        r.dob,
        dept?.id || null,
        dept?.post || null,
        selectionStatus,
      ]
    );

    const rowData = {
      candidateId: r.candidate_id,
      rollNumber: r.roll_number,
      candidateName: r.name,
      shiftId: r.shift_id,
      rawMarks: r.raw_marks,
      normalisedMarks: r.normalised_marks,
      rank,
      wrongCount: r.wrong_count,
      answerKeyVersion: r.answer_key_version,
      normalisationVersion: r.normalisation_version,
      scoreTrace: r.score_trace,
      departmentId: dept?.id || null,
      postName: dept?.post || null,
      selectionStatus,
      dob: r.dob,
    };
    snapshot.push(rowData);

    if (dept) {
      if (!deptSelections.has(dept.id)) deptSelections.set(dept.id, []);
      deptSelections.get(dept.id)!.push({ candidateId: r.candidate_id, rank, postName: dept.post });
    }

    await insertOutboxEvent(
      client,
      'scoring_svc',
      SERVICE_NAME,
      'ResultPublished',
      {
        ...rowData,
        revisionNumber,
        reason,
        revisionReason: reason,
        publishAt: publishAt.toISOString(),
      },
      2
    );
  }

  await client.query(
    `INSERT INTO scoring_svc.merit_history (id, revision_number, snapshot, reason)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), revisionNumber, JSON.stringify(snapshot), reason]
  );

  for (const [deptId, selected] of deptSelections.entries()) {
    await insertOutboxEvent(client, 'scoring_svc', SERVICE_NAME, 'DepartmentSelectionUpdated', {
      departmentId: deptId,
      revisionNumber,
      reason,
      selectedCandidates: selected,
    });
  }

  return { totalRanked: ranked.rows.length, selectedCount: selectionCutoff, normalisationVersion };
}

app.post('/results/publish', async (req, res) => {
  const { publishAt, reason = 'Official final result publication' } = (req.body || {}) as {
    publishAt?: string;
    reason?: string;
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Invariant 6: Publication gate checks no PENDING or NEEDS_REVIEW sheets remain
    const pendingRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM scoring_svc.answer_sheets WHERE status IN ('PENDING', 'NEEDS_REVIEW')`
    );
    if ((pendingRes.rows[0]?.cnt || 0) > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'Publication blocked: unscored or human-review sheets remain',
        remainingCount: pendingRes.rows[0].cnt,
      });
    }

    const normRes = await client.query<{ max_v: number }>(
      `SELECT COALESCE(MAX(version), 0) AS max_v FROM scoring_svc.normalisation_runs`
    );
    const normVer = normRes.rows[0]?.max_v || 0;
    if (normVer === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Publication blocked: normalisation has not been run' });
    }

    const revRes = await client.query<{ max_r: number }>(
      `SELECT COALESCE(MAX(revision_number), 0) AS max_r FROM scoring_svc.publication_state`
    );
    const nextRevision = (revRes.rows[0]?.max_r || 0) + 1;
    const targetPublishAt = publishAt ? new Date(publishAt) : await getVirtualNow();

    await client.query(
      `INSERT INTO scoring_svc.publication_state (id, revision_number, status, publish_at, published_at, reason, normalisation_version)
       VALUES ($1, $2, 'PUBLISHED', $3, NOW(), $4, $5)`,
      [randomUUID(), nextRevision, targetPublishAt, reason, normVer]
    );

    const summary = await computeAndPersistMerit(client, nextRevision, reason, targetPublishAt, normVer);
    await client.query('COMMIT');
    res.json({ ok: true, revisionNumber: nextRevision, publishAt: targetPublishAt.toISOString(), ...summary });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.get('/merit', async (req, res) => {
  const rev = req.query.revision ? Number(req.query.revision) : null;
  const rows = rev
    ? await pool.query(`SELECT * FROM scoring_svc.merit_list WHERE revision_number = $1 ORDER BY rank ASC`, [rev])
    : await pool.query(
        `SELECT * FROM scoring_svc.merit_list
         WHERE revision_number = (SELECT COALESCE(MAX(revision_number), 0) FROM scoring_svc.merit_list)
         ORDER BY rank ASC`
      );
  res.json({ meritList: rows.rows });
});

// Scenario 18: Rebuild merit list from system's own history
app.post('/merit/rebuild', async (_req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM scoring_svc.merit_list`);
    const hist = await client.query<{
      revision_number: number;
      snapshot: Array<{
        candidateId: string;
        rank: number;
        normalisedMarks: number;
        wrongCount: number;
        dob: string;
        departmentId: string | null;
        postName: string | null;
        selectionStatus: string;
      }>;
    }>(`SELECT revision_number, snapshot FROM scoring_svc.merit_history ORDER BY revision_number ASC`);

    let restored = 0;
    for (const h of hist.rows) {
      for (const item of h.snapshot) {
        await client.query(
          `INSERT INTO scoring_svc.merit_list (
             id, revision_number, candidate_id, rank, normalised_marks, wrong_count, dob, department_id, post_name, status
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            randomUUID(),
            h.revision_number,
            item.candidateId,
            item.rank,
            item.normalisedMarks,
            item.wrongCount,
            item.dob,
            item.departmentId,
            item.postName,
            item.selectionStatus,
          ]
        );
        restored++;
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, restoredRows: restored });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('scoring_svc', envelope.eventId, SERVICE_NAME, async (client) => {
    if (envelope.eventType === 'CandidateRegistered') {
      const p = envelope.payload as { candidateId: string; rollNumber: string; name: string; dob: string };
      await client.query(
        `INSERT INTO scoring_svc.candidate_info (candidate_id, roll_number, name, dob)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (candidate_id) DO NOTHING`,
        [p.candidateId, p.rollNumber, p.name, p.dob]
      );
    }
  });
}

async function start() {
  await ensureBucket().catch((e) => logger.warn('Bucket init deferred', { error: String(e) }));
  startOutboxRelay('scoring_svc', SERVICE_NAME);
  startStreamConsumer({
    groupName: 'scoring-svc-group',
    consumerName: `scoring-${process.pid}`,
    serviceName: SERVICE_NAME,
    shouldHandle: (t) => t === 'CandidateRegistered',
    handler: handleDomainEvent,
  });

  app.listen(PORT, () => {
    logger.info(`${SERVICE_NAME} listening on port ${PORT}`);
  });
}

start().catch((err) => {
  logger.error('Failed to start scoring-service', { error: String(err) });
  process.exit(1);
});
