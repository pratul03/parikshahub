import { config, getPrisma, getRedis, signToken } from '@parikshahub/shared';

// --cold: drop each candidate's cached result just before looking it up, so
// every request takes the database path (the first minute of result day).
const COLD = process.argv.includes('--cold');
const redis = getRedis();

const prisma = getPrisma();

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

// Each lookup is made with that candidate's own token, as on result day.
const tokens = new Map<string, string>();
const authFor = (cid: string) => {
  if (!tokens.has(cid)) tokens.set(cid, `Bearer ${signToken({ sub: cid, role: 'candidate' })}`);
  return tokens.get(cid)!;
};

async function runStage(candidateIds: string[], concurrency: number, totalRequests: number) {
  const latencies: number[] = [];
  let errors = 0;
  const errorKinds: Record<string, number> = {};
  const fail = (kind: string) => {
    errors++;
    errorKinds[kind] = (errorKinds[kind] || 0) + 1;
  };
  let completed = 0;
  const startAll = performance.now();

  async function worker() {
    while (true) {
      const idx = completed++;
      if (idx >= totalRequests) return;
      const cid = candidateIds[idx % candidateIds.length];
      if (COLD) await redis.del(`read:result:${cid}`);
      const t0 = performance.now();
      try {
        const res = await fetch(`${config.services.readModel}/results/${cid}`, {
          headers: { Authorization: authFor(cid) },
        });
        if (!res.ok) fail(`HTTP ${res.status}`);
        await res.arrayBuffer();
      } catch (err) {
        const e = err as { cause?: { code?: string }; message?: string };
        fail(e.cause?.code || e.message || 'unknown');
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
    ...(errors > 0 ? { errorKinds } : {}),
  };
}

async function main() {
  const rows = await prisma.resultView.findMany({
    distinct: ['candidateId'],
    select: { candidateId: true },
    take: 50,
  });
  if (rows.length === 0) {
    console.error('No published results found in read_svc.result_views. Run `pnpm scenario` first.');
    process.exit(1);
  }
  const candidateIds = rows.map((r) => r.candidateId);

  console.log(
    `=== ParikshaHub Scaled-Down Result Lookup Load Test (${candidateIds.length} distinct candidates, ${COLD ? 'cold: every lookup misses the cache' : 'warm cache'}) ===`
  );
  const stages = [
    // Long enough per stage (several seconds) for stable throughput numbers.
    { concurrency: 25, total: 4000 },
    { concurrency: 100, total: 10000 },
    { concurrency: 250, total: 15000 },
    { concurrency: 500, total: 20000 },
    { concurrency: 1000, total: 20000 },
  ];

  for (const s of stages) {
    const result = await runStage(candidateIds, s.concurrency, s.total);
    console.log(JSON.stringify(result));
  }
  await prisma.$disconnect();
  redis.disconnect();
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
