import PDFDocument from 'pdfkit';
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

function renderAdmitCardPdf(data: {
  name: string;
  rollNumber: string;
  centreId: string;
  shiftId: string;
  seatNumber: number;
  photoKey: string;
  photoVersion: number;
  qrToken: string;
  version: number;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.rect(48, 48, 499, 64).fill('#0f172a');
    doc.fillColor('#ffffff').fontSize(20).text('ParikshaHub — Official Admit Card', 64, 64);
    doc.fontSize(10).fillColor('#cbd5e1').text('Saptagiri State Recruitment Board', 64, 90);

    doc.fillColor('#0f172a').fontSize(12);
    let y = 140;
    const row = (label: string, value: string) => {
      doc.font('Helvetica-Bold').text(label, 64, y, { continued: true }).font('Helvetica').text(`  ${value}`);
      y += 24;
    };

    row('Candidate Name:', data.name);
    row('Roll Number:', data.rollNumber);
    row('Exam Centre:', data.centreId);
    row('Shift:', data.shiftId);
    row('Seat Number:', String(data.seatNumber));
    row('Photo Reference:', `${data.photoKey} (v${data.photoVersion})`);
    row('Admit Card Version:', `v${data.version}`);
    row('QR Verification Token:', data.qrToken);

    doc.moveTo(64, y + 12).lineTo(530, y + 12).stroke('#cbd5e1');
    doc.fontSize(9).fillColor('#475569').text(
      'Verify this admit card QR token via GET /api/read/qr/<token>. Replaced or withdrawn cards immediately show INVALID.',
      64,
      y + 24,
      { width: 460 }
    );

    doc.end();
  });
}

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
        const pdfBuffer = await renderAdmitCardPdf({
          name: cand.name,
          rollNumber: cand.rollNumber,
          centreId: card.centreId,
          shiftId: card.shiftId,
          seatNumber: card.seatNumber,
          photoKey: cand.photoKey,
          photoVersion: card.photoVersion,
          qrToken: card.qrToken,
          version,
        });

        await putObject(pdfKey, pdfBuffer, 'application/pdf');

        // Invariant 8: only a card that is still PENDING may become VALID; the
        // row lock taken by this UPDATE orders us against invalidation.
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
