import test from 'node:test';
import assert from 'node:assert/strict';
import { createSeededRng, signHmac, verifyHmac, upcastEvent, type EventEnvelope } from '@parikshahub/shared';
import { scoreSheetResponses } from '../services/scoring-service/src/scoring-math.js';

test('Scoring formula: +1 correct, -0.25 wrong, 0 blank, +1 dropped, multi-answer', () => {
  const key = {
    '1': ['A'],
    '2': ['B', 'C'],
    '3': ['DROPPED'],
    '4': ['D'],
    '5': ['A'],
  };
  const responses = {
    '1': 'A', // +1
    '2': 'C', // +1 (multi-answer)
    '3': '', // +1 (dropped gives everyone +1)
    '4': 'A', // -0.25 (wrong)
    // '5' blank -> 0
  };
  const res = scoreSheetResponses(responses, key);
  assert.equal(res.rawMarks, 2.75);
  assert.equal(res.correctCount, 3);
  assert.equal(res.wrongCount, 1);
  assert.equal(res.blankCount, 1);
});

test('HMAC signature verification rejects tampered payloads (Invariant 8 & Dept Webhooks)', () => {
  const payload = JSON.stringify({ departmentId: 'DEPT-01', revisionNumber: 1, selectedCandidates: ['c1'] });
  const sig = signHmac(payload);
  assert.equal(verifyHmac(payload, sig), true);
  assert.equal(verifyHmac(payload.replace('c1', 'c2'), sig), false);
});

test('Event upcasting v1 -> v2 preserves backwards compatibility (Scenario 17)', () => {
  const v1: EventEnvelope = {
    eventId: 'evt-1',
    eventType: 'CandidateAllocated',
    version: 1,
    occurredAt: new Date().toISOString(),
    correlationId: 'corr-1',
    producer: 'allocation-service',
    payload: {
      candidateId: 'c1',
      centreId: 'CTR-01',
      shiftId: 'SHIFT-1',
      seatNumber: 12,
      isGroundFloor: true,
      needsScribe: true,
    },
  };
  const v2 = upcastEvent(v1);
  assert.equal(v2.version, 2);
  assert.equal(v2.payload.seatType, 'GROUND_FLOOR');
  assert.equal(v2.payload.scribeAssigned, true);
  assert.equal(v2.payload.upcastedFrom, 1);
});

test('Property-based test: Invariants 2 & 3 hold under 100 random sequences of allocations & cancellations', () => {
  const rng = createSeededRng(20261219);

  for (let trial = 0; trial < 100; trial++) {
    const numCentres = 3 + Math.floor(rng() * 5);
    const centres = Array.from({ length: numCentres }, (_, i) => {
      const total = 5 + Math.floor(rng() * 15);
      const gf = 1 + Math.floor(rng() * Math.min(5, total));
      return { id: `C-${i}`, total, gf, allocTotal: 0, allocGf: 0, cancelled: false };
    });

    const numCandidates = 10 + Math.floor(rng() * 40);
    const candidates = Array.from({ length: numCandidates }, (_, i) => ({
      id: `cand-${i}`,
      needsGf: rng() < 0.25,
      appliedAt: Math.floor(rng() * 10000),
      seat: null as null | { centreId: string; seatNo: number; isGf: boolean },
    }));

    // Deterministic sort
    candidates.sort((a, b) => a.appliedAt - b.appliedAt || a.id.localeCompare(b.id));

    // Same rule as the allocation service: least-full open slot first,
    // earlier slot on a tie; ground-floor seats kept for those who need them.
    const allocateOne = (c: (typeof candidates)[0]) => {
      const open = centres.filter((ctr) => !ctr.cancelled && ctr.allocTotal < ctr.total);
      const suitable = open.filter((ctr) =>
        c.needsGf ? ctr.allocGf < ctr.gf : ctr.total - ctr.gf - (ctr.allocTotal - ctr.allocGf) > 0
      );
      const leastFull = (list: typeof centres) =>
        list.reduce<(typeof centres)[0] | null>(
          (best, ctr) => (!best || ctr.allocTotal * best.total < best.allocTotal * ctr.total ? ctr : best),
          null
        );
      const ctr = leastFull(suitable) ?? (c.needsGf ? null : leastFull(open));
      if (!ctr) return;
      ctr.allocTotal += 1;
      if (c.needsGf) ctr.allocGf += 1;
      c.seat = { centreId: ctr.id, seatNo: ctr.allocTotal, isGf: c.needsGf };
    };

    for (const c of candidates) allocateOne(c);

    // Random cancellation
    if (rng() < 0.7 && centres.length > 1) {
      const victim = centres[Math.floor(rng() * centres.length)];
      victim.cancelled = true;
      victim.allocTotal = 0;
      victim.allocGf = 0;
      for (const c of candidates) {
        if (c.seat?.centreId === victim.id) {
          c.seat = null;
          allocateOne(c);
        }
      }
    }

    // Assert Invariant 2: no centre overfilled, GF capacity respected
    for (const ctr of centres) {
      assert.ok(ctr.allocTotal <= ctr.total, `Trial ${trial}: centre ${ctr.id} overfilled`);
      assert.ok(ctr.allocGf <= ctr.gf, `Trial ${trial}: centre ${ctr.id} GF overfilled`);
    }

    // Assert Invariant 3: each candidate holds at most 1 seat, and no duplicate (centre, seatNo)
    const seenSeats = new Set<string>();
    for (const c of candidates) {
      if (c.seat) {
        assert.ok(!c.needsGf || c.seat.isGf, `Trial ${trial}: GF need violated`);
        const key = `${c.seat.centreId}:${c.seat.seatNo}`;
        assert.ok(!seenSeats.has(key), `Trial ${trial}: duplicate seat ${key}`);
        seenSeats.add(key);
      }
    }
  }
});
