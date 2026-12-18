import { randomUUID } from 'node:crypto';
import {
  createLogger,
  createManagedWorker,
  getPgPool,
  insertOutboxEvent,
  createQueue,
  enqueueJob,
  QUEUES,
} from '@parikshahub/shared';

const SERVICE_NAME = 'scoring-worker';
const logger = createLogger(SERVICE_NAME);
const pool = getPgPool();
const scoringQueue = createQueue(QUEUES.SCORING);

export function scoreSheetResponses(
  responses: Record<string, string>,
  answerKey: Record<string, string[]>
) {
  let rawMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;

  for (const [qNo, accepted] of Object.entries(answerKey)) {
    if (accepted.includes('DROPPED')) {
      rawMarks += 1;
      correctCount += 1;
      continue;
    }
    const resp = responses[qNo];
    if (!resp || resp === '') {
      blankCount += 1;
    } else if (accepted.includes(resp)) {
      rawMarks += 1;
      correctCount += 1;
    } else {
      rawMarks -= 0.25;
      wrongCount += 1;
    }
  }

  return { rawMarks, correctCount, wrongCount, blankCount };
}

async function start() {
  // 1. Scan Ingestion Worker (handles corrupt poison-pill & unreadable sheets + absent checks)
  createManagedWorker<{
    sheetId: string;
    candidateId: string;
    shiftId: string;
    isCorrupt?: boolean;
    isUnreadable?: boolean;
  }>(
    QUEUES.SCAN_INGEST,
    SERVICE_NAME,
    async (job) => {
      const { sheetId, candidateId, shiftId, isCorrupt, isUnreadable } = job.data;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        if (isCorrupt) {
          await client.query(
            `UPDATE scoring_svc.answer_sheets SET status = 'CORRUPT', flag_reason = 'CORRUPT_IMAGE', updated_at = NOW() WHERE id = $1`,
            [sheetId]
          );
          await insertOutboxEvent(client, 'scoring_svc', SERVICE_NAME, 'CorruptSheetDetected', {
            sheetId,
            candidateId,
            shiftId,
            reason: 'Corrupt image header/checksum',
          });
          await client.query('COMMIT');
          // Poison pill handled cleanly without blocking queue behind it (Scenario 16)
          return { status: 'CORRUPT' };
        }

        const attRes = await client.query<{ status: string }>(
          `SELECT status FROM scoring_svc.attendance WHERE candidate_id = $1 AND shift_id = $2`,
          [candidateId, shiftId]
        );
        if ((attRes.rowCount ?? 0) > 0 && attRes.rows[0].status === 'ABSENT') {
          await client.query(
            `UPDATE scoring_svc.answer_sheets SET status = 'FLAGGED_ABSENT', flag_reason = 'CANDIDATE_MARKED_ABSENT', updated_at = NOW() WHERE id = $1`,
            [sheetId]
          );
          await client.query('COMMIT');
          return { status: 'FLAGGED_ABSENT' };
        }

        if (isUnreadable) {
          const sheetRes = await client.query<{ s3_key: string }>(
            `SELECT s3_key FROM scoring_svc.answer_sheets WHERE id = $1`,
            [sheetId]
          );
          await client.query(
            `UPDATE scoring_svc.answer_sheets SET status = 'NEEDS_REVIEW', flag_reason = 'UNREADABLE_OMR', updated_at = NOW() WHERE id = $1`,
            [sheetId]
          );
          await client.query(
            `INSERT INTO scoring_svc.review_queue (id, sheet_id, candidate_id, shift_id, s3_key, reason)
             VALUES ($1, $2, $3, $4, $5, 'Machine OMR confidence below threshold')
             ON CONFLICT (sheet_id) DO NOTHING`,
            [randomUUID(), sheetId, candidateId, shiftId, sheetRes.rows[0]?.s3_key || '']
          );
          await client.query('COMMIT');
          return { status: 'NEEDS_REVIEW' };
        }

        await client.query('COMMIT');
        await enqueueJob(
          scoringQueue,
          'score-sheet',
          { sheetId, candidateId, shiftId },
          { jobId: `score-initial-${sheetId}` }
        );
        return { status: 'QUEUED_FOR_SCORING' };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    { concurrency: 10, stalledInterval: 2000 }
  );

  // 2. Scoring Worker (idempotent, crash-safe, records score trace)
  createManagedWorker<{ sheetId: string; candidateId: string; shiftId: string; answerKeyVersion?: number }>(
    QUEUES.SCORING,
    SERVICE_NAME,
    async (job) => {
      const { sheetId, candidateId, shiftId, answerKeyVersion } = job.data;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const sheetRes = await client.query<{
          id: string;
          status: string;
          raw_responses: Record<string, string>;
        }>(`SELECT id, status, raw_responses FROM scoring_svc.answer_sheets WHERE id = $1 FOR UPDATE`, [sheetId]);

        if (sheetRes.rowCount === 0) {
          await client.query('COMMIT');
          return { skipped: true };
        }
        const sheet = sheetRes.rows[0];
        if (sheet.status === 'FLAGGED_ABSENT' || sheet.status === 'CORRUPT' || sheet.status === 'NEEDS_REVIEW') {
          await client.query('COMMIT');
          return { skipped: true, reason: sheet.status };
        }

        const keyRes = answerKeyVersion
          ? await client.query<{ version: number; answers: Record<string, string[]> }>(
              `SELECT version, answers FROM scoring_svc.answer_keys WHERE shift_id = $1 AND version = $2`,
              [shiftId, answerKeyVersion]
            )
          : await client.query<{ version: number; answers: Record<string, string[]> }>(
              `SELECT version, answers FROM scoring_svc.answer_keys WHERE shift_id = $1 AND is_active = TRUE ORDER BY version DESC LIMIT 1`,
              [shiftId]
            );

        if (keyRes.rowCount === 0) {
          await client.query('COMMIT');
          return { skipped: true, reason: 'NO_ANSWER_KEY' };
        }

        const key = keyRes.rows[0];
        const calc = scoreSheetResponses(sheet.raw_responses || {}, key.answers);

        const prevScoreRes = await client.query<{ raw_marks: number; answer_key_version: number }>(
          `SELECT raw_marks, answer_key_version FROM scoring_svc.scores WHERE candidate_id = $1 AND shift_id = $2`,
          [candidateId, shiftId]
        );

        const trace: Record<string, unknown> = {
          answerKeyVersion: key.version,
          sheetId,
          rawMarks: calc.rawMarks,
          correctCount: calc.correctCount,
          wrongCount: calc.wrongCount,
          blankCount: calc.blankCount,
        };
        if ((prevScoreRes.rowCount ?? 0) > 0 && prevScoreRes.rows[0].answer_key_version !== key.version) {
          trace.previousRawMarks = prevScoreRes.rows[0].raw_marks;
          trace.previousKeyVersion = prevScoreRes.rows[0].answer_key_version;
          trace.delta = Math.round((calc.rawMarks - prevScoreRes.rows[0].raw_marks) * 100) / 100;
        }

        await client.query(
          `INSERT INTO scoring_svc.scores (
             id, candidate_id, shift_id, sheet_id, answer_key_version,
             raw_marks, correct_count, wrong_count, blank_count, score_trace
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (candidate_id, shift_id) DO UPDATE SET
             answer_key_version = EXCLUDED.answer_key_version,
             raw_marks = EXCLUDED.raw_marks,
             correct_count = EXCLUDED.correct_count,
             wrong_count = EXCLUDED.wrong_count,
             blank_count = EXCLUDED.blank_count,
             score_trace = EXCLUDED.score_trace,
             updated_at = NOW()`,
          [
            randomUUID(),
            candidateId,
            shiftId,
            sheetId,
            key.version,
            calc.rawMarks,
            calc.correctCount,
            calc.wrongCount,
            calc.blankCount,
            JSON.stringify(trace),
          ]
        );

        await client.query(`UPDATE scoring_svc.answer_sheets SET status = 'SCORED', updated_at = NOW() WHERE id = $1`, [
          sheetId,
        ]);

        await client.query('COMMIT');
        return { ok: true, candidateId, rawMarks: calc.rawMarks, keyVersion: key.version };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    { concurrency: 10, stalledInterval: 2000 }
  );

  logger.info(`${SERVICE_NAME} started (scan-ingest + scoring workers)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err) => {
    logger.error('Failed to start scoring-worker', { error: String(err) });
    process.exit(1);
  });
}
