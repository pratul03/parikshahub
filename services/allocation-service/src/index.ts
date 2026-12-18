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
  QUEUES,
  signHmac,
  type EventEnvelope,
} from '@parikshahub/shared';

const SERVICE_NAME = 'allocation-service';
const PORT = Number(process.env.PORT || 4002);
const logger = createLogger(SERVICE_NAME);
const pool = getPgPool();
const admitCardQueue = createQueue(QUEUES.ADMIT_CARD);

const app = express();
app.use(cors());
app.use(express.json());
app.use(correlationMiddleware);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.post('/centres', async (req, res) => {
  const { centres, shifts } = req.body as {
    centres: Array<{ id: string; district: string; name: string; totalSeats: number; groundFloorSeats: number }>;
    shifts: Array<{ id: string; name: string; examDate: string; startTime: string }>;
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of shifts || []) {
      await client.query(
        `INSERT INTO alloc_svc.shifts (id, name, exam_date, start_time)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
        [s.id, s.name, s.examDate, s.startTime]
      );
    }
    const allShifts = await client.query<{ id: string }>(`SELECT id FROM alloc_svc.shifts ORDER BY id ASC`);
    for (const c of centres || []) {
      await client.query(
        `INSERT INTO alloc_svc.centres (id, district, name, total_seats, ground_floor_seats)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET total_seats = EXCLUDED.total_seats, ground_floor_seats = EXCLUDED.ground_floor_seats`,
        [c.id, c.district, c.name, c.totalSeats, c.groundFloorSeats]
      );
      for (const sh of allShifts.rows) {
        await client.query(
          `INSERT INTO alloc_svc.centre_shift_occupancy (centre_id, shift_id, total_capacity, ground_floor_capacity)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (centre_id, shift_id) DO NOTHING`,
          [c.id, sh.id, c.totalSeats, c.groundFloorSeats]
        );
      }
    }
    await client.query('COMMIT');
    res.status(201).json({ ok: true, centresCount: centres?.length || 0 });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.get('/centres', async (_req, res) => {
  const rows = await pool.query(
    `SELECT c.*, COALESCE(json_agg(o.* ORDER BY o.shift_id) FILTER (WHERE o.shift_id IS NOT NULL), '[]') AS occupancy
     FROM alloc_svc.centres c
     LEFT JOIN alloc_svc.centre_shift_occupancy o ON c.id = o.centre_id
     GROUP BY c.id
     ORDER BY c.id ASC`
  );
  res.json({ centres: rows.rows });
});

interface OccupancySlot {
  centre_id: string;
  district: string;
  shift_id: string;
  total_capacity: number;
  ground_floor_capacity: number;
  allocated_total: number;
  allocated_ground_floor: number;
}

async function allocateCandidateDeterministic(
  client: PoolClient,
  candidate: {
    candidate_id: string;
    pref_district_1: string;
    pref_district_2: string;
    pref_district_3: string;
    needs_ground_floor: boolean;
    needs_scribe: boolean;
  },
  slots: OccupancySlot[],
  runId: string
): Promise<{ centreId: string; shiftId: string; seatNumber: number; isGroundFloor: boolean } | null> {
  const prefs = [candidate.pref_district_1, candidate.pref_district_2, candidate.pref_district_3];

  const findSlot = (districtFilter: string | null) => {
    for (const slot of slots) {
      if (districtFilter && slot.district !== districtFilter) continue;
      if (slot.allocated_total >= slot.total_capacity) continue;
      if (candidate.needs_ground_floor) {
        if (slot.allocated_ground_floor >= slot.ground_floor_capacity) continue;
        return slot;
      } else {
        // Prefer centres with remaining non-ground-floor capacity so GF seats are preserved
        const nonGfRemaining = (slot.total_capacity - slot.ground_floor_capacity) - (slot.allocated_total - slot.allocated_ground_floor);
        if (nonGfRemaining > 0) return slot;
      }
    }
    if (!candidate.needs_ground_floor) {
      // Fallback to any remaining seat if non-GF seats are full
      for (const slot of slots) {
        if (districtFilter && slot.district !== districtFilter) continue;
        if (slot.allocated_total < slot.total_capacity) return slot;
      }
    }
    return null;
  };

  let chosen: OccupancySlot | null = null;
  for (const d of prefs) {
    chosen = findSlot(d);
    if (chosen) break;
  }
  if (!chosen) {
    chosen = findSlot(null);
  }
  if (!chosen) return null;

  chosen.allocated_total += 1;
  if (candidate.needs_ground_floor) {
    chosen.allocated_ground_floor += 1;
  }
  const seatNumber = chosen.allocated_total;

  await client.query(
    `UPDATE alloc_svc.centre_shift_occupancy
     SET allocated_total = $1, allocated_ground_floor = $2
     WHERE centre_id = $3 AND shift_id = $4`,
    [chosen.allocated_total, chosen.allocated_ground_floor, chosen.centre_id, chosen.shift_id]
  );

  await client.query(
    `INSERT INTO alloc_svc.allocations (
       id, candidate_id, centre_id, shift_id, seat_number, is_ground_floor, scribe_assigned, allocation_run_id, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE')
     ON CONFLICT (candidate_id) DO UPDATE SET
       centre_id = EXCLUDED.centre_id,
       shift_id = EXCLUDED.shift_id,
       seat_number = EXCLUDED.seat_number,
       is_ground_floor = EXCLUDED.is_ground_floor,
       scribe_assigned = EXCLUDED.scribe_assigned,
       allocation_run_id = EXCLUDED.allocation_run_id,
       status = 'ACTIVE'`,
    [
      randomUUID(),
      candidate.candidate_id,
      chosen.centre_id,
      chosen.shift_id,
      seatNumber,
      candidate.needs_ground_floor,
      candidate.needs_scribe,
      runId,
    ]
  );

  return {
    centreId: chosen.centre_id,
    shiftId: chosen.shift_id,
    seatNumber,
    isGroundFloor: candidate.needs_ground_floor,
  };
}

app.post('/allocations/run', async (req, res) => {
  const { reset = false } = (req.body || {}) as { reset?: boolean };
  const runId = `run-${Date.now()}`;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    // Advisory lock ensures concurrent allocation runs serialize cleanly
    await client.query(`SELECT pg_advisory_xact_lock(400201)`);

    if (reset) {
      await client.query(`DELETE FROM alloc_svc.allocations`);
      await client.query(`UPDATE alloc_svc.centre_shift_occupancy SET allocated_total = 0, allocated_ground_floor = 0`);
    }

    const slotsRes = await client.query<OccupancySlot>(
      `SELECT o.centre_id, c.district, o.shift_id, o.total_capacity, o.ground_floor_capacity, o.allocated_total, o.allocated_ground_floor
       FROM alloc_svc.centre_shift_occupancy o
       JOIN alloc_svc.centres c ON c.id = o.centre_id
       WHERE c.is_cancelled = FALSE
       ORDER BY o.centre_id ASC, o.shift_id ASC
       FOR UPDATE OF o`
    );
    const slots = slotsRes.rows;

    const candidatesRes = await client.query<{
      candidate_id: string;
      roll_number: string;
      name: string;
      photo_key: string;
      photo_version: number;
      pref_district_1: string;
      pref_district_2: string;
      pref_district_3: string;
      needs_ground_floor: boolean;
      needs_scribe: boolean;
    }>(
      `SELECT ec.*
       FROM alloc_svc.eligible_candidates ec
       LEFT JOIN alloc_svc.allocations a ON a.candidate_id = ec.candidate_id AND a.status = 'ACTIVE'
       WHERE ec.is_eligible = TRUE AND a.id IS NULL
       ORDER BY ec.applied_at ASC, ec.candidate_id ASC`
    );

    let allocatedCount = 0;
    let unallocatedCount = 0;

    for (const cand of candidatesRes.rows) {
      const seat = await allocateCandidateDeterministic(client, cand, slots, runId);
      if (!seat) {
        unallocatedCount++;
        continue;
      }
      allocatedCount++;
      // Emit v2 CandidateAllocated event (also compatible with v1 consumers)
      await insertOutboxEvent(
        client,
        'alloc_svc',
        SERVICE_NAME,
        'CandidateAllocated',
        {
          candidateId: cand.candidate_id,
          rollNumber: cand.roll_number,
          name: cand.name,
          photoKey: cand.photo_key,
          photoVersion: cand.photo_version,
          centreId: seat.centreId,
          shiftId: seat.shiftId,
          seatNumber: seat.seatNumber,
          isGroundFloor: seat.isGroundFloor,
          seatType: seat.isGroundFloor ? 'GROUND_FLOOR' : 'REGULAR',
          scribeAssigned: cand.needs_scribe,
          allocationRunId: runId,
        },
        2
      );
    }

    await client.query('COMMIT');
    res.json({ ok: true, runId, allocatedCount, unallocatedCount });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.get('/allocations', async (_req, res) => {
  const rows = await pool.query(`SELECT * FROM alloc_svc.allocations ORDER BY created_at DESC LIMIT 200`);
  res.json({ allocations: rows.rows });
});

app.post('/centres/:id/cancel', async (req, res) => {
  const centreId = req.params.id;
  const runId = `cancel-${centreId}-${Date.now()}`;
  const client = await pool.connect();
  const priorityJobs: Array<{ candidateId: string; version: number }> = [];

  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(400201)`);

    const cRes = await client.query(`SELECT * FROM alloc_svc.centres WHERE id = $1 FOR UPDATE`, [centreId]);
    if (cRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Centre not found' });
    }
    await client.query(`UPDATE alloc_svc.centres SET is_cancelled = TRUE WHERE id = $1`, [centreId]);

    const displaced = await client.query<{
      candidate_id: string;
      shift_id: string;
      is_ground_floor: boolean;
      roll_number: string;
      name: string;
      photo_key: string;
      photo_version: number;
      pref_district_1: string;
      pref_district_2: string;
      pref_district_3: string;
      needs_ground_floor: boolean;
      needs_scribe: boolean;
    }>(
      `SELECT a.candidate_id, a.shift_id, a.is_ground_floor, ec.*
       FROM alloc_svc.allocations a
       JOIN alloc_svc.eligible_candidates ec ON ec.candidate_id = a.candidate_id
       WHERE a.centre_id = $1 AND a.status = 'ACTIVE'
       ORDER BY ec.applied_at ASC, a.candidate_id ASC
       FOR UPDATE OF a`,
      [centreId]
    );

    await client.query(
      `UPDATE alloc_svc.centre_shift_occupancy SET allocated_total = 0, allocated_ground_floor = 0 WHERE centre_id = $1`,
      [centreId]
    );

    const slotsRes = await client.query<OccupancySlot>(
      `SELECT o.centre_id, c.district, o.shift_id, o.total_capacity, o.ground_floor_capacity, o.allocated_total, o.allocated_ground_floor
       FROM alloc_svc.centre_shift_occupancy o
       JOIN alloc_svc.centres c ON c.id = o.centre_id
       WHERE c.is_cancelled = FALSE
       ORDER BY o.centre_id ASC, o.shift_id ASC
       FOR UPDATE OF o`
    );
    const slots = slotsRes.rows;

    let reallocated = 0;
    for (const cand of displaced.rows) {
      // Invalidate old admit card(s)
      const inv = await client.query<{ qr_token: string; version: number }>(
        `UPDATE alloc_svc.admit_cards
         SET status = 'INVALIDATED', invalidation_reason = 'CENTRE_CANCELLED', updated_at = NOW()
         WHERE candidate_id = $1 AND status != 'INVALIDATED'
         RETURNING qr_token, version`,
        [cand.candidate_id]
      );
      for (const oldCard of inv.rows) {
        await insertOutboxEvent(client, 'alloc_svc', SERVICE_NAME, 'AdmitCardInvalidated', {
          candidateId: cand.candidate_id,
          qrToken: oldCard.qr_token,
          version: oldCard.version,
          reason: 'CENTRE_CANCELLED',
        });
      }

      const newSeat = await allocateCandidateDeterministic(client, cand, slots, runId);
      if (!newSeat) continue;
      reallocated++;

      const maxVerRes = await client.query<{ max_v: number }>(
        `SELECT COALESCE(MAX(version), 0) AS max_v FROM alloc_svc.admit_cards WHERE candidate_id = $1`,
        [cand.candidate_id]
      );
      const nextVersion = (maxVerRes.rows[0]?.max_v || 0) + 1;
      const qrToken = `QR-${cand.candidate_id}-v${nextVersion}-${signHmac(`${cand.candidate_id}:${nextVersion}`).slice(0, 12)}`;

      await client.query(
        `INSERT INTO alloc_svc.admit_cards (
           id, candidate_id, version, qr_token, photo_version, centre_id, shift_id, seat_number, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')`,
        [
          randomUUID(),
          cand.candidate_id,
          nextVersion,
          qrToken,
          cand.photo_version,
          newSeat.centreId,
          newSeat.shiftId,
          newSeat.seatNumber,
        ]
      );

      priorityJobs.push({ candidateId: cand.candidate_id, version: nextVersion });

      await insertOutboxEvent(
        client,
        'alloc_svc',
        SERVICE_NAME,
        'CentreCancelledReallocated',
        {
          candidateId: cand.candidate_id,
          oldCentreId: centreId,
          newCentreId: newSeat.centreId,
          newShiftId: newSeat.shiftId,
          newSeatNumber: newSeat.seatNumber,
          qrToken,
          version: nextVersion,
        },
        1
      );
    }

    await client.query('COMMIT');

    for (const j of priorityJobs) {
      await enqueueJob(
        admitCardQueue,
        'generate-admit-card',
        { candidateId: j.candidateId, version: j.version, priorityReason: 'CENTRE_CANCELLED' },
        { priority: 1, jobId: `admit-${j.candidateId}-v${j.version}` }
      );
    }

    res.json({ ok: true, cancelledCentreId: centreId, displacedCount: displaced.rowCount, reallocatedCount: reallocated });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.post('/admit-cards/generate', async (_req, res) => {
  const client = await pool.connect();
  const jobsToEnqueue: Array<{ candidateId: string; version: number }> = [];
  try {
    await client.query('BEGIN');
    const missing = await client.query<{
      candidate_id: string;
      centre_id: string;
      shift_id: string;
      seat_number: number;
      photo_version: number;
    }>(
      `SELECT a.candidate_id, a.centre_id, a.shift_id, a.seat_number, ec.photo_version
       FROM alloc_svc.allocations a
       JOIN alloc_svc.eligible_candidates ec ON ec.candidate_id = a.candidate_id
       LEFT JOIN alloc_svc.admit_cards ac ON ac.candidate_id = a.candidate_id AND ac.status IN ('VALID', 'PENDING', 'GENERATING')
       WHERE a.status = 'ACTIVE' AND ac.id IS NULL
       ORDER BY a.created_at ASC`
    );

    for (const row of missing.rows) {
      const maxVer = await client.query<{ max_v: number }>(
        `SELECT COALESCE(MAX(version), 0) AS max_v FROM alloc_svc.admit_cards WHERE candidate_id = $1`,
        [row.candidate_id]
      );
      const nextVersion = (maxVer.rows[0]?.max_v || 0) + 1;
      const qrToken = `QR-${row.candidate_id}-v${nextVersion}-${signHmac(`${row.candidate_id}:${nextVersion}`).slice(0, 12)}`;

      await client.query(
        `INSERT INTO alloc_svc.admit_cards (
           id, candidate_id, version, qr_token, photo_version, centre_id, shift_id, seat_number, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')`,
        [
          randomUUID(),
          row.candidate_id,
          nextVersion,
          qrToken,
          row.photo_version,
          row.centre_id,
          row.shift_id,
          row.seat_number,
        ]
      );
      jobsToEnqueue.push({ candidateId: row.candidate_id, version: nextVersion });
    }
    await client.query('COMMIT');

    for (const j of jobsToEnqueue) {
      await enqueueJob(
        admitCardQueue,
        'generate-admit-card',
        { candidateId: j.candidateId, version: j.version },
        { priority: 10, jobId: `admit-${j.candidateId}-v${j.version}` }
      );
    }

    res.json({ ok: true, enqueuedCount: jobsToEnqueue.length });
  } catch (err: unknown) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    client.release();
  }
});

app.get('/admit-cards/stats', async (_req, res) => {
  const stats = await pool.query(
    `SELECT status, COUNT(*)::int AS count FROM alloc_svc.admit_cards GROUP BY status`
  );
  res.json({ stats: stats.rows });
});

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('alloc_svc', envelope.eventId, SERVICE_NAME, async (client) => {
    if (envelope.eventType === 'CandidateRegistered') {
      const p = envelope.payload as {
        candidateId: string;
        rollNumber: string;
        name: string;
        photoKey: string;
        photoVersion: number;
        prefDistricts: string[];
        needsGroundFloor: boolean;
        needsScribe: boolean;
        feeStatus: string;
        appliedAt: string;
      };
      await client.query(
        `INSERT INTO alloc_svc.eligible_candidates (
           candidate_id, roll_number, name, photo_key, photo_version,
           pref_district_1, pref_district_2, pref_district_3,
           needs_ground_floor, needs_scribe, is_eligible, applied_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (candidate_id) DO NOTHING`,
        [
          p.candidateId,
          p.rollNumber,
          p.name,
          p.photoKey,
          p.photoVersion,
          p.prefDistricts[0],
          p.prefDistricts[1],
          p.prefDistricts[2],
          p.needsGroundFloor,
          p.needsScribe,
          p.feeStatus === 'WAIVED' || p.feeStatus === 'PAID',
          p.appliedAt,
        ]
      );
    } else if (envelope.eventType === 'FeePaid') {
      const p = envelope.payload as { candidateId: string };
      await client.query(`UPDATE alloc_svc.eligible_candidates SET is_eligible = TRUE WHERE candidate_id = $1`, [
        p.candidateId,
      ]);
    } else if (envelope.eventType === 'CandidatePhotoUpdated') {
      const p = envelope.payload as { candidateId: string; photoKey: string; photoVersion: number };
      await client.query(
        `UPDATE alloc_svc.eligible_candidates SET photo_key = $1, photo_version = $2 WHERE candidate_id = $3`,
        [p.photoKey, p.photoVersion, p.candidateId]
      );
      const allocRes = await client.query<{ centre_id: string; shift_id: string; seat_number: number }>(
        `SELECT centre_id, shift_id, seat_number FROM alloc_svc.allocations WHERE candidate_id = $1 AND status = 'ACTIVE'`,
        [p.candidateId]
      );
      if ((allocRes.rowCount ?? 0) > 0) {
        const alloc = allocRes.rows[0];
        const inv = await client.query<{ qr_token: string; version: number }>(
          `UPDATE alloc_svc.admit_cards
           SET status = 'INVALIDATED', invalidation_reason = 'PHOTO_UPDATED', updated_at = NOW()
           WHERE candidate_id = $1 AND status != 'INVALIDATED'
           RETURNING qr_token, version`,
          [p.candidateId]
        );
        for (const old of inv.rows) {
          await insertOutboxEvent(client, 'alloc_svc', SERVICE_NAME, 'AdmitCardInvalidated', {
            candidateId: p.candidateId,
            qrToken: old.qr_token,
            version: old.version,
            reason: 'PHOTO_UPDATED',
          });
        }
        const maxVer = await client.query<{ max_v: number }>(
          `SELECT COALESCE(MAX(version), 0) AS max_v FROM alloc_svc.admit_cards WHERE candidate_id = $1`,
          [p.candidateId]
        );
        const nextVersion = (maxVer.rows[0]?.max_v || 0) + 1;
        const qrToken = `QR-${p.candidateId}-v${nextVersion}-${signHmac(`${p.candidateId}:${nextVersion}`).slice(0, 12)}`;

        await client.query(
          `INSERT INTO alloc_svc.admit_cards (
             id, candidate_id, version, qr_token, photo_version, centre_id, shift_id, seat_number, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')`,
          [
            randomUUID(),
            p.candidateId,
            nextVersion,
            qrToken,
            p.photoVersion,
            alloc.centre_id,
            alloc.shift_id,
            alloc.seat_number,
          ]
        );

        // Priority 1 jumps ahead of bulk run (priority 10)
        await enqueueJob(
          admitCardQueue,
          'generate-admit-card',
          { candidateId: p.candidateId, version: nextVersion, priorityReason: 'PHOTO_UPDATED' },
          { priority: 1, jobId: `admit-${p.candidateId}-v${nextVersion}` }
        );
      }
    }
  });
}

async function start() {
  startOutboxRelay('alloc_svc', SERVICE_NAME);
  startStreamConsumer({
    groupName: 'alloc-svc-group',
    consumerName: `alloc-${process.pid}`,
    serviceName: SERVICE_NAME,
    shouldHandle: (t) => ['CandidateRegistered', 'FeePaid', 'CandidatePhotoUpdated'].includes(t),
    handler: handleDomainEvent,
  });

  app.listen(PORT, () => {
    logger.info(`${SERVICE_NAME} listening on port ${PORT}`);
  });
}

start().catch((err) => {
  logger.error('Failed to start allocation-service', { error: String(err) });
  process.exit(1);
});
