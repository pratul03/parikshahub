import {
  createLogger,
  createManagedWorker,
  getPrisma,
  insertOutboxEvent,
  putObject,
  ensureBucket,
  QUEUES,
} from '@parikshahub/shared';

const SERVICE_NAME = 'admit-card-worker';
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();

async function start() {
  await ensureBucket().catch((e) => logger.warn('Bucket init deferred', { error: String(e) }));

  createManagedWorker<{ candidateId: string; version: number; priorityReason?: string }>(
    QUEUES.ADMIT_CARD,
    SERVICE_NAME,
    async (job) => {
      const { candidateId, version, priorityReason } = job.data;

      return prisma.$transaction(async (tx) => {
        const card = await tx.admitCard.findUnique({
          where: { candidateId_version: { candidateId, version } },
        });
        const cand = await tx.eligibleCandidate.findUnique({
          where: { candidateId },
        });

        if (!card || !cand || card.status === 'INVALIDATED' || card.status === 'VALID') {
          return { skipped: true };
        }

        const pdfKey = `admit-cards/${candidateId}-v${version}.pdf`;
        const pdfContent = [
          `%PDF-1.4 ParikshaHub Admit Card`,
          `Candidate: ${cand.name} (${cand.rollNumber})`,
          `Centre: ${card.centreId} | Shift: ${card.shiftId} | Seat: ${card.seatNumber}`,
          `Photo: ${cand.photoKey} (v${card.photoVersion})`,
          `QR Token: ${card.qrToken}`,
          `Version: ${version}`,
        ].join('\n');

        await putObject(pdfKey, pdfContent, 'application/pdf');

        // Invariant 8: a photo update or centre cancellation may have
        // invalidated this card since we read it. Only a card that is still
        // PENDING may become VALID; the row lock taken by this UPDATE orders
        // us against the invalidating transaction. If we lost, the PDF in S3
        // is an orphan and no AdmitCardGenerated event is announced.
        const claimed = await tx.admitCard.updateMany({
          where: { id: card.id, status: { in: ['PENDING', 'GENERATING'] } },
          data: { status: 'VALID', pdfS3Key: pdfKey, updatedAt: new Date() },
        });
        if (claimed.count === 0) {
          return { skipped: true, reason: 'INVALIDATED_WHILE_GENERATING' };
        }

        await insertOutboxEvent(tx, 'alloc_svc', SERVICE_NAME, 'AdmitCardGenerated', {
          candidateId,
          rollNumber: cand.rollNumber,
          candidateName: cand.name,
          photoKey: cand.photoKey,
          photoVersion: card.photoVersion,
          centreId: card.centreId,
          shiftId: card.shiftId,
          seatNumber: card.seatNumber,
          qrToken: card.qrToken,
          pdfS3Key: pdfKey,
          version,
          priorityReason: priorityReason || null,
        });

        return { ok: true, candidateId, version, pdfKey };
      });
    },
    { concurrency: 10, stalledInterval: 2000 }
  );

  logger.info(`${SERVICE_NAME} started`);
}

start().catch((err) => {
  logger.error('Failed to start admit-card-worker', { error: String(err) });
  process.exit(1);
});
