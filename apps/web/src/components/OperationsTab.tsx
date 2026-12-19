import React from 'react';

export function OperationsTab({
  API,
  centres,
  faults,
  setFaults,
  busy,
  selectedCandidateId,
  setVirtualNow,
  runAction,
  refreshAll,
  loadCandidateViews,
  appendLog,
}: {
  API: { app: string; alloc: string; scoring: string; sim: string };
  centres: any[];
  faults: any;
  setFaults: (f: any) => void;
  busy: string | null;
  selectedCandidateId: string;
  setVirtualNow: (v: string) => void;
  runAction: (label: string, fn: () => Promise<void>) => Promise<void>;
  refreshAll: () => Promise<void>;
  loadCandidateViews: (cid: string) => Promise<void>;
  appendLog: (msg: string) => void;
}) {
  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>Exam Lifecycle Pipeline</span>
          <span className="badge badge-blue">Idempotent & Event-Driven</span>
        </div>
        <div className="btn-group">
          <button
            className="btn"
            disabled={busy !== null}
            onClick={() =>
              void runAction('Allocation', async () => {
                const r = await fetch(`${API.alloc}/allocations/run`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({}),
                }).then((x) => x.json());
                appendLog(`Allocation run: allocated=${r.allocatedCount ?? 0}, unallocated=${r.unallocatedCount ?? 0}`);
                await refreshAll();
              })
            }
          >
            1. Run Deterministic Allocation
          </button>
          <button
            className="btn"
            disabled={busy !== null}
            onClick={() =>
              void runAction('Admit Cards', async () => {
                const r = await fetch(`${API.alloc}/admit-cards/generate`, { method: 'POST' }).then((x) => x.json());
                appendLog(`Admit card batch enqueued: ${r.enqueuedCount ?? 0} jobs`);
                if (selectedCandidateId) setTimeout(() => void loadCandidateViews(selectedCandidateId), 800);
              })
            }
          >
            2. Generate Admit Cards (Bulk)
          </button>
          <button
            className="btn btn-secondary"
            disabled={busy !== null}
            onClick={() =>
              void runAction('Normalisation', async () => {
                const r = await fetch(`${API.scoring}/normalisation/run`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ reason: 'Manual console run' }),
                }).then((x) => x.json());
                appendLog(`Normalisation: ${JSON.stringify(r)}`);
              })
            }
          >
            3. Run Normalisation
          </button>
          <button
            className="btn btn-success"
            disabled={busy !== null}
            onClick={() =>
              void runAction('Publish', async () => {
                const r = await fetch(`${API.scoring}/results/publish`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ reason: 'Console publication' }),
                }).then((x) => x.json());
                appendLog(`Publish results: ${JSON.stringify(r)}`);
              })
            }
          >
            4. Publish Results (Gate-Checked)
          </button>
          <button
            className="btn btn-secondary"
            disabled={busy !== null}
            onClick={() =>
              void runAction('Clock', async () => {
                const r = await fetch(`${API.app}/clock`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ advanceMs: 3600 * 1000 }),
                }).then((x) => x.json());
                setVirtualNow(r.virtualNow);
                appendLog(`Virtual clock advanced +1h -> ${r.virtualNow}`);
              })
            }
          >
            Advance Clock +1h
          </button>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-title">Exam Centres ({centres.length})</div>
          <div style={{ overflowX: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Centre</th>
                  <th>District</th>
                  <th>Capacity (GF)</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {centres.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.id}</strong>
                      <div style={{ fontSize: 11, color: '#64748b' }}>{c.name}</div>
                    </td>
                    <td>{c.district}</td>
                    <td>
                      {c.totalSeats} <span style={{ color: '#64748b' }}>({c.groundFloorSeats} GF)</span>
                    </td>
                    <td>
                      {c.isCancelled ? (
                        <span className="badge badge-red">CANCELLED</span>
                      ) : (
                        <span className="badge badge-green">ACTIVE</span>
                      )}
                    </td>
                    <td>
                      {!c.isCancelled && (
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={() =>
                            void runAction(`Cancel ${c.id}`, async () => {
                              const r = await fetch(`${API.alloc}/centres/${c.id}/cancel`, {
                                method: 'POST',
                              }).then((x) => x.json());
                              appendLog(
                                `Cancelled ${c.id}: displaced=${r.displacedCount}, reallocated=${r.reallocatedCount}`
                              );
                              await refreshAll();
                            })
                          }
                        >
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="card-title">Simulator Fault Injection Switches</div>
          <p style={{ fontSize: 13, color: '#475569', marginTop: 0 }}>
            Inject real-world failures into external vendors and watch ParikshaHub invariants hold.
          </p>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, fontSize: 14 }}>
            <input
              type="checkbox"
              checked={Boolean(faults.paymentTimeoutAndDuplicate)}
              onChange={async (e) => {
                const next = e.target.checked;
                const r = await fetch(`${API.sim}/faults`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ paymentTimeoutAndDuplicate: next }),
                }).then((x) => x.json());
                setFaults(r);
                appendLog(`Payment fault switch -> ${next}`);
              }}
            />
            <span>
              <strong>Payment Gateway:</strong> Timeout + Duplicate Callback
            </span>
          </label>

          <div style={{ fontSize: 14 }}>
            <label style={{ display: 'block', marginBottom: 6, fontWeight: 600 }}>
              SMS Vendor Silent Drop Rate (0.0 – 1.0)
            </label>
            <input
              className="input"
              type="number"
              step="0.01"
              min="0"
              max="1"
              value={faults.smsSilentDropRate ?? 0.02}
              onChange={async (e) => {
                const r = await fetch(`${API.sim}/faults`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ smsSilentDropRate: Number(e.target.value) }),
                }).then((x) => x.json());
                setFaults(r);
                appendLog(`SMS silent drop rate -> ${r.smsSilentDropRate}`);
              }}
              style={{ width: 120 }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
