import { config, getPgPool } from '@parikshahub/shared';

const pool = getPgPool();

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runStage(candidateIds: string[], concurrency: number, totalRequests: number) {
  const latencies: number[] = [];
  let errors = 0;
  let completed = 0;
  const startAll = performance.now();

  async function worker() {
    while (true) {
      const idx = completed++;
      if (idx >= totalRequests) return;
      const cid = candidateIds[idx % candidateIds.length];
      const t0 = performance.now();
      try {
        const res = await fetch(`${config.services.readModel}/results/${cid}`, {
          headers: { 'x-role': 'candidate', 'x-user-id': cid },
        });
        if (!res.ok) errors++;
        await res.arrayBuffer();
      } catch {
        errors++;
      }
      latencies.push(performance.now() - t0);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - startAll) / 1000;
  latencies.sort((a, b) => a - b);

  return {
    concurrency,
    totalRequests,
    elapsedSec: Math.round(elapsedSec * 100) / 100,
    rps: Math.round(totalRequests / elapsedSec),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    errors,
  };
}

async function main() {
  const res = await pool.query<{ candidate_id: string }>(
    `SELECT DISTINCT candidate_id FROM read_svc.result_views LIMIT 50`
  );
  if ((res.rowCount ?? 0) === 0) {
    console.error('No published results found in read_svc.result_views. Run `npm run scenario` first.');
    process.exit(1);
  }
  const candidateIds = res.rows.map((r) => r.candidate_id);

  console.log(`=== ParikshaHub Scaled-Down Result Lookup Load Test (${candidateIds.length} distinct candidates) ===`);
  const stages = [
    { concurrency: 25, total: 500 },
    { concurrency: 100, total: 1500 },
    { concurrency: 250, total: 2500 },
    { concurrency: 500, total: 3000 },
  ];

  for (const s of stages) {
    const result = await runStage(candidateIds, s.concurrency, s.total);
    console.log(JSON.stringify(result));
  }
  await pool.end();
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
