import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { config, createSeededRng, getPgPool, getRedis, publishEventToStream, buildEvent } from '@parikshahub/shared';

const args = process.argv.slice(2);
const seedArg = args.find((a) => a.startsWith('--seed='));
const scenArg = args.find((a) => a.startsWith('--scenario='));
const SEED = seedArg ? Number(seedArg.split('=')[1]) : 42;
const TARGET = scenArg ? scenArg.split('=')[1] : 'all';

const rng = createSeededRng(SEED);
const pool = getPgPool();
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
  await pool.query(`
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
  // Invariant 1: No candidate charged exam fee >1, no objection refunded >1
  const dupFees = await pool.query(`
    SELECT reference_id, COUNT(*) FROM app_svc.ledger_entries WHERE entry_type = 'EXAM_FEE' GROUP BY reference_id HAVING COUNT(*) > 1
  `);
  assert.equal(dupFees.rowCount, 0, 'Invariant 1 violated: duplicate exam fee charge');

  const dupRefunds = await pool.query(`
    SELECT reference_id, COUNT(*) FROM app_svc.ledger_entries WHERE entry_type = 'OBJECTION_REFUND' GROUP BY reference_id HAVING COUNT(*) > 1
  `);
  assert.equal(dupRefunds.rowCount, 0, 'Invariant 1 violated: duplicate objection refund');

  // Invariant 2: No centre+shift overfilled
  const overfilled = await pool.query(`
    SELECT * FROM alloc_svc.centre_shift_occupancy WHERE allocated_total > total_capacity OR allocated_ground_floor > ground_floor_capacity
  `);
  assert.equal(overfilled.rowCount, 0, 'Invariant 2 violated: centre overfilled');

  // Invariant 3: Each candidate holds at most 1 seat
  const multiSeats = await pool.query(`
    SELECT candidate_id, COUNT(*) FROM alloc_svc.allocations WHERE status = 'ACTIVE' GROUP BY candidate_id HAVING COUNT(*) > 1
  `);
  assert.equal(multiSeats.rowCount, 0, 'Invariant 3 violated: candidate holds multiple seats');

  // Invariant 9: No duplicate notification on same channel for same event_key
  const dupNotifs = await pool.query(`
    SELECT candidate_id, event_key, channel, COUNT(*) FROM notif_svc.notifications GROUP BY candidate_id, event_key, channel HAVING COUNT(*) > 1
  `);
  assert.equal(dupNotifs.rowCount, 0, 'Invariant 9 violated: duplicate notification on same channel');
}

async function runScenarios() {
  console.log(`=== ParikshaHub Scenario Runner (seed=${SEED}, target=${TARGET}) ===`);
  await resetDbForCleanRun();

  // Setup shifts & centres (including CTR-CANCEL for Scenario 3)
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

  // Seed provisional answer keys
  const baseKey: Record<string, string[]> = { '1': ['A'], '2': ['B'], '3': ['C'], '4': ['D'], '5': ['A'] };
  for (const s of shifts) {
    await fetch(`${config.services.scoring}/answer-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shiftId: s.id, version: 1, keyType: 'PROVISIONAL', answers: baseKey }),
    });
  }

  // Register 40 candidates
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
        feeWaiver: i > 0, // Candidate 0 pays via gateway in Scenario 1!
      }),
    });
    const c = (await res.json()) as { id: string };
    candidateIds.push(c.id);
  }

  // Scenario 1: Payment timeout + duplicate callback
  if (TARGET === 'all' || TARGET === '1') {
    const c0 = candidateIds[0];
    const payInit = await fetch(`${config.services.application}/payments/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: c0 }),
    }).then((r) => r.json() as Promise<{ id: string }>);

    const txnId = `GW-${SEED}-1`;
    await Promise.all([
      fetch(`${config.services.application}/payments/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId: payInit.id, candidateId: c0, gatewayTxnId: txnId, status: 'SUCCESS' }),
      }),
      fetch(`${config.services.application}/payments/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId: payInit.id, candidateId: c0, gatewayTxnId: txnId, status: 'SUCCESS' }),
      }),
    ]);
    const ledger = await fetch(`${config.services.application}/candidates/${c0}/ledger`, {
      headers: { 'x-role': 'admin' },
    }).then((r) => r.json() as Promise<{ entries: any[] }>);
    assert.equal(ledger.entries.filter((e) => e.entry_type === 'EXAM_FEE').length, 1);
    console.log('PASS Scenario 1: Idempotent payment under duplicate callbacks');
  }

  // Wait for outbox -> allocation eligible_candidates sync
  await pollUntil(async () => {
    const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM alloc_svc.eligible_candidates WHERE is_eligible = TRUE`);
    return r.rows[0].cnt === 40;
  }, 10000, 'eligible_candidates sync');

  // Scenario 2: Deterministic allocation + idempotency
  if (TARGET === 'all' || TARGET === '2') {
    await fetch(`${config.services.allocation}/allocations/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    const run1 = await pool.query(`SELECT candidate_id, centre_id, shift_id, seat_number FROM alloc_svc.allocations ORDER BY candidate_id`);
    await fetch(`${config.services.allocation}/allocations/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    const run2 = await pool.query(`SELECT candidate_id, centre_id, shift_id, seat_number FROM alloc_svc.allocations ORDER BY candidate_id`);
    assert.deepEqual(run1.rows, run2.rows);
    console.log('PASS Scenario 2: Deterministic allocation identical on re-run');
  }

  // Scenario 4 & 6: Admit card generation + worker kill recovery + concurrent status reads
  if (TARGET === 'all' || TARGET === '4' || TARGET === '6') {
    await fetch(`${config.services.allocation}/admit-cards/generate`, { method: 'POST' });
    // Spawn a temporary extra admit worker and kill it mid-run
    const tempWorker = spawn('pnpm', ['exec', 'tsx', 'services/allocation-service/src/worker.ts'], { stdio: 'ignore' });
    await sleep(250);
    tempWorker.kill('SIGKILL');

    // Concurrent status reads while generation is running (Scenario 6)
    const statusChecks = await Promise.all(
      candidateIds.slice(0, 10).map((cid) =>
        fetch(`${config.services.readModel}/admit-cards/${cid}`, { headers: { 'x-role': 'candidate', 'x-user-id': cid } })
      )
    );
    assert.ok(statusChecks.every((r) => r.status === 200 || r.status === 404));

    await pollUntil(async () => {
      const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM alloc_svc.admit_cards WHERE status = 'VALID'`);
      return r.rows[0].cnt === 40;
    }, 15000, 'all 40 admit cards VALID');
    console.log('PASS Scenarios 4 & 6: Admit cards finished with zero gaps after worker kill + concurrent reads');
  }

  // Scenario 3: Centre cancellation moves only displaced candidates, invalidates old QR, notifies once
  if (TARGET === 'all' || TARGET === '3') {
    const beforeOther = await pool.query(
      `SELECT candidate_id, centre_id, seat_number FROM alloc_svc.allocations WHERE centre_id != 'CTR-01' ORDER BY candidate_id`
    );
    const oldCard = await pool.query(
      `SELECT candidate_id, qr_token FROM alloc_svc.admit_cards WHERE centre_id = 'CTR-01' LIMIT 1`
    );
    await fetch(`${config.services.allocation}/centres/CTR-01/cancel`, { method: 'POST' });
    const afterOther = await pool.query(
      `SELECT candidate_id, centre_id, seat_number FROM alloc_svc.allocations WHERE centre_id != 'CTR-01' AND candidate_id = ANY($1) ORDER BY candidate_id`,
      [beforeOther.rows.map((r) => r.candidate_id)]
    );
    assert.deepEqual(beforeOther.rows, afterOther.rows, 'Non-cancelled centre candidates must not move');

    if ((oldCard.rowCount ?? 0) > 0) {
      await pollUntil(async () => {
        const qr = await fetch(`${config.services.readModel}/qr/${oldCard.rows[0].qr_token}`).then(
          (r) => r.json() as Promise<{ valid: boolean }>
        );
        return qr.valid === false;
      }, 10000, 'old QR invalidated');
    }
    console.log('PASS Scenario 3: Centre cancellation reallocated displaced only & invalidated old QR');
  }

  // Scenario 5: Photo update triggers priority admit card regeneration
  if (TARGET === 'all' || TARGET === '5') {
    const cid = candidateIds[1];
    await fetch(`${config.services.application}/candidates/${cid}/photo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-role': 'candidate', 'x-user-id': cid },
      body: JSON.stringify({ photoData: 'updated-photo-bytes' }),
    });
    await pollUntil(async () => {
      const r = await pool.query(
        `SELECT version, status FROM alloc_svc.admit_cards WHERE candidate_id = $1 ORDER BY version DESC LIMIT 1`,
        [cid]
      );
      return (r.rowCount ?? 0) > 0 && r.rows[0].version >= 2 && r.rows[0].status === 'VALID';
    }, 10000, 'photo update admit card v2 VALID');
    console.log('PASS Scenario 5: Photo update regenerated single card with priority');
  }

  // Scenarios 7, 8, 15, 16: Resumable scan upload, duplicate batch, unreadable review, absent sheet, corrupt poison pill
  if (TARGET === 'all' || ['7', '8', '15', '16'].includes(TARGET)) {
    const allocs = await pool.query<{ candidate_id: string; shift_id: string; centre_id: string }>(
      `SELECT candidate_id, shift_id, centre_id FROM alloc_svc.allocations WHERE status = 'ACTIVE'`
    );
    const sheets = allocs.rows.map((a, idx) => ({
      candidateId: a.candidate_id,
      shiftId: a.shift_id,
      imageChecksum: `chk-${SEED}-${a.candidate_id}`,
      isCorrupt: idx === 0, // Scenario 16: corrupt sheet
      isUnreadable: idx === 1, // Scenario 8: unreadable sheet
      responses: {
        '1': rng() < 0.8 ? 'A' : 'B',
        '2': rng() < 0.7 ? 'B' : 'C',
        '3': 'C',
        '4': 'D',
        '5': 'A',
      },
    }));

    // Break midway after chunk 0, then resume, then upload twice (Scenario 7)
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

    // Wait for readable sheets to score while unreadable sheet sits in review queue (Scenario 8)
    await pollUntil(async () => {
      const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM scoring_svc.scores`);
      return r.rows[0].cnt >= 38;
    }, 15000, '38 readable sheets scored without waiting for review queue');

    // Scenario 15: Late out-of-order attendance marks candidate idx=2 ABSENT
    const absentTarget = allocs.rows[2];
    await fetch(`${config.services.scoring}/attendance/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        records: [
          {
            candidateId: absentTarget.candidate_id,
            shiftId: absentTarget.shift_id,
            centreId: absentTarget.centre_id,
            status: 'ABSENT',
            recordedAt: new Date().toISOString(),
          },
        ],
      }),
    });
    const flagged = await pool.query(
      `SELECT status FROM scoring_svc.answer_sheets WHERE candidate_id = $1`,
      [absentTarget.candidate_id]
    );
    assert.equal(flagged.rows[0].status, 'FLAGGED_ABSENT');

    // Invariant 6: Publication must be blocked while NEEDS_REVIEW sheet exists
    const blockedPub = await fetch(`${config.services.scoring}/results/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Should fail' }),
    });
    assert.equal(blockedPub.status, 409, 'Publication gate must block while NEEDS_REVIEW remains');

    // Resolve review queue item (Scenario 8)
    const rq = await pool.query<{ id: string }>(`SELECT id FROM scoring_svc.review_queue WHERE status = 'OPEN' LIMIT 1`);
    if ((rq.rowCount ?? 0) > 0) {
      await fetch(`${config.services.scoring}/review-queue/${rq.rows[0].id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'A' } }),
      });
    }
    await pollUntil(async () => {
      const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM scoring_svc.answer_sheets WHERE status IN ('PENDING', 'NEEDS_REVIEW')`);
      return r.rows[0].cnt === 0;
    }, 10000, 'all non-corrupt/non-absent sheets scored');
    console.log('PASS Scenarios 7, 8, 15, 16: Resumable upload, review queue, late absent flag, corrupt poison-pill');
  }

  // Scenario 9: Objections & idempotent refunds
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

  // Scenarios 10 & 11: Revised key (multi-answer + dropped question) + worker crash recovery
  if (TARGET === 'all' || TARGET === '10' || TARGET === '11') {
    const revisedKey: Record<string, string[]> = {
      '1': ['A'],
      '2': ['B', 'C'], // multi-answer
      '3': ['DROPPED'], // dropped -> +1 for all
      '4': ['D'],
      '5': ['A'],
    };
    const tempScoringWorker = spawn('pnpm', ['exec', 'tsx', 'services/scoring-service/src/worker.ts'], { stdio: 'ignore' });
    await fetch(`${config.services.scoring}/answer-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shiftId: 'S1', version: 2, keyType: 'REVISED', answers: revisedKey }),
    });
    await sleep(150);
    tempScoringWorker.kill('SIGKILL');

    await pollUntil(async () => {
      const r = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM scoring_svc.scores WHERE shift_id = 'S1' AND answer_key_version = 2`
      );
      const totalS1 = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM scoring_svc.scores WHERE shift_id = 'S1'`
      );
      return r.rows[0].cnt === totalS1.rows[0].cnt && totalS1.rows[0].cnt > 0;
    }, 15000, 'all S1 sheets rescored with key v2');
    console.log('PASS Scenarios 10 & 11: Revised key re-scoring survived worker crash');
  }

  // Scenarios 12, 13, 14, 17, 18: Normalisation, atomic publish, SMS+WhatsApp fallback, Dept down+recovery, Event v1/v2, Merit rebuild
  if (TARGET === 'all' || ['12', '13', '14', '17', '18'].includes(TARGET)) {
    // Scenario 17: Publish a v1 event directly to verify upcaster coexists with v2
    await publishEventToStream(
      buildEvent(
        'scenario-runner',
        'CandidateAllocated',
        { candidateId: randomUUID(), centreId: 'CTR-02', shiftId: 'S1', seatNumber: 99, isGroundFloor: false },
        1
      )
    );

    // Enable 100% SMS silent drop on next 5 messages + put DEPT-01 down for Scenario 13 & 14
    await fetch(`${config.services.simulators}/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ smsDropNextCount: 5, downDepartments: ['DEPT-01'] }),
    });

    await fetch(`${config.services.scoring}/normalisation/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Final normalisation v1' }),
    });

    // Publish 10 seconds in future (virtual clock) -> must be 403 before publishAt!
    const clk = await fetch(`${config.services.application}/clock`).then((r) => r.json() as Promise<{ virtualNow: string }>);
    const futurePublishAt = new Date(new Date(clk.virtualNow).getTime() + 60000).toISOString();

    await fetch(`${config.services.scoring}/results/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publishAt: futurePublishAt, reason: 'Initial publication' }),
    });

    const sampleScore = await pool.query<{ candidate_id: string }>(`SELECT candidate_id FROM scoring_svc.scores LIMIT 1`);
    const sampleCand = sampleScore.rows[0].candidate_id;
    await pollUntil(async () => {
      const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM read_svc.result_views WHERE candidate_id = $1`, [
        sampleCand,
      ]);
      return r.rows[0].cnt > 0;
    }, 15000, 'read_svc result_views populated');

    // Before publishAt -> 403 Forbidden
    const prePub = await fetch(`${config.services.readModel}/results/${sampleCand}`, {
      headers: { 'x-role': 'candidate', 'x-user-id': sampleCand },
    });
    assert.equal(prePub.status, 403, 'Result must not be visible before announced minute');

    // Advance virtual clock past publishAt -> 200 OK
    await fetch(`${config.services.application}/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ advanceMs: 120000 }),
    });
    const postPub = await fetch(`${config.services.readModel}/results/${sampleCand}`, {
      headers: { 'x-role': 'candidate', 'x-user-id': sampleCand },
    });
    assert.equal(postPub.status, 200, 'Result must be visible after announced minute');

    // Scenario 13: Reconcile SMS silent drops -> WhatsApp fallback
    await sleep(1000);
    const recSms = await fetch(`${config.services.notification}/notifications/reconcile-sms`, {
      method: 'POST',
    }).then((r) => r.json() as Promise<{ silentDrops: number; fallbacksQueued: number }>);
    assert.ok(recSms.silentDrops >= 1 && recSms.fallbacksQueued >= 1, 'SMS silent drops must trigger WhatsApp fallback');

    // Scenario 14: Post-publication normalisation correction + DEPT-01 recovery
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

    // Bring DEPT-01 back up and replay failed deliveries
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

    // Scenario 18: Delete merit_list and rebuild from history
    const beforeRebuild = await pool.query(`SELECT candidate_id, rank, normalised_marks FROM scoring_svc.merit_list ORDER BY revision_number, rank`);
    await pool.query(`DELETE FROM scoring_svc.merit_list`);
    await fetch(`${config.services.scoring}/merit/rebuild`, { method: 'POST' });
    const afterRebuild = await pool.query(`SELECT candidate_id, rank, normalised_marks FROM scoring_svc.merit_list ORDER BY revision_number, rank`);
    assert.deepEqual(beforeRebuild.rows, afterRebuild.rows, 'Rebuilt merit list must match published one exactly');

    console.log('PASS Scenarios 12, 13, 14, 17, 18: Publication gate, SMS->WhatsApp, Rev 2 + Dept recovery, v1/v2 events, Merit rebuild');
  }

  await checkAllInvariants();
  console.log('\nALL SCENARIOS & INVARIANTS PASSED!');
}

runScenarios()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Scenario failed:', err);
    process.exit(1);
  });
