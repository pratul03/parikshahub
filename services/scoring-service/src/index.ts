import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import {
  correlationMiddleware,
  createLogger,
  getPrisma,
  Prisma,
  insertOutboxEvent,
  startOutboxRelay,
  startStreamConsumer,
  withIdempotentEvent,
  createQueue,
  enqueueJob,
  putObject,
  ensureBucket,
  getVirtualNow,
  getObjectBuffer,
  QUEUES,
  type EventEnvelope,
  authMiddleware,
  requireRole,
  STAFF_ROLES,
  OPS_ROLES,
} from '@parikshahub/shared';

/** Serialises key changes, normalisation and publication against each other. */
const SCORING_PIPELINE_LOCK = 400301;
/** Bulk transactions at full scale run far past Prisma's 5 s default. */
const BULK_TX = { timeout: 10 * 60_000, maxWait: 30_000 };
/** Key types that count as final for publication (Invariant 6). */
const FINAL_KEY_TYPES = ['REVISED', 'FINAL'];

const SERVICE_NAME = 'scoring-service';
const PORT = Number(process.env.PORT || 4003);
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();
const scanIngestQueue = createQueue(QUEUES.SCAN_INGEST);
const scoringQueue = createQueue(QUEUES.SCORING);

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware);
app.use(authMiddleware);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

// ==================== RESUMABLE SCAN BATCH UPLOAD (Scenario 7) ====================
app.post('/scans/batches/init', requireRole(...OPS_ROLES, 'hub'), async (req, res) => {
  const { hubId, batchChecksum, totalSheets } = req.body as {
    hubId?: string;
    batchChecksum?: string;
    totalSheets?: number;
  };
  if (!hubId || !batchChecksum) {
    return res.status(400).json({ error: 'hubId and batchChecksum are required' });
  }
  try {
    const existing = await prisma.scanBatch.findUnique({ where: { batchChecksum } });
    if (existing) {
      return res.json({ ...existing, deduplicated: true });
    }
    const created = await prisma.scanBatch.create({
      data: {
        id: randomUUID(),
        hubId,
        batchChecksum,
        totalSheets: Number(totalSheets || 0),
        uploadedChunks: [],
      },
    });
    res.status(201).json({ ...created, deduplicated: false });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/scans/batches/:batchId/chunk', requireRole(...OPS_ROLES, 'hub'), async (req, res) => {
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

  const batch = await prisma.scanBatch.findUnique({ where: { id: batchId } });
  if (!batch) return res.status(404).json({ error: 'Batch not found' });

  const uploadedChunks = (batch.uploadedChunks as number[]) || [];
  if (uploadedChunks.includes(chunkIndex)) {
    return res.json({ ok: true, chunkIndex, deduplicated: true, enqueued: 0 });
  }

  let enqueued = 0;
  for (const s of sheets) {
    const s3Key = `sheets/${s.shiftId}/${s.candidateId}-${s.imageChecksum.slice(0, 8)}.json`;
    await putObject(s3Key, JSON.stringify(s), 'application/json');

    const sheetId = randomUUID();
    const inserted = await prisma.answerSheet.createMany({
      data: [
        {
          id: sheetId,
          candidateId: s.candidateId,
          shiftId: s.shiftId,
          batchId,
          s3Key,
          imageChecksum: s.imageChecksum,
          rawResponses: (s.responses || {}) as Prisma.InputJsonValue,
          status: 'PENDING',
        },
      ],
      skipDuplicates: true,
    });
    // If we crash between this insert and the enqueue below, the sheet stays
    // PENDING and the stuck-sheet sweeper re-ingests it (Invariant 4).

    if (inserted.count > 0) {
      await enqueueJob(
        scanIngestQueue,
        'ingest-sheet',
        {
          sheetId,
          candidateId: s.candidateId,
          shiftId: s.shiftId,
          isCorrupt: Boolean(s.isCorrupt),
          isUnreadable: Boolean(s.isUnreadable),
        },
        { jobId: `ingest-${sheetId}` }
      );
      enqueued++;
    }
  }

  const nextChunks = [...uploadedChunks, chunkIndex].sort((a, b) => a - b);
  await prisma.scanBatch.update({
    where: { id: batchId },
    data: { uploadedChunks: nextChunks },
  });

  res.json({ ok: true, chunkIndex, enqueued });
});

app.post('/scans/batches/:batchId/complete', requireRole(...OPS_ROLES, 'hub'), async (req, res) => {
  await prisma.scanBatch.update({
    where: { id: req.params.batchId },
    data: { status: 'COMPLETE' },
  });
  res.json({ ok: true });
});

// ==================== ATTENDANCE SYNC (Scenario 15) ====================
app.post('/attendance/sync', requireRole(...OPS_ROLES, 'hub'), async (req, res) => {
  const { records } = req.body as {
    records: Array<{
      candidateId: string;
      shiftId: string;
      centreId: string;
      status: 'PRESENT' | 'ABSENT';
      recordedAt: string;
    }>;
  };

  try {
    const flaggedCount = await prisma.$transaction(async (tx) => {
      let flagged = 0;
      for (const r of records) {
        await tx.attendance.upsert({
          where: { candidateId_shiftId: { candidateId: r.candidateId, shiftId: r.shiftId } },
          update: { status: r.status, recordedAt: new Date(r.recordedAt), syncedAt: new Date() },
          create: {
            candidateId: r.candidateId,
            shiftId: r.shiftId,
            centreId: r.centreId,
            status: r.status,
            recordedAt: new Date(r.recordedAt),
          },
        });

        if (r.status === 'ABSENT') {
          const sheet = await tx.answerSheet.findUnique({
            where: { candidateId_shiftId: { candidateId: r.candidateId, shiftId: r.shiftId } },
          });
          if (sheet && sheet.status !== 'FLAGGED_ABSENT') {
            await tx.answerSheet.update({
              where: { id: sheet.id },
              data: { status: 'FLAGGED_ABSENT', flagReason: 'CANDIDATE_MARKED_ABSENT', updatedAt: new Date() },
            });
            flagged++;
            await tx.score.deleteMany({
              where: { candidateId: r.candidateId, shiftId: r.shiftId },
            });
            await insertOutboxEvent(tx, 'scoring_svc', SERVICE_NAME, 'AbsentSheetFlagged', {
              candidateId: r.candidateId,
              shiftId: r.shiftId,
              sheetId: sheet.id,
            });
          }
        }
      }
      return flagged;
    });

    res.json({ ok: true, synced: records.length, flaggedCount });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ==================== HUMAN REVIEW QUEUE (Scenario 8) ====================
app.get('/review-queue', requireRole(...STAFF_ROLES), async (_req, res) => {
  const items = await prisma.reviewQueue.findMany({ orderBy: { createdAt: 'asc' } });
  res.json({ items });
});

app.post('/review-queue/:id/resolve', requireRole('admin', 'controller', 'internal'), async (req, res) => {
  const { responses, resolvedBy = 'reviewer-1' } = req.body as {
    responses: Record<string, string>;
    resolvedBy?: string;
  };
  try {
    const resolved = await prisma.$transaction(async (tx) => {
      const rq = await tx.reviewQueue.findUnique({ where: { id: req.params.id } });
      if (!rq || rq.status !== 'OPEN') return null;

      await tx.reviewQueue.update({
        where: { id: rq.id },
        data: {
          status: 'RESOLVED',
          resolvedResponses: responses as Prisma.InputJsonValue,
          resolvedBy,
          resolvedAt: new Date(),
        },
      });

      await tx.answerSheet.update({
        where: { id: rq.sheetId },
        data: {
          rawResponses: responses as Prisma.InputJsonValue,
          status: 'PENDING',
          updatedAt: new Date(),
        },
      });

      return rq;
    });

    if (!resolved) return res.status(404).json({ error: 'Review item not found or already resolved' });

    await enqueueJob(scoringQueue, 'score-sheet', {
      sheetId: resolved.sheetId,
      candidateId: resolved.candidateId,
      shiftId: resolved.shiftId,
    });

    res.json({ ok: true, sheetId: resolved.sheetId });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ==================== ANSWER KEYS & RE-SCORING (Scenario 10) ====================
/** Every key version per shift, newest first, with the active one marked. */
app.get('/answer-keys', requireRole(...STAFF_ROLES), async (_req, res) => {
  const keys = await prisma.answerKey.findMany({ orderBy: [{ shiftId: 'asc' }, { version: 'desc' }] });
  res.json({ keys });
});

app.post('/answer-keys', requireRole('admin', 'controller', 'internal'), async (req, res) => {
  const { shiftId, version, keyType, answers } = req.body as {
    shiftId: string;
    version: number;
    keyType: 'PROVISIONAL' | 'REVISED';
    answers: Record<string, string[]>;
  };

  try {
    const stamp = new Date();
    const sheetsToScore = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SCORING_PIPELINE_LOCK})`;
      await tx.answerKey.updateMany({ where: { shiftId }, data: { isActive: false } });
      await tx.answerKey.upsert({
        where: { shiftId_version: { shiftId, version } },
        update: { answers: answers as Prisma.InputJsonValue, isActive: true },
        create: {
          id: randomUUID(),
          shiftId,
          version,
          keyType,
          answers: answers as Prisma.InputJsonValue,
          isActive: true,
        },
      });

      // Every scored sheet of this shift is now stale. Putting it back to
      // PENDING in the same transaction means the publication gate is closed
      // until the re-score has actually happened, not just been enqueued.
      await tx.answerSheet.updateMany({
        where: { shiftId, status: 'SCORED' },
        data: { status: 'PENDING', updatedAt: stamp },
      });

      return tx.answerSheet.findMany({
        where: { shiftId, status: 'PENDING' },
        select: { id: true, candidateId: true, shiftId: true, updatedAt: true },
      });
    }, BULK_TX);

    for (const s of sheetsToScore) {
      await enqueueJob(
        scoringQueue,
        'score-sheet',
        { sheetId: s.id, candidateId: s.candidateId, shiftId: s.shiftId },
        { jobId: `score-${s.id}-${s.updatedAt.getTime()}` }
      );
    }

    res.status(201).json({ ok: true, shiftId, version, keyType, enqueuedForScoring: sheetsToScore.length });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/scores/stats', async (_req, res) => {
  const sheets = await prisma.answerSheet.groupBy({ by: ['status'], _count: { _all: true } });
  const scoredCount = await prisma.score.count();
  res.json({
    sheets: sheets.map((s) => ({ status: s.status, count: s._count._all })),
    scoredCount,
  });
});

// ==================== NORMALISATION ====================
app.post('/normalisation/run', requireRole(...OPS_ROLES), async (req, res) => {
  // injectShiftOffset is a fault-injection switch for Scenario 14: it adds an
  // error to one shift's normalised marks, the kind of mistake found after
  // publication. It is recorded on the run, so the wrong revision stays
  // explainable. A normal run leaves it out and applies the brief's formula.
  const { reason = 'Standard normalisation', injectShiftOffset = {} } = (req.body || {}) as {
    reason?: string;
    injectShiftOffset?: Record<string, number>;
  };

  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SCORING_PIPELINE_LOCK})`;
      // Shift statistics over a partial set of sheets would be wrong for
      // everyone, so normalisation waits for review and re-scoring to finish.
      const unfinished = await tx.answerSheet.count({ where: { status: { in: ['PENDING', 'NEEDS_REVIEW'] } } });
      if (unfinished > 0) {
        return { blocked: true as const, unfinished };
      }
      const scores = await tx.score.findMany({
        select: { id: true, candidateId: true, shiftId: true, rawMarks: true },
      });
      if (scores.length === 0) return null;

      const byShift = new Map<string, number[]>();
      const allMarks: number[] = [];
      for (const row of scores) {
        if (!byShift.has(row.shiftId)) byShift.set(row.shiftId, []);
        byShift.get(row.shiftId)!.push(row.rawMarks);
        allMarks.push(row.rawMarks);
      }

      const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
      const std = (arr: number[], m: number) =>
        Math.sqrt(arr.reduce((acc, v) => acc + (v - m) ** 2, 0) / arr.length);

      const overallMean = mean(allMarks);
      const overallStd = std(allMarks, overallMean);

      const shiftStats: Record<string, { mean: number; std: number; count: number; injectedOffset?: number }> = {};
      for (const [shiftId, marks] of byShift.entries()) {
        const m = mean(marks);
        shiftStats[shiftId] = { mean: m, std: std(marks, m), count: marks.length };
        if (injectShiftOffset[shiftId]) shiftStats[shiftId].injectedOffset = injectShiftOffset[shiftId];
      }

      const maxVer = await tx.normalisationRun.aggregate({ _max: { version: true } });
      const nextVersion = (maxVer._max.version || 0) + 1;

      await tx.normalisationRun.create({
        data: {
          id: randomUUID(),
          version: nextVersion,
          shiftStats: shiftStats as Prisma.InputJsonValue,
          overallMean,
          overallStd,
          reason,
        },
      });

      for (const row of scores) {
        const st = shiftStats[row.shiftId];
        let norm = overallMean;
        if (st.std > 0 && overallStd > 0) {
          norm = ((row.rawMarks - st.mean) / st.std) * overallStd + overallMean;
        } else if (st.std === 0) {
          norm = overallMean + (row.rawMarks - st.mean);
        }
        norm += injectShiftOffset[row.shiftId] || 0;
        const rounded = Math.round(norm * 100) / 100;
        await tx.score.update({
          where: { id: row.id },
          data: { normalisationVersion: nextVersion, normalisedMarks: rounded, updatedAt: new Date() },
        });
      }

      return { normalisationVersion: nextVersion, overallMean, overallStd, shiftStats };
    }, BULK_TX);

    if (!result) return res.status(400).json({ error: 'No scores available to normalise' });
    if ('blocked' in result) {
      return res.status(409).json({
        error: 'Normalisation blocked: sheets are still pending scoring or human review',
        remainingCount: result.unfinished,
      });
    }
    res.json({ ok: true, ...result });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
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
  tx: Prisma.TransactionClient,
  revisionNumber: number,
  reason: string,
  publishAt: Date,
  normalisationVersion: number
) {
  const scores = await tx.score.findMany();
  const cands = await tx.candidateInfo.findMany({
    where: { candidateId: { in: scores.map((s) => s.candidateId) } },
  });
  const candMap = new Map(cands.map((c) => [c.candidateId, c]));

  const ranked = scores
    .map((s) => {
      const ci = candMap.get(s.candidateId);
      return {
        candidateId: s.candidateId,
        rollNumber: ci?.rollNumber || s.candidateId,
        name: ci?.name || 'Candidate',
        dob: ci?.dob || new Date('1995-01-01'),
        shiftId: s.shiftId,
        rawMarks: s.rawMarks,
        normalisedMarks: s.normalisedMarks ?? 0,
        wrongCount: s.wrongCount,
        answerKeyVersion: s.answerKeyVersion,
        normalisationVersion: s.normalisationVersion,
        scoreTrace: s.scoreTrace as Record<string, unknown>,
      };
    })
    .sort(
      (a, b) =>
        b.normalisedMarks - a.normalisedMarks ||
        a.wrongCount - b.wrongCount ||
        a.dob.getTime() - b.dob.getTime() ||
        a.candidateId.localeCompare(b.candidateId)
    );

  const selectionCutoff = Math.max(1, Math.ceil(ranked.length * 0.5));
  const snapshot: Array<Record<string, unknown>> = [];
  const deptSelections = new Map<string, Array<{ candidateId: string; rank: number; postName: string }>>();

  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    const rank = i + 1;
    const isSelected = rank <= selectionCutoff;
    const dept = isSelected ? DEPARTMENTS[i % DEPARTMENTS.length] : null;
    const selectionStatus = isSelected ? 'SELECTED' : 'WAITLISTED';

    await tx.meritList.create({
      data: {
        id: randomUUID(),
        revisionNumber,
        candidateId: r.candidateId,
        rank,
        normalisedMarks: r.normalisedMarks,
        wrongCount: r.wrongCount,
        dob: r.dob,
        departmentId: dept?.id || null,
        postName: dept?.post || null,
        status: selectionStatus,
      },
    });

    const rowData = {
      candidateId: r.candidateId,
      rollNumber: r.rollNumber,
      candidateName: r.name,
      shiftId: r.shiftId,
      rawMarks: r.rawMarks,
      normalisedMarks: r.normalisedMarks,
      rank,
      wrongCount: r.wrongCount,
      answerKeyVersion: r.answerKeyVersion,
      normalisationVersion: r.normalisationVersion,
      scoreTrace: r.scoreTrace,
      departmentId: dept?.id || null,
      postName: dept?.post || null,
      selectionStatus,
      dob: r.dob.toISOString().slice(0, 10),
    };
    snapshot.push(rowData);

    if (dept) {
      if (!deptSelections.has(dept.id)) deptSelections.set(dept.id, []);
      deptSelections.get(dept.id)!.push({ candidateId: r.candidateId, rank, postName: dept.post });
    }

    await insertOutboxEvent(
      tx,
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

  await tx.meritHistory.create({
    data: {
      id: randomUUID(),
      revisionNumber,
      snapshot: snapshot as Prisma.InputJsonValue,
      reason,
    },
  });

  for (const [deptId, selected] of deptSelections.entries()) {
    await insertOutboxEvent(tx, 'scoring_svc', SERVICE_NAME, 'DepartmentSelectionUpdated', {
      departmentId: deptId,
      revisionNumber,
      reason,
      publishAt: publishAt.toISOString(),
      selectedCandidates: selected,
    });
  }

  return { totalRanked: ranked.length, selectedCount: selectionCutoff, normalisationVersion };
}

app.post('/results/publish', requireRole('controller', 'internal'), async (req, res) => {
  const { publishAt, reason = 'Official final result publication' } = (req.body || {}) as {
    publishAt?: string;
    reason?: string;
  };

  try {
    const targetPublishAt = publishAt ? new Date(publishAt) : await getVirtualNow();

    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SCORING_PIPELINE_LOCK})`;

      // Invariant 6, check 1: nothing is waiting to be scored or reviewed.
      const remainingCount = await tx.answerSheet.count({
        where: { status: { in: ['PENDING', 'NEEDS_REVIEW'] } },
      });
      if (remainingCount > 0) {
        return { blocked: 409 as const, error: 'Publication blocked: unscored or human-review sheets remain', remainingCount };
      }

      // Check 2: every shift that has scores has a final (not provisional) key.
      const scoredShifts = await tx.score.findMany({ distinct: ['shiftId'], select: { shiftId: true } });
      const activeKeys = await tx.answerKey.findMany({ where: { isActive: true } });
      const activeByShift = new Map(activeKeys.map((k) => [k.shiftId, k]));
      const notFinal = scoredShifts
        .map((s) => s.shiftId)
        .filter((id) => !FINAL_KEY_TYPES.includes(activeByShift.get(id)?.keyType || ''));
      if (notFinal.length > 0) {
        return {
          blocked: 409 as const,
          error: `Publication blocked: no final answer key for shift(s) ${notFinal.join(', ')}`,
        };
      }

      // Check 3: every score was produced by the active key of its shift.
      // (A revised key applied to two shifts but not the third is exactly this.)
      const [{ stale }] = await tx.$queryRaw<Array<{ stale: bigint }>>`
        SELECT count(*)::bigint AS stale
        FROM scoring_svc.scores s
        JOIN scoring_svc.answer_keys k ON k.shift_id = s.shift_id AND k.is_active
        WHERE s.answer_key_version <> k.version`;
      if (Number(stale) > 0) {
        return {
          blocked: 409 as const,
          error: 'Publication blocked: some scores were not computed with the active answer key',
          remainingCount: Number(stale),
        };
      }

      // Check 4: normalisation ran after the last re-score and covers every score.
      const normAgg = await tx.normalisationRun.aggregate({ _max: { version: true } });
      const normVer = normAgg._max.version || 0;
      if (normVer === 0) {
        return { blocked: 409 as const, error: 'Publication blocked: normalisation has not been run' };
      }
      const unnormalised = await tx.score.count({ where: { normalisationVersion: { not: normVer } } });
      if (unnormalised > 0) {
        return {
          blocked: 409 as const,
          error: `Publication blocked: ${unnormalised} score(s) are not normalised with the latest run (v${normVer})`,
          remainingCount: unnormalised,
        };
      }

      const revAgg = await tx.publicationState.aggregate({ _max: { revisionNumber: true } });
      const nextRevision = (revAgg._max.revisionNumber || 0) + 1;

      await tx.publicationState.create({
        data: {
          id: randomUUID(),
          revisionNumber: nextRevision,
          status: 'PUBLISHED',
          publishAt: targetPublishAt,
          publishedAt: new Date(),
          reason,
          normalisationVersion: normVer,
        },
      });

      const summary = await computeAndPersistMerit(tx, nextRevision, reason, targetPublishAt, normVer);
      return { blocked: null, revisionNumber: nextRevision, publishAt: targetPublishAt.toISOString(), ...summary };
    }, BULK_TX);

    if (outcome.blocked) {
      return res.status(outcome.blocked).json({ error: outcome.error, remainingCount: outcome.remainingCount });
    }
    res.json({ ok: true, ...outcome });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/merit', requireRole(...STAFF_ROLES), async (req, res) => {
  const rev = req.query.revision ? Number(req.query.revision) : null;
  let targetRev = rev;
  if (!targetRev) {
    const agg = await prisma.meritList.aggregate({ _max: { revisionNumber: true } });
    targetRev = agg._max.revisionNumber || 0;
  }
  const meritList = await prisma.meritList.findMany({
    where: { revisionNumber: targetRev },
    orderBy: { rank: 'asc' },
  });
  res.json({ meritList });
});

// Scenario 18: Rebuild merit list from system's own history
app.post('/merit/rebuild', requireRole(...OPS_ROLES), async (_req, res) => {
  try {
    const restoredRows = await prisma.$transaction(async (tx) => {
      await tx.meritList.deleteMany();
      const hist = await tx.meritHistory.findMany({ orderBy: { revisionNumber: 'asc' } });

      let restored = 0;
      for (const h of hist) {
        const snapshot = h.snapshot as Array<{
          candidateId: string;
          rank: number;
          normalisedMarks: number;
          wrongCount: number;
          dob: string;
          departmentId: string | null;
          postName: string | null;
          selectionStatus: string;
        }>;
        for (const item of snapshot) {
          await tx.meritList.create({
            data: {
              id: randomUUID(),
              revisionNumber: h.revisionNumber,
              candidateId: item.candidateId,
              rank: item.rank,
              normalisedMarks: item.normalisedMarks,
              wrongCount: item.wrongCount,
              dob: new Date(item.dob),
              departmentId: item.departmentId,
              postName: item.postName,
              status: item.selectionStatus,
            },
          });
          restored++;
        }
      }
      return restored;
    });
    res.json({ ok: true, restoredRows });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('scoring_svc', envelope.eventId, SERVICE_NAME, async (tx) => {
    if (envelope.eventType === 'CandidateRegistered') {
      const p = envelope.payload as { candidateId: string; rollNumber: string; name: string; dob: string };
      await tx.candidateInfo.createMany({
        data: [{ candidateId: p.candidateId, rollNumber: p.rollNumber, name: p.name, dob: new Date(p.dob) }],
        skipDuplicates: true,
      });
    } else if (envelope.eventType === 'CandidateAllocated' || envelope.eventType === 'CentreCancelledReallocated') {
      const p = envelope.payload as { candidateId: string; shiftId?: string; newShiftId?: string };
      const shiftId = p.newShiftId ?? p.shiftId;
      if (!shiftId) return;
      await tx.candidateShift.upsert({
        where: { candidateId: p.candidateId },
        update: { shiftId, updatedAt: new Date() },
        create: { candidateId: p.candidateId, shiftId },
      });
      await flagWrongShiftSheets(tx, p.candidateId, shiftId);
    }
  });
}

/**
 * Invariant 4: a candidate sits one shift, so only a sheet for that shift is
 * scored. A sheet for any other shift (a mis-keyed upload, or a seat that was
 * moved after scanning) is kept but flagged WRONG_SHIFT, its score removed so
 * it cannot reach normalisation or the merit list, and any review withdrawn.
 */
async function flagWrongShiftSheets(tx: Prisma.TransactionClient, candidateId: string, shiftId: string) {
  const wrong = await tx.answerSheet.findMany({
    where: { candidateId, shiftId: { not: shiftId }, status: { notIn: ['CORRUPT', 'FLAGGED_ABSENT', 'WRONG_SHIFT'] } },
    select: { id: true },
  });
  if (wrong.length === 0) return;
  const ids = wrong.map((w) => w.id);
  await tx.answerSheet.updateMany({
    where: { id: { in: ids } },
    data: { status: 'WRONG_SHIFT', flagReason: 'NOT_ALLOCATED_TO_SHIFT', updatedAt: new Date() },
  });
  await tx.score.deleteMany({ where: { sheetId: { in: ids } } });
  await tx.reviewQueue.updateMany({ where: { sheetId: { in: ids }, status: 'OPEN' }, data: { status: 'WITHDRAWN' } });
  logger.warn('Sheets for a shift the candidate is not allocated to were flagged', { candidateId, sheets: ids });
}

const STUCK_SHEET_MS = 2 * 60_000;

/**
 * Invariant 4: a sheet row that is PENDING but whose job was never enqueued
 * (crash between insert and enqueue, or a job lost from Redis) would never be
 * scored. Re-ingest PENDING sheets that have not moved for a while. The job id
 * is derived from the row's updatedAt, so repeated sweeps of the same stuck
 * row collapse into one job, and scoring itself is idempotent.
 */
async function sweepStuckSheets(batch = 1000): Promise<number> {
  const stuck = await prisma.answerSheet.findMany({
    where: { status: 'PENDING', updatedAt: { lt: new Date(Date.now() - STUCK_SHEET_MS) } },
    select: { id: true, candidateId: true, shiftId: true, s3Key: true, updatedAt: true },
    orderBy: { updatedAt: 'asc' },
    take: batch,
  });
  for (const sheet of stuck) {
    let flags: { isCorrupt?: boolean; isUnreadable?: boolean } = {};
    try {
      flags = JSON.parse((await getObjectBuffer(sheet.s3Key)).toString('utf-8'));
    } catch {
      flags = { isCorrupt: true };
    }
    await enqueueJob(
      scanIngestQueue,
      'ingest-sheet',
      {
        sheetId: sheet.id,
        candidateId: sheet.candidateId,
        shiftId: sheet.shiftId,
        isCorrupt: Boolean(flags.isCorrupt),
        isUnreadable: Boolean(flags.isUnreadable),
      },
      { jobId: `ingest-sweep-${sheet.id}-${sheet.updatedAt.getTime()}` }
    );
  }
  if (stuck.length > 0) logger.warn('Re-ingested stuck PENDING sheets', { count: stuck.length });
  return stuck.length;
}

app.post('/scans/sweep', requireRole(...OPS_ROLES), async (_req, res) => {
  res.json({ ok: true, reingested: await sweepStuckSheets() });
});

async function start() {
  await ensureBucket().catch((e) => logger.warn('Bucket init deferred', { error: String(e) }));
  startOutboxRelay('scoring_svc', SERVICE_NAME);
  setInterval(() => {
    sweepStuckSheets().catch((err) => logger.error('Sheet sweeper failed', { error: String(err) }));
  }, 30_000);
  startStreamConsumer({
    groupName: 'scoring-svc-group',
    consumerName: `scoring-${process.pid}`,
    serviceName: SERVICE_NAME,
    shouldHandle: (t) => ['CandidateRegistered', 'CandidateAllocated', 'CentreCancelledReallocated'].includes(t),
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
