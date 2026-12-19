import { randomUUID } from 'node:crypto';
import {
  createLogger,
  createManagedWorker,
  getPrisma,
  Prisma,
  insertOutboxEvent,
  createQueue,
  enqueueJob,
  QUEUES,
} from '@parikshahub/shared';
import { scoreSheetResponses } from './scoring-math.js';

const SERVICE_NAME = 'scoring-worker';
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();
const scoringQueue = createQueue(QUEUES.SCORING);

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

      const outcome = await prisma.$transaction(async (tx) => {
        if (isCorrupt) {
          await tx.answerSheet.update({
            where: { id: sheetId },
            data: { status: 'CORRUPT', flagReason: 'CORRUPT_IMAGE', updatedAt: new Date() },
          });
          await insertOutboxEvent(tx, 'scoring_svc', SERVICE_NAME, 'CorruptSheetDetected', {
            sheetId,
            candidateId,
            shiftId,
            reason: 'Corrupt image header/checksum',
          });
          return { status: 'CORRUPT' as const };
        }

        // Invariant 4: only the shift the candidate is allocated to is scored.
        const allocated = await tx.candidateShift.findUnique({ where: { candidateId } });
        if (allocated && allocated.shiftId !== shiftId) {
          await tx.answerSheet.update({
            where: { id: sheetId },
            data: { status: 'WRONG_SHIFT', flagReason: 'NOT_ALLOCATED_TO_SHIFT', updatedAt: new Date() },
          });
          return { status: 'WRONG_SHIFT' as const };
        }

        const att = await tx.attendance.findUnique({
          where: { candidateId_shiftId: { candidateId, shiftId } },
        });
        if (att && att.status === 'ABSENT') {
          await tx.answerSheet.update({
            where: { id: sheetId },
            data: { status: 'FLAGGED_ABSENT', flagReason: 'CANDIDATE_MARKED_ABSENT', updatedAt: new Date() },
          });
          return { status: 'FLAGGED_ABSENT' as const };
        }

        // A sheet a person already read (review RESOLVED) is scored from their
        // responses; re-ingesting it must not send it back to the review queue.
        const resolvedReview = isUnreadable
          ? await tx.reviewQueue.findFirst({ where: { sheetId, status: 'RESOLVED' } })
          : null;

        if (isUnreadable && !resolvedReview) {
          const sheet = await tx.answerSheet.findUnique({ where: { id: sheetId } });
          await tx.answerSheet.update({
            where: { id: sheetId },
            data: { status: 'NEEDS_REVIEW', flagReason: 'UNREADABLE_OMR', updatedAt: new Date() },
          });
          await tx.reviewQueue.createMany({
            data: [
              {
                id: randomUUID(),
                sheetId,
                candidateId,
                shiftId,
                s3Key: sheet?.s3Key || '',
                reason: 'Machine OMR confidence below threshold',
              },
            ],
            skipDuplicates: true,
          });
          return { status: 'NEEDS_REVIEW' as const };
        }

        const current = await tx.answerSheet.findUnique({ where: { id: sheetId }, select: { updatedAt: true } });
        return { status: 'QUEUED_FOR_SCORING' as const, stamp: current?.updatedAt.getTime() ?? Date.now() };
      });

      if (outcome.status === 'QUEUED_FOR_SCORING') {
        // Keyed on the sheet's updatedAt so a re-score after a key change is a
        // new job, while duplicate ingests of the same state collapse to one.
        await enqueueJob(
          scoringQueue,
          'score-sheet',
          { sheetId, candidateId, shiftId },
          { jobId: `score-${sheetId}-${outcome.stamp}` }
        );
      }

      return outcome;
    },
    { concurrency: 10, stalledInterval: 2000 }
  );

  // 2. Scoring Worker (idempotent, crash-safe, records score trace)
  createManagedWorker<{ sheetId: string; candidateId: string; shiftId: string }>(
    QUEUES.SCORING,
    SERVICE_NAME,
    async (job) => {
      const { sheetId, candidateId, shiftId } = job.data;

      return prisma.$transaction(async (tx) => {
        const sheet = await tx.answerSheet.findUnique({ where: { id: sheetId } });
        if (!sheet) return { skipped: true };
        if (['FLAGGED_ABSENT', 'CORRUPT', 'NEEDS_REVIEW', 'WRONG_SHIFT'].includes(sheet.status)) {
          return { skipped: true, reason: sheet.status };
        }

        // Always the key that is active *now*, never one named in the job: a
        // retried or late job from before a key revision must not overwrite
        // marks computed with the newer key.
        const key = await tx.answerKey.findFirst({ where: { shiftId, isActive: true }, orderBy: { version: 'desc' } });

        if (!key) return { skipped: true, reason: 'NO_ANSWER_KEY' };

        const calc = scoreSheetResponses(
          (sheet.rawResponses as Record<string, string>) || {},
          key.answers as Record<string, string[]>
        );

        const prevScore = await tx.score.findUnique({
          where: { candidateId_shiftId: { candidateId, shiftId } },
        });

        const trace: Record<string, unknown> = {
          answerKeyVersion: key.version,
          sheetId,
          rawMarks: calc.rawMarks,
          correctCount: calc.correctCount,
          wrongCount: calc.wrongCount,
          blankCount: calc.blankCount,
        };
        const marksChanged =
          !prevScore || prevScore.answerKeyVersion !== key.version || prevScore.rawMarks !== calc.rawMarks;
        if (prevScore && prevScore.answerKeyVersion !== key.version) {
          trace.previousRawMarks = prevScore.rawMarks;
          trace.previousKeyVersion = prevScore.answerKeyVersion;
          trace.delta = Math.round((calc.rawMarks - prevScore.rawMarks) * 100) / 100;
        }

        await tx.score.upsert({
          where: { candidateId_shiftId: { candidateId, shiftId } },
          update: {
            answerKeyVersion: key.version,
            rawMarks: calc.rawMarks,
            correctCount: calc.correctCount,
            wrongCount: calc.wrongCount,
            blankCount: calc.blankCount,
            scoreTrace: trace as Prisma.InputJsonValue,
            // New raw marks invalidate the old normalised marks; the
            // publication gate refuses to publish until normalisation reruns.
            ...(marksChanged ? { normalisationVersion: 0, normalisedMarks: null } : {}),
            updatedAt: new Date(),
          },
          create: {
            id: randomUUID(),
            candidateId,
            shiftId,
            sheetId,
            answerKeyVersion: key.version,
            rawMarks: calc.rawMarks,
            correctCount: calc.correctCount,
            wrongCount: calc.wrongCount,
            blankCount: calc.blankCount,
            scoreTrace: trace as Prisma.InputJsonValue,
          },
        });

        await tx.answerSheet.update({
          where: { id: sheetId },
          data: { status: 'SCORED', updatedAt: new Date() },
        });

        return { ok: true, candidateId, rawMarks: calc.rawMarks, keyVersion: key.version };
      });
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
