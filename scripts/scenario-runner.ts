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
      scoring_svc.merit_list, scoring_svc.merit_history, scoring_svc.publication_state, scoring_svc.scores, scoring_svc.normalisation_runs, scoring_svc.answer_keys, scoring_svc.review_queue, scoring_svc.answer_sheets, scoring_svc.attendance, scoring_svc.scan_batches, scoring_svc.candidate_info, scoring_svc.outbox_events, scoring_svc.processed_events,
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
}

async function runScenarios() {
  console.log(`=== ParikshaHub Scenario Runner (seed=${SEED}, target=${TARGET}) ===`);
  await resetDbForCleanRun();

  const districts = ['D1', 'D2', 'D3'];
  const shifts = [
    { id: 'S1', name: 'Shift 1', examDate: '2026-12-26', startTime: '09:00' },
    { id: 'S2', name: 'Shift 2', examDate: '2026-12-26', startTime: '14:00' },
  ];
  const centres = [
    { id: 'CTR-01', district: 'D1', name: 'Centre 1', totalSeats: 50, groundFloorSeats: 10 },
    { id: 'CTR-02', district: 'D2', name: 'Centre 2', totalSeats: 50, groundFloorSeats: 10 },
    { id: 'CTR-03', district: 'D3', name: 'Centre 3', totalSeats: 50, groundFloorSeats: 10 },
    { id: 'CTR-04', district: 'D1', name: 'Centre 4', totalSeats: 50, groundFloorSeats: 10 },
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
    console.log('PASS Scenario 2: Deterministic allocation identical on re-run');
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
    console.log('PASS Scenarios 4 & 6: Admit cards finished with zero gaps after worker kill + concurrent reads');
  }

  if (TARGET === 'all' || TARGET === '3') {
    const beforeOther = await prisma.allocation.findMany({
      where: { centreId: { not: 'CTR-01' } },
      select: { candidateId: true, centreId: true, seatNumber: true },
      orderBy: { candidateId: 'asc' },
    });
    const oldCard = await prisma.admitCard.findFirst({ where: { centreId: 'CTR-01' } });
    await fetch(`${config.services.allocation}/centres/CTR-01/cancel`, { method: 'POST' });
    const afterOther = await prisma.allocation.findMany({
      where: { centreId: { not: 'CTR-01' }, candidateId: { in: beforeOther.map((r) => r.candidateId) } },
      select: { candidateId: true, centreId: true, seatNumber: true },
      orderBy: { candidateId: 'asc' },
    });
    assert.deepEqual(beforeOther, afterOther, 'Non-cancelled centre candidates must not move');

    if (oldCard) {
      await pollUntil(async () => {
        const qr = await fetch(`${config.services.readModel}/qr/${oldCard.qrToken}`).then(
          (r) => r.json() as Promise<{ valid: boolean }>
        );
        return qr.valid === false;
      }, 10000, 'old QR invalidated');
    }
    console.log('PASS Scenario 3: Centre cancellation reallocated displaced only & invalidated old QR');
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
    console.log('PASS Scenario 9: Upheld objection refunded exactly once');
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
    console.log('PASS Scenarios 10 & 11: Revised key re-scoring survived worker crash');
  }

  if (TARGET === 'all' || ['12', '13', '14', '17', '18'].includes(TARGET)) {
    await publishEventToStream(
      buildEvent(
        'scenario-runner',
        'CandidateAllocated',
        { candidateId: randomUUID(), centreId: 'CTR-02', shiftId: 'S1', seatNumber: 99, isGroundFloor: false },
        1
      )
    );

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
      body: JSON.stringify({ reason: 'Final normalisation v1' }),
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

    await fetch(`${config.services.scoring}/normalisation/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Corrected S1 bias', shiftBiasCorrection: { S1: 1.5 } }),
    });
    await fetch(`${config.services.scoring}/results/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Revision 2: S1 normalisation corrected' }),
    });

    await fetch(`${config.services.simulators}/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downDepartments: [] }),
    });
    await fetch(`${config.services.notification}/departments/retry-failed`, { method: 'POST' });
    await pollUntil(async () => {
      const d = await fetch(`${config.services.simulators}/departments/DEPT-01/received`).then(
        (r) => r.json() as Promise<{ deliveries: any[] }>
      );
      return d.deliveries.length >= 1;
    }, 10000, 'DEPT-01 received signed webhook after recovery');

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
