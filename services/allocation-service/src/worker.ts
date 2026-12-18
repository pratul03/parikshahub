import {
  createLogger,
  createManagedWorker,
  getPgPool,
  insertOutboxEvent,
  putObject,
  ensureBucket,
  QUEUES,
} from '@parikshahub/shared';

const SERVICE_NAME = 'admit-card-worker';
const logger = createLogger(SERVICE_NAME);
const pool = getPgPool();

async function start() {
  await ensureBucket().catch((e) => logger.warn('Bucket init deferred', { error: String(e) }));

  createManagedWorker<{ candidateId: string; version: number; priorityReason?: string }>(
    QUEUES.ADMIT_CARD,
    SERVICE_NAME,
    async (job) => {
      const { candidateId, version, priorityReason } = job.data;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query<{
          id: string;
          qr_token: string;
          photo_version: number;
          centre_id: string;
          shift_id: string;
          seat_number: number;
          status: string;
          roll_number: string;
          name: string;
          photo_key: string;
        }>(
          `SELECT ac.*, ec.roll_number, ec.name, ec.photo_key
           FROM alloc_svc.admit_cards ac
           JOIN alloc_svc.eligible_candidates ec ON ec.candidate_id = ac.candidate_id
           WHERE ac.candidate_id = $1 AND ac.version = $2
           FOR UPDATE OF ac`,
          [candidateId, version]
        );

        if (res.rowCount === 0 || res.rows[0].status === 'INVALIDATED' || res.rows[0].status === 'VALID') {
          await client.query('COMMIT');
          return { skipped: true };
        }

        const card = res.rows[0];
        const pdfKey = `admit-cards/${candidateId}-v${version}.pdf`;
        const pdfContent = [
          `%PDF-1.4 ParikshaHub Admit Card`,
          `Candidate: ${card.name} (${card.roll_number})`,
          `Centre: ${card.centre_id} | Shift: ${card.shift_id} | Seat: ${card.seat_number}`,
          `Photo: ${card.photo_key} (v${card.photo_version})`,
          `QR Token: ${card.qr_token}`,
          `Version: ${version}`,
        ].join('\n');

        await putObject(pdfKey, pdfContent, 'application/pdf');

        await client.query(
          `UPDATE alloc_svc.admit_cards
           SET status = 'VALID', pdf_s3_key = $1, updated_at = NOW()
           WHERE id = $2`,
          [pdfKey, card.id]
        );

        await insertOutboxEvent(client, 'alloc_svc', SERVICE_NAME, 'AdmitCardGenerated', {
          candidateId,
          rollNumber: card.roll_number,
          candidateName: card.name,
          photoKey: card.photo_key,
          photoVersion: card.photo_version,
          centreId: card.centre_id,
          shiftId: card.shift_id,
          seatNumber: card.seat_number,
          qrToken: card.qr_token,
          pdfS3Key: pdfKey,
          version,
          priorityReason: priorityReason || null,
        });

        await client.query('COMMIT');
        return { ok: true, candidateId, version, pdfKey };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    { concurrency: 10, stalledInterval: 2000 }
  );

  logger.info(`${SERVICE_NAME} started`);
}

start().catch((err) => {
  logger.error('Failed to start admit-card-worker', { error: String(err) });
  process.exit(1);
});
