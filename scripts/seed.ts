import { config, signToken } from '@parikshahub/shared';

/** The seeder acts as an internal service. */
const SEED_AUTH = { Authorization: `Bearer ${signToken({ sub: 'seed', role: 'internal' }, 3600)}` };

async function waitForHealth(url: string, name: string) {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${name} did not become healthy at ${url}`);
}

export async function seedDemoData() {
  await Promise.all([
    waitForHealth(config.services.application, 'application-service'),
    waitForHealth(config.services.allocation, 'allocation-service'),
    waitForHealth(config.services.scoring, 'scoring-service'),
  ]);

  // 1. Seed 3 shifts and 10 centres across 5 districts
  const shifts = [
    { id: 'SHIFT-1', name: 'Day 1 Morning', examDate: '2026-12-26', startTime: '09:00' },
    { id: 'SHIFT-2', name: 'Day 1 Afternoon', examDate: '2026-12-26', startTime: '14:00' },
    { id: 'SHIFT-3', name: 'Day 2 Morning', examDate: '2026-12-27', startTime: '09:00' },
  ];

  const districts = ['DIST-01', 'DIST-02', 'DIST-03', 'DIST-04', 'DIST-05'];
  const centres = [];
  for (let i = 1; i <= 10; i++) {
    const district = districts[(i - 1) % districts.length];
    centres.push({
      id: `CTR-${String(i).padStart(2, '0')}`,
      district,
      name: `${district} Government College #${i}`,
      totalSeats: 200,
      groundFloorSeats: 40,
    });
  }

  await fetch(`${config.services.allocation}/centres`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...SEED_AUTH },
    body: JSON.stringify({ centres, shifts }),
  });

  // 2. Seed 20 demo candidates
  const existing = await fetch(`${config.services.application}/candidates?limit=5`, {
    headers: SEED_AUTH,
  }).then((r) => r.json() as Promise<{ count: number }>);

  if (existing.count === 0) {
    for (let i = 1; i <= 20; i++) {
      const d1 = districts[(i - 1) % districts.length];
      const d2 = districts[i % districts.length];
      const d3 = districts[(i + 1) % districts.length];
      await fetch(`${config.services.application}/candidates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Demo Candidate ${i}`,
          email: `candidate${i}@example.com`,
          phone: `98000000${String(i).padStart(2, '0')}`,
          dob: `199${i % 9}-0${(i % 9) + 1}-15`,
          prefDistrict1: d1,
          prefDistrict2: d2,
          prefDistrict3: d3,
          needsGroundFloor: i % 5 === 0,
          needsScribe: i % 10 === 0,
          feeWaiver: true,
        }),
      });
    }
  }

  // 2b. A demo candidate with a known roll number and date of birth, so a
  // reviewer can sign in as a candidate. Idempotent: a repeat is rejected
  // by the unique roll number and ignored.
  await fetch(`${config.services.application}/candidates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rollNumber: 'PH2026-DEMO-01',
      name: 'Demo Candidate (login)',
      email: 'demo-candidate@example.com',
      phone: '9800000099',
      dob: '1998-08-15',
      prefDistrict1: districts[0],
      prefDistrict2: districts[1],
      prefDistrict3: districts[2],
      feeWaiver: true,
    }),
  }).catch(() => undefined);

  // 3. Seed provisional answer keys for all 3 shifts (10 sample questions each).
  // Only for shifts with no key yet: a redeploy must not reactivate the
  // provisional key over a revised one.
  const existingKeys = await fetch(`${config.services.scoring}/answer-keys`, { headers: SEED_AUTH })
    .then((r) => r.json() as Promise<{ keys?: Array<{ shiftId: string }> }>)
    .catch(() => ({ keys: [] as Array<{ shiftId: string }> }));
  const keyed = new Set((existingKeys.keys || []).map((k) => k.shiftId));
  for (const s of shifts) {
    if (keyed.has(s.id)) continue;
    const answers: Record<string, string[]> = {};
    for (let q = 1; q <= 10; q++) {
      answers[String(q)] = [['A', 'B', 'C', 'D'][(q + shifts.indexOf(s)) % 4]];
    }
    await fetch(`${config.services.scoring}/answer-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...SEED_AUTH },
      body: JSON.stringify({ shiftId: s.id, version: 1, keyType: 'PROVISIONAL', answers }),
    });
  }

  console.log('Demo data seeded successfully.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seedDemoData().catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  });
}
