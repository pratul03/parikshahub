import React, { useEffect, useState } from 'react';
import { ScenariosPanel } from './ScenariosPanel';
import { Login } from './Login';
import { loadSession, saveSession, type Session } from './session';

const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
const isProxied =
  import.meta.env.PROD ||
  (typeof window !== 'undefined' &&
    (window.location.port === '' || window.location.port === '80' || window.location.port === '443'));
const API = {
  app: import.meta.env.VITE_APP_URL || (isProxied ? '/api/app' : `http://${host}:4001`),
  alloc: import.meta.env.VITE_ALLOC_URL || (isProxied ? '/api/alloc' : `http://${host}:4002`),
  scoring: import.meta.env.VITE_SCORING_URL || (isProxied ? '/api/scoring' : `http://${host}:4003`),
  notif: import.meta.env.VITE_NOTIF_URL || (isProxied ? '/api/notif' : `http://${host}:4004`),
  read: import.meta.env.VITE_READ_URL || (isProxied ? '/api/read' : `http://${host}:4005`),
  sim: import.meta.env.VITE_SIM_URL || (isProxied ? '/api/sim' : `http://${host}:4006`),
};

type Tab = 'ops' | 'scenarios' | 'candidate' | 'review' | 'qr' | 'trace';

/** Which tabs each role may open; the services enforce the same rules. */
const TABS_BY_ROLE: Record<Session['role'], Tab[]> = {
  controller: ['ops', 'scenarios', 'candidate', 'review', 'qr', 'trace'],
  admin: ['ops', 'scenarios', 'candidate', 'review', 'qr', 'trace'],
  helpdesk: ['candidate', 'review', 'qr', 'trace'],
  candidate: ['candidate', 'qr'],
};

export default function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  if (!session) {
    return (
      <Login
        appApi={API.app}
        onLogin={(s) => {
          saveSession(s);
          setSession(s);
        }}
      />
    );
  }
  return (
    <Console
      session={session}
      onLogout={() => {
        saveSession(null);
        setSession(null);
      }}
    />
  );
}

function Console({ session, onLogout }: { session: Session; onLogout: () => void }) {
  const role = session.role;
  const isStaff = role !== 'candidate';
  const allowedTabs = TABS_BY_ROLE[role];
  const [tab, setTab] = useState<Tab>(allowedTabs[0]);
  const [virtualNow, setVirtualNow] = useState<string>('');
  const [candidates, setCandidates] = useState<any[]>([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>('');
  const [centres, setCentres] = useState<any[]>([]);
  const [reviewItems, setReviewItems] = useState<any[]>([]);
  const [faults, setFaults] = useState<any>({});
  const [admitView, setAdmitView] = useState<any>(null);
  const [resultView, setResultView] = useState<any>(null);
  const [qrInput, setQrInput] = useState('');
  const [qrResult, setQrResult] = useState<any>(null);
  const [traceId, setTraceId] = useState('');
  const [traceSteps, setTraceSteps] = useState<any[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string>('');

  const appendLog = (msg: string) => setLog((prev) => `[${new Date().toLocaleTimeString()}] ${msg}\n` + prev);

  async function refreshAll() {
    try {
      const [clk, cands, ctrs, rq, flt] = await Promise.all([
        fetch(`${API.app}/clock`).then((r) => r.json()),
        isStaff
          ? fetch(`${API.app}/candidates?limit=50`).then((r) => r.json())
          : fetch(`${API.app}/candidates/${session.sub}`)
              .then((r) => r.json())
              .then((c) => ({ candidates: c.id ? [c] : [] })),
        fetch(`${API.alloc}/centres`).then((r) => r.json()),
        isStaff ? fetch(`${API.scoring}/review-queue`).then((r) => r.json()) : Promise.resolve({ items: [] }),
        fetch(`${API.sim}/faults`).then((r) => r.json()),
      ]);
      setVirtualNow(clk.virtualNow || '');
      const list = cands.candidates || [];
      setCandidates(list);
      if (!selectedCandidateId && list.length > 0) setSelectedCandidateId(list[0].id);
      setCentres(ctrs.centres || []);
      setReviewItems(rq.items || []);
      setFaults(flt || {});
    } catch (e: any) {
      appendLog(`Refresh error: ${e.message}`);
    }
  }

  useEffect(() => {
    void refreshAll();
  }, []);

  async function loadCandidateViews(cid: string) {
    if (!cid) return;
    const [adm, pubStatus] = await Promise.all([
      fetch(`${API.read}/admit-cards/${cid}`).then((r) => r.json()),
      fetch(`${API.read}/publication-status`).then((r) => r.json()),
    ]);
    setAdmitView(adm);
    if (pubStatus.published) {
      const res = await fetch(`${API.read}/results/${cid}`).then((r) => r.json());
      setResultView(res);
    } else {
      setResultView({
        error: 'Results are not published yet (Publication Gate active)',
        publishAt: pubStatus.publishAt,
      });
    }
  }

  useEffect(() => {
    if (selectedCandidateId) void loadCandidateViews(selectedCandidateId);
  }, [selectedCandidateId]);

  const selectedCandidate = candidates.find((c) => c.id === selectedCandidateId);
  const openReviewCount = reviewItems.filter((i) => i.status === 'OPEN').length;
  const activeCentres = centres.filter((c) => !c.isCancelled).length;

  async function runAction(label: string, fn: () => Promise<void>) {
    setBusy(label);
    try {
      await fn();
    } catch (e: any) {
      appendLog(`${label} failed: ${e.message}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <div className="brand-badge">PH</div>
            <div>
              <h1>ParikshaHub</h1>
              <div className="brand-sub">Saptagiri State Recruitment Board · Exam Operations & Candidate Portal</div>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <div className="clock-pill" title="System Virtual Clock">
              Clock: {virtualNow ? new Date(virtualNow).toLocaleString() : 'loading...'}
            </div>
            <span className="clock-pill" title={session.sub}>
              {session.name || session.sub} · {role}
            </span>
            <button className="btn btn-secondary btn-sm" onClick={onLogout}>
              Sign out
            </button>
            <button className="btn btn-secondary btn-sm" onClick={() => void refreshAll()}>
              Refresh
            </button>
          </div>
        </div>
      </header>

      <main className="container">
        <div className="stats-row">
          <div className="stat-card">
            <div className="stat-label">Registered Candidates</div>
            <div className="stat-value">{candidates.length}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">Active Exam Centres</div>
            <div className="stat-value">
              {activeCentres} <span style={{ fontSize: 14, color: '#64748b' }}>/ {centres.length}</span>
            </div>
          </div>
          <div className="stat-card">
            <div className="stat-label">Open OMR Reviews</div>
            <div className="stat-value" style={{ color: openReviewCount > 0 ? '#d97706' : '#059669' }}>
              {openReviewCount}
            </div>
          </div>
          <div className="stat-card">
            <div className="stat-label">Gateway Faults</div>
            <div className="stat-value" style={{ fontSize: 15, marginTop: 10 }}>
              {faults.paymentTimeoutAndDuplicate ? (
                <span className="badge badge-amber">Timeout + Dup ON</span>
              ) : (
                <span className="badge badge-green">Nominal</span>
              )}
            </div>
          </div>
        </div>

        <nav className="tabs">
          {[
            ['ops', 'Operations & Simulators'],
            ['scenarios', 'Scenarios (1–18)'],
            ['candidate', 'Candidate Portal'],
            ['review', `Human Review Queue (${openReviewCount})`],
            ['qr', 'QR Verification'],
            ['trace', 'Trace Inspector'],
          ]
            .filter(([id]) => allowedTabs.includes(id as Tab))
            .map(([id, label]) => (
            <button key={id} className={`tab-btn ${tab === id ? 'active' : ''}`} onClick={() => setTab(id as any)}>
              {label}
            </button>
          ))}
        </nav>

        {tab === 'ops' && (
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
                      const r = await fetch(`${API.alloc}/admit-cards/generate`, { method: 'POST' }).then((x) =>
                        x.json()
                      );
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
                      const r = await fetch(`${API.sim}/faults`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ paymentTimeoutAndDuplicate: e.target.checked }),
                      }).then((x) => x.json());
                      setFaults(r);
                      appendLog(`Payment fault switch -> ${e.target.checked}`);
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
        )}

        {tab === 'scenarios' && <ScenariosPanel API={API} onLog={appendLog} />}

        {tab === 'candidate' && (
          <div>
            <div className="card">
              <div className="card-title">Candidate Self-Service Portal</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
                <select
                  className="select"
                  value={selectedCandidateId}
                  onChange={(e) => setSelectedCandidateId(e.target.value)}
                  style={{ minWidth: 320 }}
                >
                  {candidates.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.rollNumber} — {c.name} ({c.feeStatus})
                    </option>
                  ))}
                </select>
                <button
                  className="btn"
                  onClick={async () => {
                    const r = await fetch(`${API.app}/candidates/${selectedCandidateId}/photo`, {
                      method: 'PUT',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ photoData: `new-photo-${Date.now()}` }),
                    }).then((x) => x.json());
                    appendLog(`Photo updated -> v${r.photoVersion} (priority admit card queued)`);
                    setTimeout(() => void loadCandidateViews(selectedCandidateId), 700);
                  }}
                >
                  Update Photo (Priority Reissue)
                </button>
                <button className="btn btn-secondary" onClick={() => void loadCandidateViews(selectedCandidateId)}>
                  Reload Status
                </button>
              </div>

              {selectedCandidate && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
                  <span className="badge badge-blue">Roll: {selectedCandidate.rollNumber}</span>
                  <span className="badge badge-green">Fee: {selectedCandidate.feeStatus}</span>
                  <span className="badge badge-gray">
                    Prefs: {selectedCandidate.prefDistrict1}, {selectedCandidate.prefDistrict2},{' '}
                    {selectedCandidate.prefDistrict3}
                  </span>
                  {selectedCandidate.needsGroundFloor && <span className="badge badge-amber">Ground Floor</span>}
                  {selectedCandidate.needsScribe && <span className="badge badge-amber">Scribe Assigned</span>}
                </div>
              )}
            </div>

            <div className="grid-2">
              <div className="card">
                <div className="card-title">
                  <span>Admit Card Status</span>
                  {admitView?.status && (
                    <span className={`badge ${admitView.status === 'VALID' ? 'badge-green' : 'badge-amber'}`}>
                      {admitView.status}
                    </span>
                  )}
                </div>
                {admitView && !admitView.error ? (
                  <div style={{ fontSize: 13 }}>
                    <p>
                      <strong>Centre:</strong> {admitView.centreId || 'Pending allocation'} |{' '}
                      <strong>Shift:</strong> {admitView.shiftId || '—'} | <strong>Seat:</strong>{' '}
                      {admitView.seatNumber || '—'}
                    </p>
                    <p>
                      <strong>Version:</strong> v{admitView.version || 0}
                    </p>
                    {admitView.qrToken && (
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <code style={{ background: '#f1f5f9', padding: '4px 8px', borderRadius: 6, fontSize: 12 }}>
                          {admitView.qrToken}
                        </code>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={async () => {
                            setQrInput(admitView.qrToken);
                            const r = await fetch(
                              `${API.read}/qr/${encodeURIComponent(admitView.qrToken)}`
                            ).then((x) => x.json());
                            setQrResult(r);
                            setTab('qr');
                          }}
                        >
                          Verify QR
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <p style={{ color: '#64748b', fontSize: 13 }}>No admit card record yet.</p>
                )}
              </div>

              <div className="card">
                <div className="card-title">
                  <span>Result & Revision Trace</span>
                  {resultView?.latest && (
                    <span className="badge badge-green">Rev {resultView.latest.revisionNumber}</span>
                  )}
                </div>
                {resultView?.latest ? (
                  <div style={{ fontSize: 13 }}>
                    <p>
                      <strong>Normalised Marks:</strong> {resultView.latest.normalisedMarks} (Raw:{' '}
                      {resultView.latest.rawMarks})
                    </p>
                    <p>
                      <strong>Rank:</strong> #{resultView.latest.rank} | <strong>Status:</strong>{' '}
                      <span className="badge badge-blue">{resultView.latest.selectionStatus}</span>
                    </p>
                    {resultView.latest.departmentId && (
                      <p>
                        <strong>Allotted Post:</strong> {resultView.latest.postName} ({resultView.latest.departmentId})
                      </p>
                    )}
                    <p style={{ color: '#64748b' }}>
                      <strong>Reason:</strong> {resultView.latest.reason}
                    </p>
                  </div>
                ) : (
                  <div className="badge badge-amber" style={{ padding: '8px 12px', fontSize: 12 }}>
                    {resultView?.error || 'Results are not published yet (Publication Gate active)'}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {tab === 'review' && (
          <div className="card">
            <div className="card-title">Human Review Queue (Unreadable OMR Sheets)</div>
            {reviewItems.length === 0 ? (
              <p style={{ color: '#64748b', fontSize: 14 }}>No unreadable sheets in the review queue.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Sheet ID</th>
                    <th>Candidate</th>
                    <th>Shift</th>
                    <th>Status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {reviewItems.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <code>{item.sheetId.slice(0, 12)}...</code>
                      </td>
                      <td>
                        <code>{item.candidateId.slice(0, 12)}...</code>
                      </td>
                      <td>{item.shiftId}</td>
                      <td>
                        <span className={`badge ${item.status === 'OPEN' ? 'badge-amber' : 'badge-green'}`}>
                          {item.status}
                        </span>
                      </td>
                      <td>
                        {item.status === 'OPEN' && (
                          <button
                            className="btn btn-sm"
                            onClick={async () => {
                              await fetch(`${API.scoring}/review-queue/${item.id}/resolve`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                  responses: { '1': 'A', '2': 'B', '3': 'C' },
                                  resolvedBy: 'human-op',
                                }),
                              });
                              appendLog(`Resolved review item ${item.id}`);
                              await refreshAll();
                            }}
                          >
                            Resolve Sheet
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {tab === 'qr' && (
          <div className="card">
            <div className="card-title">Public QR Code Verification</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              <input
                className="input"
                value={qrInput}
                onChange={(e) => setQrInput(e.target.value)}
                placeholder="Paste QR token (e.g. QR-...)"
                style={{ flex: 1, minWidth: 280 }}
              />
              <button
                className="btn"
                onClick={async () => {
                  const r = await fetch(`${API.read}/qr/${encodeURIComponent(qrInput)}`).then((x) => x.json());
                  setQrResult(r);
                }}
              >
                Verify QR
              </button>
            </div>
            {qrResult && (
              <div style={{ marginTop: 16 }}>
                <span className={`badge ${qrResult.valid ? 'badge-green' : 'badge-red'}`} style={{ fontSize: 13 }}>
                  {qrResult.valid ? 'VALID ADMIT CARD' : `INVALID (${qrResult.invalidReason || qrResult.reason})`}
                </span>
                <pre style={{ fontSize: 12, background: '#f8fafc', padding: 12, borderRadius: 8, marginTop: 10 }}>
                  {JSON.stringify(qrResult, null, 2)}
                </pre>
              </div>
            )}
          </div>
        )}

        {tab === 'trace' && (
          <div className="card">
            <div className="card-title">Distributed Correlation ID Trace</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 16 }}>
              <input
                className="input"
                value={traceId}
                onChange={(e) => setTraceId(e.target.value)}
                placeholder="Enter x-correlation-id"
                style={{ flex: 1, minWidth: 280 }}
              />
              <button
                className="btn"
                onClick={async () => {
                  const r = await fetch(`${API.app}/trace/${encodeURIComponent(traceId)}`).then((x) => x.json());
                  setTraceSteps(r.steps || []);
                }}
              >
                Lookup Trace
              </button>
            </div>
            {traceSteps.length === 0 ? (
              <p style={{ color: '#64748b', fontSize: 13 }}>Enter a correlation ID to view cross-service hops.</p>
            ) : (
              <div>
                {traceSteps.map((s, idx) => (
                  <div className="timeline-item" key={idx}>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>
                      {s.service} · <span style={{ color: '#2563eb' }}>{s.action}</span>
                    </div>
                    <div style={{ fontSize: 11, color: '#64748b' }}>{s.ts}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="console">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>Live Activity Console</strong>
            {log && (
              <button className="btn btn-secondary btn-sm" onClick={() => setLog('')}>
                Clear
              </button>
            )}
          </div>
          <pre>{log || 'Ready. Use Operations & Simulators to run the exam lifecycle.'}</pre>
        </div>
      </main>
    </div>
  );
}
