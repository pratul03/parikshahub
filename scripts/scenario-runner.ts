import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  config,
  createSeededRng,
  getPrisma,
  getRedis,
  publishEventToStream,
  buildEvent,
  createQueue,
  QUEUES,
  signToken,
  signGatewayPayload,
} from '@parikshahub/shared';

const args = process.argv.slice(2);
const seedArg = args.find((a) => a.startsWith('--seed='));
const scenArg = args.find((a) => a.startsWith('--scenario='));
const SEED = seedArg ? Number(seedArg.split('=')[1]) : 42;
const TARGET = scenArg ? scenArg.split('=')[1] : 'all';

const rng = createSeededRng(SEED);

// The runner drives the system as the Controller of Examinations. Calls made
// on a candidate's behalf use that candidate's own token instead.
const realFetch = globalThis.fetch;
const OPERATOR_AUTH = `Bearer ${signToken({ sub: 'scenario-runner', role: 'controller' })}`;
globalThis.fetch = (input: string | URL | Request, init: RequestInit = {}) => {
  const headers = new Headers(init.headers || {});
  if (!headers.has('Authorization')) headers.set('Authorization', OPERATOR_AUTH);
  return realFetch(input, { ...init, headers });
};
const asCandidate = (candidateId: string) => ({
  Authorization: `Bearer ${signToken({ sub: candidateId, role: 'candidate' })}`,
});
/** A gateway callback, signed the way the gateway signs it. */
const gatewayCallback = (body: Record<string, unknown>) => {
  const raw = JSON.stringify(body);
  return fetch(`${config.services.application}/payments/callback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-gateway-signature': signGatewayPayload(raw) },
    body: raw,
  });
};
const prisma = getPrisma();
const redis = getRedis();

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function pollUntil(fn: () => Promise<boolean>, timeoutMs = 15000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await sleep(200);
  }
  throw new Error(`Timeout waiting for ${label}`);
}

async function resetDbForCleanRun() {
  await prisma.$executeRawUnsafe(`
    TRUNCATE
      app_svc.ledger_entries, app_svc.payments, app_svc.objections, app_svc.candidates, app_svc.outbox_events, app_svc.processed_events,
      alloc_svc.admit_cards, alloc_svc.allocations, alloc_svc.centre_shift_occupancy, alloc_svc.centres, alloc_svc.shifts, alloc_svc.eligible_candidates, alloc_svc.outbox_events, alloc_svc.processed_events,
      scoring_svc.merit_list, scoring_svc.merit_history, scoring_svc.publication_state, scoring_svc.scores, scoring_svc.normalisation_runs, scoring_svc.answer_keys, scoring_svc.review_queue, scoring_svc.answer_sheets, scoring_svc.attendance, scoring_svc.scan_batches, scoring_svc.candidate_info, scoring_svc.candidate_shifts, scoring_svc.outbox_events, scoring_svc.processed_events,
      notif_svc.department_deliveries, notif_svc.departments, notif_svc.notifications, notif_svc.candidate_contacts, notif_svc.outbox_events, notif_svc.processed_events,
      read_svc.result_views, read_svc.publication_meta, read_svc.qr_registry, read_svc.admit_card_views, read_svc.processed_events
    CASCADE;
  `);
  await redis.flushdb();
}

async function checkAllInvariants() {
  const dupFees = await prisma.ledgerEntry.groupBy({
    by: ['referenceId'],
    where: { entryType: 'EXAM_FEE' },
    _count: { _all: true },
  });
  assert.ok(dupFees.every((d) => d._count._all <= 1), 'Invariant 1 violated: duplicate exam fee charge');

  const dupRefunds = await prisma.ledgerEntry.groupBy({
    by: ['referenceId'],
    where: { entryType: 'OBJECTION_REFUND' },
    _count: { _all: true },
  });
  assert.ok(dupRefunds.every((d) => d._count._all <= 1), 'Invariant 1 violated: duplicate objection refund');

  const occupancies = await prisma.centreShiftOccupancy.findMany();
  for (const o of occupancies) {
    assert.ok(o.allocatedTotal <= o.totalCapacity, 'Invariant 2 violated: centre total capacity exceeded');
    assert.ok(o.allocatedGroundFloor <= o.groundFloorCapacity, 'Invariant 2 violated: GF capacity exceeded');
  }

  const multiSeats = await prisma.allocation.groupBy({
    by: ['candidateId'],
    where: { status: 'ACTIVE' },
    _count: { _all: true },
  });
  assert.ok(multiSeats.every((m) => m._count._all <= 1), 'Invariant 3 violated: candidate holds multiple seats');

  const dupNotifs = await prisma.notification.groupBy({
    by: ['candidateId', 'eventKey', 'channel'],
    _count: { _all: true },
  });
  assert.ok(dupNotifs.every((n) => n._count._all <= 1), 'Invariant 9 violated: duplicate notification on same channel');

  // Invariant 4: no sheet lost or scored twice; flagged sheets never scored.
  const scores = await prisma.score.findMany({ include: { sheet: true } });
  const scoresPerSheet = new Map<string, number>();
  for (const sc of scores) scoresPerSheet.set(sc.sheetId, (scoresPerSheet.get(sc.sheetId) || 0) + 1);
  assert.ok([...scoresPerSheet.values()].every((n) => n === 1), 'Invariant 4 violated: a sheet was scored twice');
  assert.ok(
    scores.every((sc) => !['CORRUPT', 'FLAGGED_ABSENT', 'WRONG_SHIFT'].includes(sc.sheet.status)),
    'Invariant 4 violated: a corrupt, absent or wrong-shift sheet carries a score'
  );
  const scoresPerCandidate = new Map<string, number>();
  for (const sc of scores) scoresPerCandidate.set(sc.candidateId, (scoresPerCandidate.get(sc.candidateId) || 0) + 1);
  assert.ok([...scoresPerCandidate.values()].every((n) => n === 1), 'Invariant 4 violated: a candidate is scored in two shifts');
  const scoredWithoutScore = await prisma.answerSheet.count({ where: { status: 'SCORED', scores: { none: {} } } });
  assert.equal(scoredWithoutScore, 0, 'Invariant 4 violated: a sheet marked SCORED has no score');

  // Invariant 5: every mark traces to its sheet image, key version and normalisation version.
  const keys = new Set((await prisma.answerKey.findMany()).map((k) => `${k.shiftId}:${k.version}`));
  const runs = new Set((await prisma.normalisationRun.findMany()).map((r) => r.version));
  for (const sc of scores) {
    assert.ok(sc.sheet.s3Key, `Invariant 5 violated: score ${sc.id} has no sheet image`);
    assert.ok(keys.has(`${sc.shiftId}:${sc.answerKeyVersion}`), `Invariant 5 violated: score ${sc.id} cites a missing key version`);
    assert.ok(
      sc.normalisationVersion === 0 || runs.has(sc.normalisationVersion),
      `Invariant 5 violated: score ${sc.id} cites a missing normalisation run`
    );
  }

  // Invariant 7: revisions are numbered 1..n without gaps, each with a reason.
  const revisions = await prisma.publicationState.findMany({ orderBy: { revisionNumber: 'asc' } });
  revisions.forEach((r, i) => {
    assert.equal(r.revisionNumber, i + 1, 'Invariant 7 violated: revision numbers have a gap');
    assert.ok(r.reason.trim().length > 0, `Invariant 7 violated: revision ${r.revisionNumber} has no reason`);
  });
  const viewsWithoutReason = await prisma.resultView.count({ where: { reason: '' } });
  assert.equal(viewsWithoutReason, 0, 'Invariant 7 violated: a candidate-facing revision has no reason');

  // Invariant 9: everyone with a result notification is reached on at least one channel.
  const due = await prisma.notification.findMany({
    where: { eventKey: { startsWith: 'RESULT_REV_' }, channel: 'SMS' },
    select: { candidateId: true, eventKey: true, sendAfter: true },
  });
  const clock = await fetch(`${config.services.application}/clock`).then((r) => r.json() as Promise<{ virtualNow: string }>);
  const dueNow = due.filter((n) => !n.sendAfter || n.sendAfter <= new Date(clock.virtualNow));
  if (dueNow.length > 0) {
    await pollUntil(async () => {
      await fetch(`${config.services.notification}/notifications/reconcile-sms`, { method: 'POST' });
      const reached = await prisma.notification.findMany({
        where: { eventKey: { startsWith: 'RESULT_REV_' }, status: 'DELIVERED' },
        select: { candidateId: true, eventKey: true },
      });
      const ok = new Set(reached.map((r) => `${r.candidateId}:${r.eventKey}`));
      return dueNow.every((n) => ok.has(`${n.candidateId}:${n.eventKey}`));
    }, 30000, 'Invariant 9: every result notification reached at least one channel');
  }
}

async function runScenarios() {
  console.log(`=== ParikshaHub Scenario Runner (seed=${SEED}, target=${TARGET}) ===`);
  await resetDbForCleanRun();

  const districts = ['D1', 'D2', 'D3'];
  const shifts = [
    { id: 'S1', name: 'Shift 1', examDate: '2026-12-26', startTime: '09:00' },
    { id: 'S2', name: 'Shift 2', examDate: '2026-12-26', startTime: '14:00' },
  ];
  // Small centres on purpose: after CTR-01 cancels, the remaining 48 seats
  // for 40 candidates are tight enough to exercise capacity limits.
  const centres = [
    { id: 'CTR-01', district: 'D1', name: 'Centre 1', totalSeats: 8, groundFloorSeats: 3 },
    { id: 'CTR-02', district: 'D2', name: 'Centre 2', totalSeats: 8, groundFloorSeats: 3 },
    { id: 'CTR-03', district: 'D3', name: 'Centre 3', totalSeats: 8, groundFloorSeats: 3 },
    { id: 'CTR-04', district: 'D1', name: 'Centre 4', totalSeats: 8, groundFloorSeats: 3 },
  ];
  await fetch(`${config.services.allocation}/centres`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ centres, shifts }),
  });

  const baseKey: Record<string, string[]> = { '1': ['A'], '2': ['B'], '3': ['C'], '4': ['D'], '5': ['A'] };
  for (const s of shifts) {
    await fetch(`${config.services.scoring}/answer-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shiftId: s.id, version: 1, keyType: 'PROVISIONAL', answers: baseKey }),
    });
  }

  const candidateIds: string[] = [];
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${config.services.application}/candidates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `Cand-${i}`,
        email: `cand-${i}-${SEED}@test.local`,
        phone: `990000${String(i).padStart(4, '0')}`,
        dob: `199${i % 9}-01-01`,
        prefDistrict1: districts[i % 3],
        prefDistrict2: districts[(i + 1) % 3],
        prefDistrict3: districts[(i + 2) % 3],
        needsGroundFloor: i % 8 === 0,
        needsScribe: i % 15 === 0,
        feeWaiver: i > 0,
      }),
    });
    const c = (await res.json()) as { id: string };
    candidateIds.push(c.id);
  }

  if (TARGET === 'all' || TARGET === '1') {
    const c0 = candidateIds[0];
    const payInit = await fetch(`${config.services.application}/payments/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: c0 }),
    }).then((r) => r.json() as Promise<{ id: string }>);

    const txnId = `GW-${SEED}-1`;
    const callback = { paymentId: payInit.id, candidateId: c0, gatewayTxnId: txnId, status: 'SUCCESS' };
    await Promise.all([gatewayCallback(callback), gatewayCallback(callback)]);
    // An unsigned "callback" (anyone on the internet) must not settle a fee.
    const forged = await realFetch(`${config.services.application}/payments/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(callback),
    });
    assert.equal(forged.status, 401, 'Unsigned gateway callback must be rejected');
    const ledger = await fetch(`${config.services.application}/candidates/${c0}/ledger`, {
      headers: asCandidate(c0),
    }).then((r) => r.json() as Promise<{ entries: any[] }>);
    assert.equal(ledger.entries.filter((e) => e.entryType === 'EXAM_FEE').length, 1);
    console.log('PASS Scenario 1: Idempotent payment under duplicate callbacks');
  }

  await pollUntil(async () => {
    const cnt = await prisma.eligibleCandidate.count({ where: { isEligible: true } });
    return cnt === 40;
  }, 10000, 'eligible_candidates sync');

  if (TARGET === 'all' || TARGET === '2') {
    await fetch(`${config.services.allocation}/allocations/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    const run1 = await prisma.allocation.findMany({
      select: { candidateId: true, centreId: true, shiftId: true, seatNumber: true },
      orderBy: { candidateId: 'asc' },
    });
    await fetch(`${config.services.allocation}/allocations/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    const run2 = await prisma.allocation.findMany({
      select: { candidateId: true, centreId: true, shiftId: true, seatNumber: true },
      orderBy: { candidateId: 'asc' },
    });
    assert.deepEqual(run1, run2);
    assert.equal(run1.length, 40, 'Every candidate gets a seat');
    const perShift = new Set(run1.map((a) => a.shiftId));
    assert.equal(perShift.size, shifts.length, 'Candidates are spread across every shift');
    const gfNeeded = await prisma.eligibleCandidate.findMany({ where: { needsGroundFloor: true } });
    const gfSeats = await prisma.allocation.findMany({ where: { candidateId: { in: gfNeeded.map((c) => c.candidateId) } } });
    assert.ok(gfSeats.every((a) => a.isGroundFloor), 'Every candidate who needs a ground-floor seat has one');
    console.log('PASS Scenario 2: Deterministic, every shift used, every accessibility need met, identical on re-run');
  }

  if (TARGET === 'all' || TARGET === '4' || TARGET === '6') {
    await fetch(`${config.services.allocation}/admit-cards/generate`, { method: 'POST' });
    const tempWorker = spawn('pnpm', ['exec', 'tsx', 'services/allocation-service/src/worker.ts'], { stdio: 'ignore' });
    await sleep(250);
    tempWorker.kill('SIGKILL');

    const statusChecks = await Promise.all(
      candidateIds.slice(0, 10).map((cid) =>
        fetch(`${config.services.readModel}/admit-cards/${cid}`, { headers: asCandidate(cid) })
      )
    );
    assert.ok(statusChecks.every((r) => r.status === 200 || r.status === 404));

    await pollUntil(async () => {
      const cnt = await prisma.admitCard.count({ where: { status: 'VALID' } });
      return cnt === 40;
    }, 15000, 'all 40 admit cards VALID');
    const validPerCandidate = await prisma.admitCard.groupBy({
      by: ['candidateId'],
      where: { status: 'VALID' },
      _count: { _all: true },
    });
    assert.equal(validPerCandidate.length, 40, 'Every candidate must have a valid admit card (no gaps)');
    assert.ok(validPerCandidate.every((c) => c._count._all === 1), 'No candidate may hold two valid admit cards (no duplicates)');
    console.log('PASS Scenarios 4 & 6: Admit cards finished with zero gaps after worker kill + concurrent reads');
  }

  if (TARGET === 'all' || TARGET === '3') {
    const beforeOther = await prisma.allocation.findMany({
      where: { centreId: { not: 'CTR-01' } },
      select: { candidateId: true, centreId: true, seatNumber: true },
      orderBy: { candidateId: 'asc' },
    });
    const oldCard = await prisma.admitCard.findFirst({ where: { centreId: 'CTR-01' } });
    const displaced = (
      await prisma.allocation.findMany({ where: { centreId: 'CTR-01', status: 'ACTIVE' }, select: { candidateId: true } })
    ).map((a) => a.candidateId);
    assert.ok(displaced.length > 0, 'Scenario 3 needs candidates at the cancelled centre');
    await fetch(`${config.services.allocation}/centres/CTR-01/cancel`, { method: 'POST' });
    const afterOther = await prisma.allocation.findMany({
      where: { centreId: { not: 'CTR-01' }, candidateId: { in: beforeOther.map((r) => r.candidateId) } },
      select: { candidateId: true, centreId: true, seatNumber: true },
      orderBy: { candidateId: 'asc' },
    });
    assert.deepEqual(beforeOther, afterOther, 'Non-cancelled centre candidates must not move');

    const moved = await prisma.allocation.findMany({ where: { candidateId: { in: displaced }, status: 'ACTIVE' } });
    assert.equal(moved.length, displaced.length, 'Every displaced candidate must hold a new seat');
    assert.ok(moved.every((a) => a.centreId !== 'CTR-01'), 'No one may stay at the cancelled centre');
    await pollUntil(async () => {
      const cards = await prisma.admitCard.findMany({ where: { candidateId: { in: displaced }, status: 'VALID' } });
      return cards.length === displaced.length && cards.every((c) => c.centreId !== 'CTR-01');
    }, 15000, 'reissued admit cards for every displaced candidate');
    await pollUntil(async () => {
      const n = await prisma.notification.groupBy({
        by: ['candidateId'],
        where: { candidateId: { in: displaced }, channel: 'SMS', eventKey: { startsWith: 'CENTRE_REALLOC' } },
        _count: { _all: true },
      });
      return n.length === displaced.length;
    }, 10000, 'every displaced candidate notified');
    const notified = await prisma.notification.groupBy({
      by: ['candidateId'],
      where: { candidateId: { in: displaced }, channel: 'SMS', eventKey: { startsWith: 'CENTRE_REALLOC' } },
      _count: { _all: true },
    });
    assert.ok(notified.every((n) => n._count._all === 1), 'Each displaced candidate is notified exactly once');
    const bystanders = await prisma.notification.count({
      where: { candidateId: { notIn: displaced }, eventKey: { startsWith: 'CENTRE_REALLOC' } },
    });
    assert.equal(bystanders, 0, 'Candidates who did not move must not be notified');

    if (oldCard) {
      await pollUntil(async () => {
        const qr = await fetch(`${config.services.readModel}/qr/${oldCard.qrToken}`).then(
          (r) => r.json() as Promise<{ valid: boolean }>
        );
        return qr.valid === false;
      }, 10000, 'old QR invalidated');
    }
    console.log(`PASS Scenario 3: ${displaced.length} displaced candidates moved, reissued and notified once; others untouched; old QR invalid`);
  }

  if (TARGET === 'all' || TARGET === '5') {
    const cid = candidateIds[1];
    const cardBefore = await prisma.admitCard.findFirst({ where: { candidateId: cid }, orderBy: { version: 'desc' } });
    await fetch(`${config.services.application}/candidates/${cid}/photo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...asCandidate(cid) },
      body: JSON.stringify({ photoData: 'updated-photo-bytes' }),
    });
    await pollUntil(async () => {
      const card = await prisma.admitCard.findFirst({
        where: { candidateId: cid },
        orderBy: { version: 'desc' },
      });
      return Boolean(card && card.version >= 2 && card.status === 'VALID');
    }, 10000, 'photo update admit card v2 VALID');
    if (cardBefore) {
      const old = await prisma.admitCard.findUnique({ where: { id: cardBefore.id } });
      assert.equal(old?.status, 'INVALIDATED', 'Superseded admit card must be INVALIDATED');
      await pollUntil(async () => {
        const qr = await fetch(`${config.services.readModel}/qr/${cardBefore.qrToken}`).then(
          (r) => r.json() as Promise<{ valid: boolean }>
        );
        return qr.valid === false;
      }, 10000, 'superseded QR shows invalid');
    }
    console.log('PASS Scenario 5: Photo update regenerated single card with priority');
  }

  if (TARGET === 'all' || ['7', '8', '15', '16'].includes(TARGET)) {
    const allocs = await prisma.allocation.findMany({ where: { status: 'ACTIVE' } });
    const sheets = allocs.map((a, idx) => ({
      candidateId: a.candidateId,
      shiftId: a.shiftId,
      imageChecksum: `chk-${SEED}-${a.candidateId}`,
      isCorrupt: idx === 0,
      isUnreadable: idx === 1,
      responses: {
        '1': rng() < 0.8 ? 'A' : 'B',
        '2': rng() < 0.7 ? 'B' : 'C',
        '3': 'C',
        '4': 'D',
        '5': 'A',
      },
    }));

    const batchChecksum = `batch-${SEED}-main`;
    await fetch(`${config.services.simulators}/scanning-hub/upload-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hubId: 'HUB-01', batchChecksum, sheets, breakAfterChunk0: true }),
    });
    const resumeRes = await fetch(`${config.services.simulators}/scanning-hub/upload-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hubId: 'HUB-01', batchChecksum, sheets, breakAfterChunk0: false, uploadTwice: true }),
    }).then((r) => r.json() as Promise<{ duplicateBatchDeduplicated: boolean }>);
    assert.equal(resumeRes.duplicateBatchDeduplicated, true);

    await pollUntil(async () => {
      const cnt = await prisma.score.count();
      return cnt >= 38;
    }, 15000, '38 readable sheets scored without waiting for review queue');
    // Invariant 4: the broken upload, its resume and the duplicate batch leave
    // exactly one sheet per uploaded image.
    const storedSheets = await prisma.answerSheet.count({
      where: { imageChecksum: { in: sheets.map((x) => x.imageChecksum) } },
    });
    assert.equal(storedSheets, sheets.length, 'Every uploaded sheet is stored exactly once');

    // Scenario 16: the corrupt sheet is set aside and someone is told, once.
    const corruptSheet = await prisma.answerSheet.findFirstOrThrow({
      where: { imageChecksum: sheets[0].imageChecksum },
    });
    assert.equal(corruptSheet.status, 'CORRUPT', 'Corrupt image must be set aside, not scored');
    await pollUntil(async () => {
      const r = await fetch(`${config.services.notification}/alerts`);
      const { alerts } = (await r.json()) as { alerts: Array<{ eventKey: string }> };
      return alerts.filter((a) => a.eventKey === `CORRUPT_SHEET_${corruptSheet.id}`).length === 1;
    }, 10000, 'operations alert raised for the corrupt sheet');

    // Invariant 4: a sheet for a shift the candidate does not sit is flagged, not scored.
    const misfiled = allocs[3];
    const otherShift = shifts.find((x) => x.id !== misfiled.shiftId)!.id;
    const misfiledChecksum = `chk-${SEED}-${misfiled.candidateId}-wrong-shift`;
    await fetch(`${config.services.simulators}/scanning-hub/upload-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hubId: 'HUB-02',
        batchChecksum: `batch-${SEED}-wrong-shift`,
        sheets: [{ candidateId: misfiled.candidateId, shiftId: otherShift, imageChecksum: misfiledChecksum, responses: { '1': 'A' } }],
      }),
    });
    await pollUntil(async () => {
      const sh = await prisma.answerSheet.findUnique({ where: { imageChecksum: misfiledChecksum } });
      return sh?.status === 'WRONG_SHIFT';
    }, 10000, 'sheet for a shift the candidate does not sit flagged WRONG_SHIFT');
    const misfiledScores = await prisma.score.count({ where: { candidateId: misfiled.candidateId } });
    assert.equal(misfiledScores, 1, 'Only the sheet for the allocated shift is scored');

    const absentTarget = allocs[2];
    await fetch(`${config.services.scoring}/attendance/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        records: [
          {
            candidateId: absentTarget.candidateId,
            shiftId: absentTarget.shiftId,
            centreId: absentTarget.centreId,
            status: 'ABSENT',
            recordedAt: new Date().toISOString(),
          },
        ],
      }),
    });
    const flagged = await prisma.answerSheet.findUnique({
      where: { candidateId_shiftId: { candidateId: absentTarget.candidateId, shiftId: absentTarget.shiftId } },
    });
    assert.equal(flagged?.status, 'FLAGGED_ABSENT');

    const blockedPub = await fetch(`${config.services.scoring}/results/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Should fail' }),
    });
    assert.equal(blockedPub.status, 409, 'Publication gate must block while NEEDS_REVIEW remains');

    const rq = await prisma.reviewQueue.findFirst({ where: { status: 'OPEN' } });
    if (rq) {
      await fetch(`${config.services.scoring}/review-queue/${rq.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'A' } }),
      });
    }
    await pollUntil(async () => {
      const cnt = await prisma.answerSheet.count({ where: { status: { in: ['PENDING', 'NEEDS_REVIEW'] } } });
      return cnt === 0;
    }, 10000, 'all non-corrupt/non-absent sheets scored');
    console.log('PASS Scenarios 7, 8, 15, 16: Resumable upload, review queue, late absent flag, corrupt poison-pill');
  }

  if (TARGET === 'all' || TARGET === '9') {
    const obj = await fetch(`${config.services.application}/objections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        candidateId: candidateIds[3],
        shiftId: 'S1',
        questionNo: 2,
        proposedAnswer: 'C',
        reason: 'Both B and C are valid',
      }),
    }).then((r) => r.json() as Promise<{ id: string }>);

    await Promise.all([
      fetch(`${config.services.application}/objections/${obj.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'UPHELD' }),
      }),
      fetch(`${config.services.application}/objections/${obj.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'UPHELD' }),
      }),
    ]);
    const objLedger = await fetch(`${config.services.application}/candidates/${candidateIds[3]}/ledger`, {
      headers: asCandidate(candidateIds[3]),
    }).then((r) => r.json() as Promise<{ entries: Array<{ entryType: string; referenceId: string }> }>);
    const forThis = (t: string) => objLedger.entries.filter((e) => e.entryType === t && e.referenceId === obj.id).length;
    assert.equal(forThis('OBJECTION_FEE'), 1, 'Objection fee charged exactly once');
    assert.equal(forThis('OBJECTION_REFUND'), 1, 'Upheld objection refunded exactly once under concurrent resolves');
    console.log('PASS Scenario 9: Upheld objection charged once and refunded exactly once');
  }

  if (TARGET === 'all' || TARGET === '10' || TARGET === '11') {
    const revisedKey: Record<string, string[]> = {
      '1': ['A'],
      '2': ['B', 'C'],
      '3': ['DROPPED'],
      '4': ['D'],
      '5': ['A'],
    };
    const tempScoringWorker = spawn('pnpm', ['exec', 'tsx', 'services/scoring-service/src/worker.ts'], { stdio: 'ignore' });
    await fetch(`${config.services.scoring}/answer-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shiftId: 'S1', version: 2, keyType: 'REVISED', answers: revisedKey }),
    });
    // While S1 is being re-scored the gate must be shut (last year's failure).
    const midRescorePub = await fetch(`${config.services.scoring}/results/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Should be blocked mid-rescore' }),
    });
    assert.equal(midRescorePub.status, 409, 'Publication must be blocked while re-scoring is in flight');
    await sleep(150);
    tempScoringWorker.kill('SIGKILL');

    await pollUntil(async () => {
      const v2Count = await prisma.score.count({ where: { shiftId: 'S1', answerKeyVersion: 2 } });
      const totalS1 = await prisma.score.count({ where: { shiftId: 'S1' } });
      return v2Count === totalS1 && totalS1 > 0;
    }, 15000, 'all S1 sheets rescored with key v2');

    // A late/retried job from before the revision must not drag marks back to v1.
    const s1Score = await prisma.score.findFirstOrThrow({ where: { shiftId: 'S1' } });
    const scoringQueue = createQueue(QUEUES.SCORING);
    await scoringQueue.add(
      'score-sheet',
      { sheetId: s1Score.sheetId, candidateId: s1Score.candidateId, shiftId: 'S1', answerKeyVersion: 1 },
      { jobId: `stale-replay-${SEED}-${Date.now()}` }
    );
    await sleep(1500);
    const afterReplay = await prisma.score.findUniqueOrThrow({ where: { id: s1Score.id } });
    assert.equal(afterReplay.answerKeyVersion, 2, 'Stale scoring job must not overwrite revised-key marks');
    assert.equal(afterReplay.rawMarks, s1Score.rawMarks, 'Stale scoring job must not change marks');
    await scoringQueue.close();
    const trace = afterReplay.scoreTrace as Record<string, unknown>;
    assert.ok(trace && Object.keys(trace).length > 0, 'Every rescored mark carries a trace of how it was computed');
    console.log('PASS Scenarios 10 & 11: Revised key re-scoring survived worker crash');
  }

  if (TARGET === 'all' || ['12', '13', '14', '17', '18'].includes(TARGET)) {
    // Scenario 17: an old producer (v1) and a new one (v2) emit the same
    // event type side by side. Use a real allocation so the projection is
    // checkable, and repeat its true values so no data changes.
    const real = await prisma.allocation.findFirstOrThrow({ where: { status: 'ACTIVE' }, orderBy: { candidateId: 'asc' } });
    const base = { candidateId: real.candidateId, centreId: real.centreId, shiftId: real.shiftId, seatNumber: real.seatNumber };
    const v1 = buildEvent('scenario-runner', 'CandidateAllocated', { ...base, isGroundFloor: real.isGroundFloor }, 1);
    const v2 = buildEvent(
      'scenario-runner',
      'CandidateAllocated',
      { ...base, seatType: real.isGroundFloor ? 'GROUND_FLOOR' : 'REGULAR', scribeAssigned: false },
      2
    );
    await publishEventToStream(v1);
    await publishEventToStream(v2);
    await pollUntil(async () => {
      const done = await prisma.readProcessedEvent.count({ where: { eventId: { in: [v1.eventId, v2.eventId] } } });
      return done >= 2;
    }, 10000, 'read model consumed both v1 and v2 events');
    const view = await prisma.admitCardView.findUniqueOrThrow({ where: { candidateId: real.candidateId } });
    assert.equal(view.centreId, real.centreId, 'v1/v2 events projected to the same centre');
    assert.equal(view.seatNumber, real.seatNumber, 'v1/v2 events projected to the same seat');

    await fetch(`${config.services.simulators}/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ smsDropNextCount: 5, downDepartments: ['DEPT-01'] }),
    });

    // Every shift needs a final key before publication. S2 had no objections
    // upheld, so its final key has the same answers as the provisional one.
    if (!(await prisma.answerKey.findFirst({ where: { shiftId: 'S2', isActive: true, keyType: 'REVISED' } }))) {
      await fetch(`${config.services.scoring}/answer-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shiftId: 'S2', version: 2, keyType: 'REVISED', answers: baseKey }),
      });
    }
    await pollUntil(async () => {
      const cnt = await prisma.answerSheet.count({ where: { status: { in: ['PENDING', 'NEEDS_REVIEW'] } } });
      return cnt === 0;
    }, 15000, 'all sheets scored against final keys');

    const normRes = await fetch(`${config.services.scoring}/normalisation/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Scenario 14 fault: S2's normalisation is wrong (found after publication).
      body: JSON.stringify({ reason: 'Final normalisation v1', injectShiftOffset: { S2: 3 } }),
    });
    assert.equal(normRes.status, 200, 'Normalisation should run once scoring is complete');

    const clk = await fetch(`${config.services.application}/clock`).then((r) => r.json() as Promise<{ virtualNow: string }>);
    const futurePublishAt = new Date(new Date(clk.virtualNow).getTime() + 60000).toISOString();

    const pubRes = await fetch(`${config.services.scoring}/results/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publishAt: futurePublishAt, reason: 'Initial publication' }),
    });
    assert.equal(pubRes.status, 200, `Publication should pass the gate: ${await pubRes.clone().text()}`);

    const sampleScore = await prisma.score.findFirstOrThrow();
    const sampleCand = sampleScore.candidateId;
    await pollUntil(async () => {
      const cnt = await prisma.resultView.count({ where: { candidateId: sampleCand } });
      return cnt > 0;
    }, 15000, 'read_svc result_views populated');

    const prePub = await fetch(`${config.services.readModel}/results/${sampleCand}`, {
      headers: asCandidate(sampleCand),
    });
    assert.equal(prePub.status, 403, 'Result must not be visible before announced minute');

    // Invariant 6 also covers SMS and department webhooks: give the
    // dispatcher a few ticks, then check nothing left before publishAt.
    await pollUntil(async () => (await prisma.notification.count({ where: { eventKey: 'RESULT_REV_1' } })) > 0, 10000, 'result notifications recorded');
    await sleep(2500);
    const leakedSms = await prisma.notification.count({
      where: { eventKey: 'RESULT_REV_1', status: { not: 'SCHEDULED' } },
    });
    assert.equal(leakedSms, 0, 'No result SMS may be sent before the announced minute');
    const leakedDept = await prisma.departmentDelivery.count({
      where: { revisionNumber: 1, status: { notIn: ['SCHEDULED'] } },
    });
    assert.equal(leakedDept, 0, 'No department webhook may be sent before the announced minute');

    await fetch(`${config.services.application}/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ advanceMs: 120000 }),
    });
    const postPub = await fetch(`${config.services.readModel}/results/${sampleCand}`, {
      headers: asCandidate(sampleCand),
    });
    assert.equal(postPub.status, 200, 'Result must be visible after announced minute');

    await pollUntil(async () => {
      await fetch(`${config.services.notification}/notifications/reconcile-sms`, { method: 'POST' });
      const silent = await prisma.notification.count({ where: { channel: 'SMS', status: 'FAILED_SILENT' } });
      const wa = await prisma.notification.count({ where: { channel: 'WHATSAPP', status: 'DELIVERED' } });
      return silent >= 1 && wa >= silent;
    }, 20000, 'silently dropped SMS reached via WhatsApp');
    const silent = await prisma.notification.findMany({ where: { channel: 'SMS', status: 'FAILED_SILENT' } });
    await pollUntil(async () => {
      const wa = await prisma.notification.findMany({ where: { channel: 'WHATSAPP', status: 'DELIVERED' } });
      return silent.every((s) => wa.some((w) => w.candidateId === s.candidateId && w.eventKey === s.eventKey));
    }, 20000, 'every silently dropped SMS has a delivered WhatsApp for the same message');
    const whatsapps = await prisma.notification.findMany({ where: { channel: 'WHATSAPP' } });
    assert.ok(
      whatsapps.every((w) => silent.some((s) => s.candidateId === w.candidateId && s.eventKey === w.eventKey)),
      'WhatsApp is used only for candidates the SMS did not reach (no duplicate reach)'
    );

    await fetch(`${config.services.scoring}/normalisation/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'S2 normalisation corrected' }),
    });
    const rev2Res = await fetch(`${config.services.scoring}/results/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Revision 2: S2 normalisation corrected' }),
    });
    assert.equal(rev2Res.status, 200, `Corrected revision must publish: ${await rev2Res.clone().text()}`);

    const rev1Ranks = await prisma.meritList.findMany({ where: { revisionNumber: 1 } });
    const rev2Ranks = await prisma.meritList.findMany({ where: { revisionNumber: 2 } });
    assert.equal(rev2Ranks.length, rev1Ranks.length, 'Revision 2 ranks every candidate revision 1 did');
    const changed = rev2Ranks.filter((r) => rev1Ranks.find((o) => o.candidateId === r.candidateId)?.rank !== r.rank);
    assert.ok(changed.length > 0, 'The S2 correction must change some ranks');

    // Invariant 7: the candidate sees both revisions and the reason.
    const mover = changed[0].candidateId;
    await pollUntil(async () => {
      const r = await fetch(`${config.services.readModel}/results/${mover}`, { headers: asCandidate(mover) });
      if (r.status !== 200) return false;
      const body = (await r.json()) as { latest: { revisionNumber: number; reason: string }; revisions: unknown[] };
      return body.latest.revisionNumber === 2 && body.latest.reason.includes('S2 normalisation corrected') && body.revisions.length === 2;
    }, 15000, 'candidate sees revision 2, its reason and the earlier revision');

    // Keep DEPT-01 down until its revision 2 delivery has actually failed.
    await pollUntil(async () => {
      const d = await prisma.departmentDelivery.findFirst({ where: { departmentId: 'DEPT-01', revisionNumber: 2 } });
      return Boolean(d && d.status === 'FAILED' && d.attempts >= 1);
    }, 15000, 'DEPT-01 revision 2 delivery failed while the endpoint was down');
    await fetch(`${config.services.simulators}/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downDepartments: [] }),
    });
    await fetch(`${config.services.notification}/departments/retry-failed`, { method: 'POST' });
    await pollUntil(async () => {
      const d = await fetch(`${config.services.simulators}/departments/DEPT-01/received`).then(
        (r) => r.json() as Promise<{ deliveries: Array<{ payload: { revisionNumber?: number } }> }>
      );
      return d.deliveries.some((x) => x.payload?.revisionNumber === 2);
    }, 10000, 'DEPT-01 received the signed revision 2 webhook after recovery');
    await pollUntil(async () => {
      const rows = await prisma.departmentDelivery.findMany({ where: { departmentId: 'DEPT-01', revisionNumber: 2 } });
      return rows.length > 0 && rows.every((d) => d.status === 'DELIVERED');
    }, 10000, 'DEPT-01 revision 2 delivery recorded as delivered');
    const dept01 = await prisma.departmentDelivery.findMany({ where: { departmentId: 'DEPT-01', revisionNumber: 2 } });
    assert.ok(dept01.every((d) => d.attempts > 1), 'DEPT-01 delivery succeeded only after retrying past the outage');

    const beforeRebuild = await prisma.meritList.findMany({
      select: { candidateId: true, rank: true, normalisedMarks: true },
      orderBy: [{ revisionNumber: 'asc' }, { rank: 'asc' }],
    });
    await prisma.meritList.deleteMany();
    await fetch(`${config.services.scoring}/merit/rebuild`, { method: 'POST' });
    const afterRebuild = await prisma.meritList.findMany({
      select: { candidateId: true, rank: true, normalisedMarks: true },
      orderBy: [{ revisionNumber: 'asc' }, { rank: 'asc' }],
    });
    assert.deepEqual(beforeRebuild, afterRebuild, 'Rebuilt merit list must match published one exactly');

    console.log('PASS Scenarios 12, 13, 14, 17, 18: Publication gate, SMS->WhatsApp, Rev 2 + Dept recovery, v1/v2 events, Merit rebuild');
  }

  if (TARGET === 'all' || TARGET === 'privacy') {
    // Invariant 10: nobody sees another candidate's details, photo, card or result.
    const [a, b] = candidateIds;
    const probes: Array<[string, string]> = [
      ['candidate', `${config.services.application}/candidates/${b}`],
      ['ledger', `${config.services.application}/candidates/${b}/ledger`],
      ['admit card', `${config.services.readModel}/admit-cards/${b}`],
      ['admit PDF', `${config.services.readModel}/admit-cards/${b}/download`],
      ['result', `${config.services.readModel}/results/${b}`],
    ];
    for (const [label, url] of probes) {
      const other = await realFetch(url, { headers: asCandidate(a) });
      assert.equal(other.status, 403, `Candidate A must not read B's ${label}`);
      const anon = await realFetch(url);
      assert.equal(anon.status, 401, `Anonymous request must not read ${label}`);
      const spoofed = await realFetch(url, { headers: { 'x-role': 'admin', 'x-user-id': b } });
      assert.equal(spoofed.status, 401, `Spoofed x-role header must not read ${label}`);
    }
    const listAsCandidate = await realFetch(`${config.services.application}/candidates`, { headers: asCandidate(a) });
    assert.equal(listAsCandidate.status, 403, 'Candidate must not list candidates');
    const forgedToken = await realFetch(`${config.services.application}/candidates`, {
      headers: { Authorization: `Bearer ${OPERATOR_AUTH.slice(7, -4)}AAAA` },
    });
    assert.equal(forgedToken.status, 401, 'Tampered token must be rejected');
    const clockAsCandidate = await realFetch(`${config.services.application}/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...asCandidate(a) },
      body: JSON.stringify({ advanceMs: 1 }),
    });
    assert.equal(clockAsCandidate.status, 403, 'Candidate must not move the clock');
    const s3Anon = await realFetch(`${config.services.simulators}/s3/parikshahub/photos/${a}-v1.png`);
    assert.equal(s3Anon.status, 403, 'Object store must refuse unsigned reads');
    const notifs = await realFetch(`${config.services.notification}/notifications?candidateId=${b}`, {
      headers: asCandidate(a),
    }).then((r) => r.json() as Promise<{ notifications: Array<{ candidateId: string }> }>);
    assert.ok(notifs.notifications.every((n) => n.candidateId === a), "Candidate must only see their own notifications");
    console.log('PASS Invariant 10: candidate isolation, no anonymous/spoofed access, signed callbacks, private object store');
  }

  await checkAllInvariants();
  console.log('\nALL SCENARIOS & INVARIANTS PASSED!');
}

runScenarios()
  .then(async () => {
    await prisma.$disconnect();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('Scenario failed:', err);
    await prisma.$disconnect();
    process.exit(1);
  });
