import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { config, createSeededRng, getPrisma, internalAuthHeaders } from '@parikshahub/shared';

const prisma = getPrisma();
const COUNT = Number(process.env.SCALE_COUNT || 4000);
const SEED = Number(process.env.SCALE_SEED || 42);
const rng = createSeededRng(SEED);

async function main() {
  console.log(`=== ParikshaHub Scale Test (${COUNT} candidates, seed=${SEED}) ===`);

  const districts = ['DIST-01', 'DIST-02', 'DIST-03', 'DIST-04', 'DIST-05'];
  const shifts = [
    { id: 'SHIFT-1', name: 'Day 1 Morning', examDate: '2026-12-26', startTime: '09:00' },
    { id: 'SHIFT-2', name: 'Day 1 Afternoon', examDate: '2026-12-26', startTime: '14:00' },
    { id: 'SHIFT-3', name: 'Day 2 Morning', examDate: '2026-12-27', startTime: '09:00' },
  ];
  const centres = Array.from({ length: 10 }, (_, i) => ({
    id: `CTR-${String(i + 1).padStart(2, '0')}`,
    district: districts[i % districts.length],
    name: `${districts[i % districts.length]} Scale Centre #${i + 1}`,
    totalSeats: 200,
    groundFloorSeats: 40,
  }));

  await fetch(`${config.services.allocation}/centres`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...internalAuthHeaders('scale-test') },
    body: JSON.stringify({ centres, shifts }),
  });

  // Reset only allocation tables & eligible_candidates for a clean scale run
  await prisma.allocation.deleteMany();
  await prisma.admitCard.deleteMany();
  await prisma.centreShiftOccupancy.updateMany({ data: { allocatedTotal: 0, allocatedGroundFloor: 0 } });
  await prisma.eligibleCandidate.deleteMany();

  const baseTime = new Date('2026-12-01T00:00:00.000Z').getTime();
  const rows = Array.from({ length: COUNT }, (_, i) => {
    const id = randomUUID();
    const d1 = districts[i % districts.length];
    const d2 = districts[(i + 1) % districts.length];
    const d3 = districts[(i + 2) % districts.length];
    return {
      candidateId: id,
      rollNumber: `PH2026-SC-${String(i + 1).padStart(5, '0')}`,
      name: `Scale Candidate ${i + 1}`,
      photoKey: `photos/${id}-v1.png`,
      photoVersion: 1,
      prefDistrict1: d1,
      prefDistrict2: d2,
      prefDistrict3: d3,
      needsGroundFloor: rng() < 0.1,
      needsScribe: rng() < 0.03,
      isEligible: true,
      appliedAt: new Date(baseTime + i * 1000),
    };
  });

  const tSeed0 = performance.now();
  const chunkSize = 500;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const slice = rows.slice(i, i + chunkSize);
    await prisma.eligibleCandidate.createMany({ data: slice });
    await prisma.candidate.createMany({
      data: slice.map((r, idx) => ({
        id: r.candidateId,
        rollNumber: r.rollNumber,
        name: r.name,
        email: `scale-${i + idx + 1}-${SEED}@example.com`,
        phone: `97${String(i + idx + 1).padStart(8, '0')}`,
        dob: new Date('1996-06-15'),
        photoKey: r.photoKey,
        photoVersion: r.photoVersion,
        prefDistrict1: r.prefDistrict1,
        prefDistrict2: r.prefDistrict2,
        prefDistrict3: r.prefDistrict3,
        needsGroundFloor: r.needsGroundFloor,
        needsScribe: r.needsScribe,
        feeWaiver: true,
        feeStatus: 'WAIVED',
        appliedAt: r.appliedAt,
      })),
      skipDuplicates: true,
    });
  }
  const seedMs = Math.round(performance.now() - tSeed0);
  const gfNeeded = rows.filter((r) => r.needsGroundFloor).length;
  console.log(`Seeded ${COUNT} eligible candidates (${gfNeeded} ground-floor) in ${seedMs}ms`);

  // Run 1
  const t1 = performance.now();
  const r1 = await fetch(`${config.services.allocation}/allocations/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...internalAuthHeaders('scale-test') },
    body: JSON.stringify({ reset: true }),
  }).then((r) => r.json() as Promise<{ allocatedCount: number; unallocatedCount: number }>);
  const run1Ms = Math.round(performance.now() - t1);

  assert.equal(r1.allocatedCount, COUNT, `Expected ${COUNT} allocated, got ${r1.allocatedCount}`);
  assert.equal(r1.unallocatedCount, 0, `Expected 0 unallocated, got ${r1.unallocatedCount}`);

  const snap1 = await prisma.allocation.findMany({
    select: { candidateId: true, centreId: true, shiftId: true, seatNumber: true, isGroundFloor: true },
    orderBy: { candidateId: 'asc' },
  });

  // Run 2 (determinism check)
  const t2 = performance.now();
  await fetch(`${config.services.allocation}/allocations/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...internalAuthHeaders('scale-test') },
    body: JSON.stringify({ reset: true }),
  });
  const run2Ms = Math.round(performance.now() - t2);

  const snap2 = await prisma.allocation.findMany({
    select: { candidateId: true, centreId: true, shiftId: true, seatNumber: true, isGroundFloor: true },
    orderBy: { candidateId: 'asc' },
  });
  assert.deepEqual(snap1, snap2, 'Determinism violated: Run 1 and Run 2 differ');

  // Verify Invariant 2 (no overfills)
  const occupancies = await prisma.centreShiftOccupancy.findMany();
  for (const o of occupancies) {
    assert.ok(o.allocatedTotal <= o.totalCapacity, `${o.centreId}/${o.shiftId} total overfilled`);
    assert.ok(o.allocatedGroundFloor <= o.groundFloorCapacity, `${o.centreId}/${o.shiftId} GF overfilled`);
  }

  // Verify accessibility (every GF candidate got a GF seat)
  const gfSet = new Set(rows.filter((r) => r.needsGroundFloor).map((r) => r.candidateId));
  for (const a of snap1) {
    if (gfSet.has(a.candidateId)) {
      assert.equal(a.isGroundFloor, true, `GF candidate ${a.candidateId} did not receive GF seat`);
    }
  }

  const throughput1 = Math.round((COUNT / run1Ms) * 1000);
  const throughput2 = Math.round((COUNT / run2Ms) * 1000);
  console.log(
    JSON.stringify({
      candidates: COUNT,
      groundFloorNeeds: gfNeeded,
      seedMs,
      run1Ms,
      run1CandidatesPerSec: throughput1,
      run2Ms,
      run2CandidatesPerSec: throughput2,
      deterministicExactMatch: true,
      overfills: 0,
      accessibilityViolations: 0,
    })
  );

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('Scale test failed:', err);
  await prisma.$disconnect();
  process.exit(1);
});
