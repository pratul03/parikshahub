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
  QUEUES,
  signHmac,
  type EventEnvelope,
  authMiddleware,
  requireRole,
  STAFF_ROLES,
  OPS_ROLES,
} from '@parikshahub/shared';

const SERVICE_NAME = 'allocation-service';
const PORT = Number(process.env.PORT || 4002);
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();
const admitCardQueue = createQueue(QUEUES.ADMIT_CARD);
/** Bulk transactions at full scale run far past Prisma's 5 s default. */
const BULK_TX = { timeout: 10 * 60_000, maxWait: 30_000 };

const app = express();
app.use(cors());
app.use(express.json());
app.use(correlationMiddleware);
app.use(authMiddleware);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.post('/centres', requireRole(...OPS_ROLES), async (req, res) => {
  const { centres, shifts } = req.body as {
    centres: Array<{ id: string; district: string; name: string; totalSeats: number; groundFloorSeats: number }>;
    shifts: Array<{ id: string; name: string; examDate: string; startTime: string }>;
  };

  try {
    await prisma.$transaction(async (tx) => {
      for (const s of shifts || []) {
        await tx.shift.upsert({
          where: { id: s.id },
          update: { name: s.name },
          create: { id: s.id, name: s.name, examDate: new Date(s.examDate), startTime: s.startTime },
        });
      }
      const allShifts = await tx.shift.findMany({ orderBy: { id: 'asc' } });
      for (const c of centres || []) {
        await tx.centre.upsert({
          where: { id: c.id },
          update: { totalSeats: c.totalSeats, groundFloorSeats: c.groundFloorSeats },
          create: {
            id: c.id,
            district: c.district,
            name: c.name,
            totalSeats: c.totalSeats,
            groundFloorSeats: c.groundFloorSeats,
          },
        });
        await tx.centreShiftOccupancy.createMany({
          data: allShifts.map((sh) => ({
            centreId: c.id,
            shiftId: sh.id,
            totalCapacity: c.totalSeats,
            groundFloorCapacity: c.groundFloorSeats,
          })),
          skipDuplicates: true,
        });
      }
    });
    res.status(201).json({ ok: true, centresCount: centres?.length || 0 });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/centres', async (_req, res) => {
  const centres = await prisma.centre.findMany({
    include: { occupancy: { orderBy: { shiftId: 'asc' } } },
    orderBy: { id: 'asc' },
  });
  res.json({ centres });
});

interface OccupancySlot {
  centreId: string;
  district: string;
  shiftId: string;
  totalCapacity: number;
  groundFloorCapacity: number;
  allocatedTotal: number;
  allocatedGroundFloor: number;
}

async function allocateCandidateDeterministic(
  tx: Prisma.TransactionClient,
  candidate: {
    candidateId: string;
    prefDistrict1: string;
    prefDistrict2: string;
    prefDistrict3: string;
    needsGroundFloor: boolean;
    needsScribe: boolean;
  },
  slots: OccupancySlot[],
  runId: string
): Promise<{ centreId: string; shiftId: string; seatNumber: number; isGroundFloor: boolean } | null> {
  const prefs = [candidate.prefDistrict1, candidate.prefDistrict2, candidate.prefDistrict3];

  // Within a district, take the centre-shift that is least full relative to
  // its size, so candidates spread across all shifts and centres instead of
  // filling shift 1 first (each shift has its own paper, which is why marks
  // are normalised). Ties go to the earlier slot in (centre, shift) order, so
  // the same input always gives the same seats.
  const leastFull = (candidates: OccupancySlot[]) => {
    let best: OccupancySlot | null = null;
    for (const slot of candidates) {
      if (!best || slot.allocatedTotal * best.totalCapacity < best.allocatedTotal * slot.totalCapacity) best = slot;
    }
    return best;
  };

  const findSlot = (districtFilter: string | null) => {
    const inDistrict = slots.filter(
      (s) => (!districtFilter || s.district === districtFilter) && s.allocatedTotal < s.totalCapacity
    );
    const suitable = inDistrict.filter((slot) =>
      candidate.needsGroundFloor
        ? slot.allocatedGroundFloor < slot.groundFloorCapacity
        : // Leave ground-floor seats for candidates who need them while other seats remain.
          slot.totalCapacity - slot.groundFloorCapacity - (slot.allocatedTotal - slot.allocatedGroundFloor) > 0
    );
    const chosen = leastFull(suitable);
    if (chosen) return chosen;
    return candidate.needsGroundFloor ? null : leastFull(inDistrict);
  };

  let chosen: OccupancySlot | null = null;
  for (const d of prefs) {
    chosen = findSlot(d);
    if (chosen) break;
  }
  if (!chosen) chosen = findSlot(null);
  if (!chosen) return null;

  chosen.allocatedTotal += 1;
  if (candidate.needsGroundFloor) chosen.allocatedGroundFloor += 1;
  const seatNumber = chosen.allocatedTotal;

  await tx.centreShiftOccupancy.update({
    where: { centreId_shiftId: { centreId: chosen.centreId, shiftId: chosen.shiftId } },
    data: {
      allocatedTotal: chosen.allocatedTotal,
      allocatedGroundFloor: chosen.allocatedGroundFloor,
    },
  });

  await tx.allocation.upsert({
    where: { candidateId: candidate.candidateId },
    update: {
      centreId: chosen.centreId,
      shiftId: chosen.shiftId,
      seatNumber,
      isGroundFloor: candidate.needsGroundFloor,
      scribeAssigned: candidate.needsScribe,
      allocationRunId: runId,
      status: 'ACTIVE',
    },
    create: {
      id: randomUUID(),
      candidateId: candidate.candidateId,
      centreId: chosen.centreId,
      shiftId: chosen.shiftId,
      seatNumber,
      isGroundFloor: candidate.needsGroundFloor,
      scribeAssigned: candidate.needsScribe,
      allocationRunId: runId,
      status: 'ACTIVE',
    },
  });

  return {
    centreId: chosen.centreId,
    shiftId: chosen.shiftId,
    seatNumber,
    isGroundFloor: candidate.needsGroundFloor,
  };
}

app.post('/allocations/run', requireRole(...OPS_ROLES), async (req, res) => {
  const { reset = false } = (req.body || {}) as { reset?: boolean };
  const runId = `run-${Date.now()}`;

  try {
    const summary = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(400201)`;

      // A reset re-places everyone. Remember where each candidate sat, so any
      // admit card for a seat that changes is invalidated (Invariant 8).
      const previousSeats = reset
        ? new Map(
            (await tx.allocation.findMany({ where: { status: 'ACTIVE' } })).map((a) => [
              a.candidateId,
              `${a.centreId}|${a.shiftId}|${a.seatNumber}`,
            ])
          )
        : new Map<string, string>();

      if (reset) {
        await tx.allocation.deleteMany();
        await tx.centreShiftOccupancy.updateMany({
          data: { allocatedTotal: 0, allocatedGroundFloor: 0 },
        });
      }

      const rawSlots = await tx.centreShiftOccupancy.findMany({
        where: { centre: { isCancelled: false } },
        include: { centre: { select: { district: true } } },
        orderBy: [{ centreId: 'asc' }, { shiftId: 'asc' }],
      });
      const slots: OccupancySlot[] = rawSlots.map((s) => ({
        centreId: s.centreId,
        district: s.centre.district,
        shiftId: s.shiftId,
        totalCapacity: s.totalCapacity,
        groundFloorCapacity: s.groundFloorCapacity,
        allocatedTotal: s.allocatedTotal,
        allocatedGroundFloor: s.allocatedGroundFloor,
      }));

      const activeAllocs = await tx.allocation.findMany({
        where: { status: 'ACTIVE' },
        select: { candidateId: true },
      });
      const allocatedSet = new Set(activeAllocs.map((a) => a.candidateId));

      const eligible = await tx.eligibleCandidate.findMany({
        where: { isEligible: true },
        orderBy: [{ appliedAt: 'asc' }, { candidateId: 'asc' }],
      });

      let allocatedCount = 0;
      let unallocatedCount = 0;

      for (const cand of eligible) {
        if (allocatedSet.has(cand.candidateId)) continue;
        const seat = await allocateCandidateDeterministic(tx, cand, slots, runId);
        if (!seat) {
          unallocatedCount++;
          continue;
        }
        allocatedCount++;
        await insertOutboxEvent(
          tx,
          'alloc_svc',
          SERVICE_NAME,
          'CandidateAllocated',
          {
            candidateId: cand.candidateId,
            rollNumber: cand.rollNumber,
            name: cand.name,
            photoKey: cand.photoKey,
            photoVersion: cand.photoVersion,
            centreId: seat.centreId,
            shiftId: seat.shiftId,
            seatNumber: seat.seatNumber,
            isGroundFloor: seat.isGroundFloor,
            seatType: seat.isGroundFloor ? 'GROUND_FLOOR' : 'REGULAR',
            scribeAssigned: cand.needsScribe,
            allocationRunId: runId,
          },
          2
        );
      }

      let cardsInvalidated = 0;
      if (reset && previousSeats.size > 0) {
        const now = new Map(
          (await tx.allocation.findMany({ where: { status: 'ACTIVE' } })).map((a) => [
            a.candidateId,
            `${a.centreId}|${a.shiftId}|${a.seatNumber}`,
          ])
        );
        const moved = [...previousSeats.keys()].filter((id) => now.get(id) !== previousSeats.get(id));
        const staleCards = await tx.admitCard.findMany({
          where: { candidateId: { in: moved }, status: { not: 'INVALIDATED' } },
        });
        if (staleCards.length > 0) {
          await tx.admitCard.updateMany({
            where: { id: { in: staleCards.map((c) => c.id) } },
            data: { status: 'INVALIDATED', invalidationReason: 'REALLOCATED', updatedAt: new Date() },
          });
          for (const card of staleCards) {
            await insertOutboxEvent(tx, 'alloc_svc', SERVICE_NAME, 'AdmitCardInvalidated', {
              candidateId: card.candidateId,
              qrToken: card.qrToken,
              version: card.version,
              reason: 'REALLOCATED',
            });
          }
        }
        cardsInvalidated = staleCards.length;
      }

      return { allocatedCount, unallocatedCount, cardsInvalidated };
    }, BULK_TX);

    res.json({ ok: true, runId, ...summary });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/allocations', requireRole(...STAFF_ROLES), async (_req, res) => {
  const allocations = await prisma.allocation.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ allocations });
});

app.post('/centres/:id/cancel', requireRole(...OPS_ROLES), async (req, res) => {
  const centreId = req.params.id;
  const runId = `cancel-${centreId}-${Date.now()}`;

  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(400201)`;

      const centre = await tx.centre.findUnique({ where: { id: centreId } });
      if (!centre) return null;

      await tx.centre.update({ where: { id: centreId }, data: { isCancelled: true } });

      const displacedAllocs = await tx.allocation.findMany({
        where: { centreId, status: 'ACTIVE' },
      });
      const displacedIds = displacedAllocs.map((a) => a.candidateId);
      const displacedCands = await tx.eligibleCandidate.findMany({
        where: { candidateId: { in: displacedIds } },
        orderBy: [{ appliedAt: 'asc' }, { candidateId: 'asc' }],
      });

      await tx.centreShiftOccupancy.updateMany({
        where: { centreId },
        data: { allocatedTotal: 0, allocatedGroundFloor: 0 },
      });

      const rawSlots = await tx.centreShiftOccupancy.findMany({
        where: { centre: { isCancelled: false } },
        include: { centre: { select: { district: true } } },
        orderBy: [{ centreId: 'asc' }, { shiftId: 'asc' }],
      });
      const slots: OccupancySlot[] = rawSlots.map((s) => ({
        centreId: s.centreId,
        district: s.centre.district,
        shiftId: s.shiftId,
        totalCapacity: s.totalCapacity,
        groundFloorCapacity: s.groundFloorCapacity,
        allocatedTotal: s.allocatedTotal,
        allocatedGroundFloor: s.allocatedGroundFloor,
      }));

      const priorityJobs: Array<{ candidateId: string; version: number }> = [];
      let reallocated = 0;

      for (const cand of displacedCands) {
        const activeCards = await tx.admitCard.findMany({
          where: { candidateId: cand.candidateId, status: { not: 'INVALIDATED' } },
        });
        if (activeCards.length > 0) {
          await tx.admitCard.updateMany({
            where: { candidateId: cand.candidateId, status: { not: 'INVALIDATED' } },
            data: { status: 'INVALIDATED', invalidationReason: 'CENTRE_CANCELLED', updatedAt: new Date() },
          });
          for (const oldCard of activeCards) {
            await insertOutboxEvent(tx, 'alloc_svc', SERVICE_NAME, 'AdmitCardInvalidated', {
              candidateId: cand.candidateId,
              qrToken: oldCard.qrToken,
              version: oldCard.version,
              reason: 'CENTRE_CANCELLED',
            });
          }
        }

        const newSeat = await allocateCandidateDeterministic(tx, cand, slots, runId);
        if (!newSeat) continue;
        reallocated++;

        const maxVer = await tx.admitCard.aggregate({
          where: { candidateId: cand.candidateId },
          _max: { version: true },
        });
        const nextVersion = (maxVer._max.version || 0) + 1;
        const qrToken = `QR-${cand.candidateId}-v${nextVersion}-${signHmac(`${cand.candidateId}:${nextVersion}`).slice(0, 12)}`;

        await tx.admitCard.create({
          data: {
            id: randomUUID(),
            candidateId: cand.candidateId,
            version: nextVersion,
            qrToken,
            photoVersion: cand.photoVersion,
            centreId: newSeat.centreId,
            shiftId: newSeat.shiftId,
            seatNumber: newSeat.seatNumber,
            status: 'PENDING',
          },
        });

        priorityJobs.push({ candidateId: cand.candidateId, version: nextVersion });

        await insertOutboxEvent(tx, 'alloc_svc', SERVICE_NAME, 'CentreCancelledReallocated', {
          candidateId: cand.candidateId,
          oldCentreId: centreId,
          newCentreId: newSeat.centreId,
          newShiftId: newSeat.shiftId,
          newSeatNumber: newSeat.seatNumber,
          qrToken,
          version: nextVersion,
        });
      }

      return { displacedCount: displacedCands.length, reallocatedCount: reallocated, priorityJobs };
    }, BULK_TX);

    if (!result) return res.status(404).json({ error: 'Centre not found' });

    for (const j of result.priorityJobs) {
      await enqueueJob(
        admitCardQueue,
        'generate-admit-card',
        { candidateId: j.candidateId, version: j.version, priorityReason: 'CENTRE_CANCELLED' },
        { priority: 1, jobId: `admit-${j.candidateId}-v${j.version}` }
      );
    }

    res.json({
      ok: true,
      cancelledCentreId: centreId,
      displacedCount: result.displacedCount,
      reallocatedCount: result.reallocatedCount,
    });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/admit-cards/generate', requireRole(...OPS_ROLES), async (_req, res) => {
  try {
    const jobsToEnqueue = await prisma.$transaction(async (tx) => {
      const activeAllocs = await tx.allocation.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
      });
      const existingCards = await tx.admitCard.findMany({
        where: { status: { in: ['VALID', 'PENDING', 'GENERATING'] } },
        select: { candidateId: true },
      });
      const hasCard = new Set(existingCards.map((c) => c.candidateId));
      const cands = await tx.eligibleCandidate.findMany({
        where: { candidateId: { in: activeAllocs.map((a) => a.candidateId) } },
      });
      const candMap = new Map(cands.map((c) => [c.candidateId, c]));

      const jobs: Array<{ candidateId: string; version: number }> = [];
      for (const alloc of activeAllocs) {
        if (hasCard.has(alloc.candidateId)) continue;
        const cand = candMap.get(alloc.candidateId);
        if (!cand) continue;

        const maxVer = await tx.admitCard.aggregate({
          where: { candidateId: alloc.candidateId },
          _max: { version: true },
        });
        const nextVersion = (maxVer._max.version || 0) + 1;
        const qrToken = `QR-${alloc.candidateId}-v${nextVersion}-${signHmac(`${alloc.candidateId}:${nextVersion}`).slice(0, 12)}`;

        await tx.admitCard.create({
          data: {
            id: randomUUID(),
            candidateId: alloc.candidateId,
            version: nextVersion,
            qrToken,
            photoVersion: cand.photoVersion,
            centreId: alloc.centreId,
            shiftId: alloc.shiftId,
            seatNumber: alloc.seatNumber,
            status: 'PENDING',
          },
        });
        jobs.push({ candidateId: alloc.candidateId, version: nextVersion });
      }
      return jobs;
    }, BULK_TX);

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
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/admit-cards/stats', async (_req, res) => {
  const grouped = await prisma.admitCard.groupBy({
    by: ['status'],
    _count: { _all: true },
  });
  res.json({ stats: grouped.map((g) => ({ status: g.status, count: g._count._all })) });
});

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('alloc_svc', envelope.eventId, SERVICE_NAME, async (tx) => {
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
      await tx.eligibleCandidate.createMany({
        data: [
          {
            candidateId: p.candidateId,
            rollNumber: p.rollNumber,
            name: p.name,
            photoKey: p.photoKey,
            photoVersion: p.photoVersion,
            prefDistrict1: p.prefDistricts[0],
            prefDistrict2: p.prefDistricts[1],
            prefDistrict3: p.prefDistricts[2],
            needsGroundFloor: p.needsGroundFloor,
            needsScribe: p.needsScribe,
            isEligible: p.feeStatus === 'WAIVED' || p.feeStatus === 'PAID',
            appliedAt: new Date(p.appliedAt),
          },
        ],
        skipDuplicates: true,
      });
    } else if (envelope.eventType === 'FeePaid') {
      const p = envelope.payload as { candidateId: string };
      await tx.eligibleCandidate.updateMany({
        where: { candidateId: p.candidateId },
        data: { isEligible: true },
      });
    } else if (envelope.eventType === 'CandidatePhotoUpdated') {
      const p = envelope.payload as { candidateId: string; photoKey: string; photoVersion: number };
      await tx.eligibleCandidate.updateMany({
        where: { candidateId: p.candidateId },
        data: { photoKey: p.photoKey, photoVersion: p.photoVersion },
      });
      const alloc = await tx.allocation.findFirst({
        where: { candidateId: p.candidateId, status: 'ACTIVE' },
      });
      if (alloc) {
        const oldCards = await tx.admitCard.findMany({
          where: { candidateId: p.candidateId, status: { not: 'INVALIDATED' } },
        });
        if (oldCards.length > 0) {
          await tx.admitCard.updateMany({
            where: { candidateId: p.candidateId, status: { not: 'INVALIDATED' } },
            data: { status: 'INVALIDATED', invalidationReason: 'PHOTO_UPDATED', updatedAt: new Date() },
          });
          for (const old of oldCards) {
            await insertOutboxEvent(tx, 'alloc_svc', SERVICE_NAME, 'AdmitCardInvalidated', {
              candidateId: p.candidateId,
              qrToken: old.qrToken,
              version: old.version,
              reason: 'PHOTO_UPDATED',
            });
          }
        }
        const maxVer = await tx.admitCard.aggregate({
          where: { candidateId: p.candidateId },
          _max: { version: true },
        });
        const nextVersion = (maxVer._max.version || 0) + 1;
        const qrToken = `QR-${p.candidateId}-v${nextVersion}-${signHmac(`${p.candidateId}:${nextVersion}`).slice(0, 12)}`;

        await tx.admitCard.create({
          data: {
            id: randomUUID(),
            candidateId: p.candidateId,
            version: nextVersion,
            qrToken,
            photoVersion: p.photoVersion,
            centreId: alloc.centreId,
            shiftId: alloc.shiftId,
            seatNumber: alloc.seatNumber,
            status: 'PENDING',
          },
        });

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

const STUCK_CARD_MS = 2 * 60_000;

/**
 * Scenario 4: card rows are created PENDING and committed before their jobs are
 * enqueued. A crash in between, or a job lost from Redis, would leave a gap.
 * Re-enqueue PENDING cards that have not moved for a while, with the same job
 * id they were first given, so a card whose job is still waiting is not
 * queued twice. The worker skips cards that are no longer PENDING.
 */
async function sweepStuckAdmitCards(batch = 1000): Promise<number> {
  const stuck = await prisma.admitCard.findMany({
    where: { status: 'PENDING', updatedAt: { lt: new Date(Date.now() - STUCK_CARD_MS) } },
    select: { candidateId: true, version: true },
    orderBy: { updatedAt: 'asc' },
    take: batch,
  });
  for (const c of stuck) {
    await enqueueJob(
      admitCardQueue,
      'generate-admit-card',
      { candidateId: c.candidateId, version: c.version, priorityReason: c.version > 1 ? 'SWEEP_REISSUE' : undefined },
      { priority: c.version > 1 ? 1 : 10, jobId: `admit-${c.candidateId}-v${c.version}` }
    );
  }
  if (stuck.length > 0) logger.warn('Re-enqueued stuck PENDING admit cards', { count: stuck.length });
  return stuck.length;
}

app.post('/admit-cards/sweep', requireRole(...OPS_ROLES), async (_req, res) => {
  res.json({ ok: true, reenqueued: await sweepStuckAdmitCards() });
});

async function start() {
  startOutboxRelay('alloc_svc', SERVICE_NAME);
  setInterval(() => {
    sweepStuckAdmitCards().catch((err) => logger.error('Admit card sweeper failed', { error: String(err) }));
  }, 30_000);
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
