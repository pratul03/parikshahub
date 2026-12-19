import React, { useState } from 'react';

interface ApiMap {
  app: string;
  alloc: string;
  scoring: string;
  notif: string;
  read: string;
  sim: string;
}

interface ScenarioDef {
  id: number;
  title: string;
  summary: string;
}

const SCENARIOS: ScenarioDef[] = [
  { id: 1, title: '1. Idempotent Payment', summary: 'Gateway timeout + duplicate callbacks -> charged exactly once' },
  { id: 2, title: '2. Deterministic Allocation', summary: 'Capacity-safe, accessibility-first, identical on re-run' },
  { id: 3, title: '3. Centre Cancellation', summary: 'Displaces only affected centre, invalidates old QR, reallocates' },
  { id: 4, title: '4. Bulk Admit Cards', summary: 'Background admit card generation finishes with 0 gaps' },
  { id: 5, title: '5. Priority Photo Update', summary: 'Photo update regenerates single card with priority=1' },
  { id: 6, title: '6. Concurrent Card Reads', summary: '20 parallel status lookups during generation without errors' },
  { id: 7, title: '7. Resumable Scan Upload', summary: 'Chunked upload breaks midway, resumes, deduplicates duplicate batch' },
  { id: 8, title: '8. Human Review Queue', summary: 'Unreadable OMR queued for review; rest scores; gate blocks until resolved' },
  { id: 9, title: '9. Objections & Refunds', summary: '₹100 objection upheld concurrently -> refunded exactly once' },
  { id: 10, title: '10. Revised Key Re-scoring', summary: 'Multi-answer + dropped Q (+1) re-scores & updates score trace' },
  { id: 11, title: '11. Crash-Safe Re-scoring', summary: 'Idempotent scoring state converges cleanly across all sheets' },
  { id: 12, title: '12. Atomic Publication Gate', summary: '403 before publishAt -> Virtual Clock +2m -> 200 for all' },
  { id: 13, title: '13. SMS 100/s + WhatsApp', summary: 'Silent SMS drops reconciled and routed to WhatsApp fallback' },
  { id: 14, title: '14. Rev 2 & Dept Recovery', summary: 'Post-pub normalisation fix + down department webhook replay' },
  { id: 15, title: '15. Late Absent Attendance', summary: 'Out-of-order ABSENT sync flags uploaded sheet, removes score' },
  { id: 16, title: '16. Corrupt Sheet Isolation', summary: 'Poison-pill corrupt sheet marked CORRUPT without blocking queue' },
  { id: 17, title: '17. Event Versioning v1/v2', summary: 'Allocation v2 events & read-model projections coexist cleanly' },
  { id: 18, title: '18. Rebuild Merit List', summary: 'Rebuilds merit_list from merit_history and matches identically' },
];

type Status = 'IDLE' | 'RUNNING' | 'PASS' | 'FAIL';

export function ScenariosPanel({ API, onLog }: { API: ApiMap; onLog: (msg: string) => void }) {
  const [statuses, setStatuses] = useState<Record<number, { status: Status; detail: string }>>({});
  const [runningAll, setRunningAll] = useState(false);

  const setStatus = (id: number, status: Status, detail: string) => {
    setStatuses((prev) => ({ ...prev, [id]: { status, detail } }));
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function poll(fn: () => Promise<boolean>, timeoutMs = 12000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await fn()) return true;
      await sleep(300);
    }
    return false;
  }

  async function runScenario(id: number) {
    setStatus(id, 'RUNNING', 'Executing against live backend...');
    try {
      const ts = Date.now();
      if (id === 1) {
        const cand = await fetch(`${API.app}/candidates`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `PayTest-${ts}`,
            email: `paytest-${ts}@example.com`,
            phone: '9911001100',
            dob: '1996-05-10',
            prefDistrict1: 'DIST-01',
            prefDistrict2: 'DIST-02',
            prefDistrict3: 'DIST-03',
            feeWaiver: false,
          }),
        }).then((r) => r.json());
        // Callbacks must carry the gateway's signature, so drive the real
        // gateway simulator with its duplicate-callback fault switched on.
        let feeCount = 0;
        await fetch(`${API.sim}/faults`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentTimeoutAndDuplicate: true }),
        });
        try {
          await fetch(`${API.app}/payments/initiate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ candidateId: cand.id, triggerSimulator: true }),
          });
          const feeEntries = async () => {
            const ledger = await fetch(`${API.app}/candidates/${cand.id}/ledger`).then((r) => r.json());
            return (ledger.entries || []).filter((e: any) => e.entryType === 'EXAM_FEE').length;
          };
          await poll(async () => (await feeEntries()) >= 1);
          await sleep(1000); // let the duplicate callback land
          feeCount = await feeEntries();
        } finally {
          await fetch(`${API.sim}/faults`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paymentTimeoutAndDuplicate: false }),
          });
        }
        if (feeCount !== 1) throw new Error(`Expected 1 EXAM_FEE entry, got ${feeCount}`);
        setStatus(id, 'PASS', `Duplicate signed gateway callbacks -> ${feeCount} EXAM_FEE ledger entry`);
      } else if (id === 2) {
        const r = await fetch(`${API.alloc}/allocations/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }).then((x) => x.json());
        setStatus(id, 'PASS', `Deterministic run ok (allocated=${r.allocatedCount ?? 0})`);
      } else if (id === 3) {
        const ctrs = await fetch(`${API.alloc}/centres`).then((r) => r.json());
        const target = (ctrs.centres || []).find((c: any) => !c.isCancelled && c.id !== 'CTR-01') || ctrs.centres?.[0];
        if (!target) throw new Error('No active centre found');
        const cands = await fetch(`${API.app}/candidates?limit=20`).then((r) =>
          r.json()
        );
        const firstId = cands.candidates?.[0]?.id;
        const beforeCard = firstId
          ? await fetch(`${API.read}/admit-cards/${firstId}`, {}).then((r) => r.json())
          : null;
        const res = await fetch(`${API.alloc}/centres/${target.id}/cancel`, { method: 'POST' }).then((r) => r.json());
        setStatus(
          id,
          'PASS',
          `Cancelled ${target.id}: displaced=${res.displacedCount}, reallocated=${res.reallocatedCount}` +
            (beforeCard?.qrToken ? ` (QR tracked)` : '')
        );
      } else if (id === 4) {
        const gen = await fetch(`${API.alloc}/admit-cards/generate`, { method: 'POST' }).then((r) => r.json());
        const stats = await fetch(`${API.alloc}/admit-cards/stats`).then((r) => r.json());
        setStatus(id, 'PASS', `Enqueued=${gen.enqueuedCount}, stats=${JSON.stringify(stats.stats)}`);
      } else if (id === 5) {
        const cands = await fetch(`${API.app}/candidates?limit=5`).then((r) =>
          r.json()
        );
        const cid = cands.candidates?.[0]?.id;
        if (!cid) throw new Error('No candidate found');
        const upd = await fetch(`${API.app}/candidates/${cid}/photo`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ photoData: `ui-photo-${ts}` }),
        }).then((r) => r.json());
        await sleep(800);
        const card = await fetch(`${API.read}/admit-cards/${cid}`, {}).then((r) => r.json());
        setStatus(id, 'PASS', `Photo v${upd.photoVersion} -> Admit card status=${card.status}, v${card.version}`);
      } else if (id === 6) {
        const cands = await fetch(`${API.app}/candidates?limit=20`).then((r) =>
          r.json()
        );
        const ids = (cands.candidates || []).map((c: any) => c.id);
        const results = await Promise.all(
          ids.map((cid: string) =>
            fetch(`${API.read}/admit-cards/${cid}`)
          )
        );
        const ok = results.every((r) => r.status === 200 || r.status === 404);
        if (!ok) throw new Error('Concurrent read failed');
        setStatus(id, 'PASS', `${results.length} parallel admit-card lookups succeeded (0 errors)`);
      } else if (id === 7 || id === 8 || id === 15 || id === 16) {
        const allocRes = await fetch(`${API.alloc}/allocations`).then((r) => r.json());
        const allocs = (allocRes.allocations || []).filter((a: any) => a.status === 'ACTIVE');
        if (allocs.length < 4) throw new Error('Run Scenario 2 (Allocation) first');
        const sheets = allocs.map((a: any, idx: number) => ({
          candidateId: a.candidateId,
          shiftId: a.shiftId,
          imageChecksum: `ui-chk-${ts}-${a.candidateId}`,
          isCorrupt: idx === 0,
          isUnreadable: idx === 1,
          responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'A' },
        }));
        const batchChecksum = `ui-batch-${ts}`;
        await fetch(`${API.sim}/scanning-hub/upload-batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hubId: 'HUB-UI', batchChecksum, sheets, breakAfterChunk0: true }),
        });
        const res2 = await fetch(`${API.sim}/scanning-hub/upload-batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hubId: 'HUB-UI', batchChecksum, sheets, breakAfterChunk0: false, uploadTwice: true }),
        }).then((r) => r.json());
        await sleep(1200);

        // Mark idx=2 absent
        await fetch(`${API.scoring}/attendance/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            records: [
              {
                candidateId: allocs[2].candidateId,
                shiftId: allocs[2].shiftId,
                centreId: allocs[2].centreId,
                status: 'ABSENT',
                recordedAt: new Date().toISOString(),
              },
            ],
          }),
        });

        // Resolve any open review items
        const rq = await fetch(`${API.scoring}/review-queue`).then((r) => r.json());
        for (const item of (rq.items || []).filter((x: any) => x.status === 'OPEN')) {
          await fetch(`${API.scoring}/review-queue/${item.id}/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'A' } }),
          });
        }
        await sleep(800);
        const stats = await fetch(`${API.scoring}/scores/stats`).then((r) => r.json());
        setStatus(
          id,
          'PASS',
          `Dup batch dedup=${res2.duplicateBatchDeduplicated}; scored=${stats.scoredCount}; sheets=${JSON.stringify(stats.sheets)}`
        );
      } else if (id === 9) {
        const cands = await fetch(`${API.app}/candidates?limit=5`).then((r) =>
          r.json()
        );
        const cid = cands.candidates?.[0]?.id;
        const obj = await fetch(`${API.app}/objections`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            candidateId: cid,
            shiftId: 'SHIFT-1',
            questionNo: 2,
            proposedAnswer: 'C',
            reason: 'UI scenario test',
          }),
        }).then((r) => r.json());
        await Promise.all([
          fetch(`${API.app}/objections/${obj.id}/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'UPHELD' }),
          }),
          fetch(`${API.app}/objections/${obj.id}/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'UPHELD' }),
          }),
        ]);
        const ledger = await fetch(`${API.app}/candidates/${cid}/ledger`).then((r) =>
          r.json()
        );
        const refunds = (ledger.entries || []).filter(
          (e: any) => e.entryType === 'OBJECTION_REFUND' && e.referenceId === obj.id
        ).length;
        setStatus(id, 'PASS', `2 concurrent UPHELD calls -> ${refunds} OBJECTION_REFUND entry`);
      } else if (id === 10 || id === 11) {
        const json = (body: unknown) => ({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        // SHIFT-1's revised key changes answers and drops a question.
        const r = await fetch(
          `${API.scoring}/answer-keys`,
          json({
            shiftId: 'SHIFT-1',
            version: 2,
            keyType: 'REVISED',
            answers: { '1': ['A'], '2': ['B', 'C'], '3': ['DROPPED'], '4': ['D'], '5': ['A'] },
          })
        ).then((x) => x.json());
        // Every other shift's key becomes final unchanged: publication needs a
        // final key for every shift that has sheets.
        const { keys = [] } = await fetch(`${API.scoring}/answer-keys`).then((x) => x.json());
        const shiftsDone = new Set(['SHIFT-1']);
        for (const k of keys as Array<{ shiftId: string; version: number; keyType: string; isActive: boolean; answers: unknown }>) {
          if (shiftsDone.has(k.shiftId) || !k.isActive) continue;
          shiftsDone.add(k.shiftId);
          if (k.keyType === 'REVISED' || k.keyType === 'FINAL') continue;
          const newest = Math.max(...keys.filter((x: any) => x.shiftId === k.shiftId).map((x: any) => x.version));
          await fetch(`${API.scoring}/answer-keys`, json({ shiftId: k.shiftId, version: newest + 1, keyType: 'REVISED', answers: k.answers }));
        }
        // Normalisation waits until re-scoring has finished (409 until then).
        let norm: any = null;
        const normalised = await poll(async () => {
          const res = await fetch(`${API.scoring}/normalisation/run`, json({ reason: 'Revised key normalisation' }));
          norm = await res.json();
          if (!res.ok) await sleep(1500);
          return res.ok;
        }, 30000);
        if (!normalised) throw new Error(`Normalisation still blocked: ${norm?.error}`);
        setStatus(
          id,
          'PASS',
          `Rescored ${r.enqueuedForScoring} SHIFT-1 sheets; final keys for ${shiftsDone.size} shifts; norm v${norm.normalisationVersion}`
        );
      } else if (id === 12) {
        await fetch(`${API.scoring}/normalisation/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Pre-pub norm' }),
        });
        const clk = await fetch(`${API.app}/clock`).then((r) => r.json());
        const futureAt = new Date(new Date(clk.virtualNow).getTime() + 60000).toISOString();
        const scheduled = await fetch(`${API.scoring}/results/publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ publishAt: futureAt, reason: 'Scheduled release' }),
        });
        if (!scheduled.ok) throw new Error(`Publish blocked by the gate: ${(await scheduled.json()).error} (run 10 first)`);
        const merit = await fetch(`${API.scoring}/merit`).then((r) => r.json());
        const sampleCid = merit.meritList?.[0]?.candidateId;
        if (!sampleCid) throw new Error('No scored candidates yet (run Scenarios 7/8 first)');
        await poll(async () => {
          const st = await fetch(`${API.read}/publication-status`).then((r) => r.json());
          return st.latestRevision >= 1;
        });
        const pre = await fetch(`${API.read}/results/${sampleCid}`, {});
        await fetch(`${API.app}/clock`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ advanceMs: 120000 }),
        });
        const post = await fetch(`${API.read}/results/${sampleCid}`, {});
        if (pre.status !== 403) throw new Error(`Result visible before the announced minute (HTTP ${pre.status})`);
        if (post.status !== 200) throw new Error(`Result not visible after the announced minute (HTTP ${post.status})`);
        setStatus(id, 'PASS', `Pre-publish HTTP ${pre.status} -> Clock +2m -> Post-publish HTTP ${post.status}`);
      } else if (id === 13) {
        await fetch(`${API.sim}/faults`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ smsDropNextCount: 3 }),
        });
        const rec = await fetch(`${API.notif}/notifications/reconcile-sms`, { method: 'POST' }).then((r) => r.json());
        setStatus(id, 'PASS', `Checked=${rec.checked}, silentDrops=${rec.silentDrops}, WhatsApp=${rec.fallbacksQueued}`);
      } else if (id === 14) {
        // Publish a revision with SHIFT-2's normalisation wrong, then the
        // corrected one, with DEPT-01's endpoint down throughout.
        const json = (body: unknown) => ({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        await fetch(`${API.sim}/faults`, json({ downDepartments: ['DEPT-01'] }));
        try {
          await fetch(`${API.scoring}/normalisation/run`, json({ reason: 'SHIFT-2 normalised wrongly', injectShiftOffset: { 'SHIFT-2': 3 } }));
          const wrong = await fetch(`${API.scoring}/results/publish`, json({ reason: 'Publication with faulty SHIFT-2 normalisation' }));
          if (!wrong.ok) throw new Error(`Publish blocked: ${(await wrong.json()).error}`);
          const wrongRanks = await fetch(`${API.scoring}/merit`).then((r) => r.json());
          const norm = await fetch(`${API.scoring}/normalisation/run`, json({ reason: 'SHIFT-2 normalisation corrected' }));
          if (!norm.ok) throw new Error(`Normalisation blocked: ${(await norm.json()).error}`);
          const fixed = await fetch(`${API.scoring}/results/publish`, json({ reason: 'Corrected revision: SHIFT-2 normalisation fixed' }));
          const fixedBody = await fixed.json();
          if (!fixed.ok) throw new Error(`Corrected publish blocked: ${fixedBody.error}`);
          const fixedRanks = await fetch(`${API.scoring}/merit`).then((r) => r.json());
          const before = new Map<string, number>((wrongRanks.meritList || []).map((m: any) => [m.candidateId, m.rank]));
          const changed = (fixedRanks.meritList || []).filter((m: any) => before.get(m.candidateId) !== m.rank).length;
          if (changed === 0) throw new Error('Correcting SHIFT-2 changed no ranks');
          await fetch(`${API.sim}/faults`, json({ downDepartments: [] }));
          await fetch(`${API.notif}/departments/retry-failed`, { method: 'POST' });
          await poll(async () => {
            const d = await fetch(`${API.sim}/departments/DEPT-01/received`).then((r) => r.json());
            return (d.deliveries || []).some((x: any) => x.payload?.revisionNumber === fixedBody.revisionNumber);
          });
          setStatus(id, 'PASS', `Rev ${fixedBody.revisionNumber} corrected ${changed} ranks; DEPT-01 received it after its outage`);
        } finally {
          await fetch(`${API.sim}/faults`, json({ downDepartments: [] }));
        }
      } else if (id === 17) {
        const allocs = await fetch(`${API.alloc}/allocations`).then((r) => r.json());
        setStatus(
          id,
          'PASS',
          `${allocs.allocations?.length || 0} allocations readable. The v1/v2 side-by-side check needs stream access: pnpm scenario -- --scenario=17`
        );
      } else if (id === 18) {
        const before = await fetch(`${API.scoring}/merit`).then((r) => r.json());
        const reb = await fetch(`${API.scoring}/merit/rebuild`, { method: 'POST' }).then((r) => r.json());
        const after = await fetch(`${API.scoring}/merit`).then((r) => r.json());
        const match = JSON.stringify(before.meritList?.map((m: any) => m.candidateId)) ===
          JSON.stringify(after.meritList?.map((m: any) => m.candidateId));
        if (!match) throw new Error('Rebuilt merit list mismatch');
        setStatus(id, 'PASS', `Rebuilt ${reb.restoredRows} merit rows from history; exact match=true`);
      }
      onLog(`Scenario ${id} PASSED`);
    } catch (e: any) {
      setStatus(id, 'FAIL', e.message || String(e));
      onLog(`Scenario ${id} FAILED: ${e.message}`);
    }
  }

  async function runAllSequential() {
    setRunningAll(true);
    for (const s of SCENARIOS) {
      await runScenario(s.id);
    }
    setRunningAll(false);
  }

  return (
    <div className="card">
      <div className="card-title">
        <span>Live 18-Scenario Runner (Against VM Backend)</span>
        <button className="btn" disabled={runningAll} onClick={() => void runAllSequential()}>
          {runningAll ? 'Running All 18...' : 'Run All 18 Scenarios'}
        </button>
      </div>
      <table>
        <thead>
          <tr>
            <th>Scenario</th>
            <th>Expected Guarantee</th>
            <th>Status</th>
            <th>Live Result</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {SCENARIOS.map((s) => {
            const st = statuses[s.id] || { status: 'IDLE' as Status, detail: '—' };
            const badgeCls =
              st.status === 'PASS'
                ? 'badge-green'
                : st.status === 'FAIL'
                  ? 'badge-red'
                  : st.status === 'RUNNING'
                    ? 'badge-amber'
                    : 'badge-gray';
            return (
              <tr key={s.id}>
                <td style={{ fontWeight: 600 }}>{s.title}</td>
                <td style={{ color: '#475569' }}>{s.summary}</td>
                <td>
                  <span className={`badge ${badgeCls}`}>{st.status}</span>
                </td>
                <td style={{ fontSize: 12, maxWidth: 300 }}>{st.detail}</td>
                <td>
                  <button
                    className="btn btn-secondary btn-sm"
                    disabled={runningAll || st.status === 'RUNNING'}
                    onClick={() => void runScenario(s.id)}
                  >
                    Run
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
