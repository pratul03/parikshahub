import React, { useEffect, useState } from 'react';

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

type Role = 'candidate' | 'controller' | 'admin' | 'helpdesk';

export default function App() {
  const [role, setRole] = useState<Role>('controller');
  const [tab, setTab] = useState<'ops' | 'candidate' | 'review' | 'qr' | 'trace'>('ops');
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
  const [log, setLog] = useState<string>('');

  const appendLog = (msg: string) => setLog((prev) => `[${new Date().toLocaleTimeString()}] ${msg}\n` + prev);

  async function refreshAll() {
    try {
      const [clk, cands, ctrs, rq, flt] = await Promise.all([
        fetch(`${API.app}/clock`).then((r) => r.json()),
        fetch(`${API.app}/candidates?limit=50`, { headers: { 'x-role': 'admin' } }).then((r) => r.json()),
        fetch(`${API.alloc}/centres`).then((r) => r.json()),
        fetch(`${API.scoring}/review-queue`).then((r) => r.json()),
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
    const headers = { 'x-role': 'candidate', 'x-user-id': cid };
    const [adm, res] = await Promise.all([
      fetch(`${API.read}/admit-cards/${cid}`, { headers }).then((r) => r.json()),
      fetch(`${API.read}/results/${cid}`, { headers }).then((r) => r.json()),
    ]);
    setAdmitView(adm);
    setResultView(res);
  }

  useEffect(() => {
    if (selectedCandidateId) void loadCandidateViews(selectedCandidateId);
  }, [selectedCandidateId]);

  const cardStyle: React.CSSProperties = {
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: 8,
    padding: 16,
    marginBottom: 16,
  };
  const btnStyle: React.CSSProperties = {
    padding: '8px 12px',
    borderRadius: 6,
    border: '1px solid #cbd5e1',
    background: '#0f172a',
    color: '#fff',
    cursor: 'pointer',
    marginRight: 8,
    marginBottom: 6,
  };

  return (
    <div style={{ maxWidth: 1120, margin: '0 auto', padding: 20 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>ParikshaHub — Saptagiri State Recruitment Board</h1>
          <div style={{ fontSize: 13, color: '#475569' }}>
            Virtual Clock: <code>{virtualNow || 'loading...'}</code>
          </div>
        </div>
        <div>
          <label style={{ fontSize: 13, marginRight: 8 }}>Demo Role:</label>
          <select value={role} onChange={(e) => setRole(e.target.value as Role)} style={{ padding: 6 }}>
            <option value="controller">Controller of Exams</option>
            <option value="admin">Admin / Expert</option>
            <option value="candidate">Candidate</option>
            <option value="helpdesk">Helpdesk</option>
          </select>
          <button onClick={() => void refreshAll()} style={{ ...btnStyle, marginLeft: 8, background: '#334155' }}>
            Refresh
          </button>
        </div>
      </header>

      <nav style={{ marginBottom: 16, display: 'flex', gap: 8 }}>
        {[
          ['ops', 'Operations & Simulators'],
          ['candidate', 'Candidate Portal'],
          ['review', `Human Review Queue (${reviewItems.filter((i) => i.status === 'OPEN').length})`],
          ['qr', 'QR Verification'],
          ['trace', 'Trace Inspector'],
        ].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id as any)}
            style={{
              ...btnStyle,
              background: tab === id ? '#2563eb' : '#e2e8f0',
              color: tab === id ? '#fff' : '#0f172a',
              border: 'none',
            }}
          >
            {label}
          </button>
        ))}
      </nav>

      {tab === 'ops' && (
        <div>
          <div style={cardStyle}>
            <h2 style={{ marginTop: 0, fontSize: 17 }}>Exam Lifecycle Actions</h2>
            <button
              style={btnStyle}
              onClick={async () => {
                const r = await fetch(`${API.alloc}/allocations/run`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({}),
                }).then((x) => x.json());
                appendLog(`Allocation run: ${JSON.stringify(r)}`);
                void refreshAll();
              }}
            >
              Run Deterministic Allocation
            </button>
            <button
              style={btnStyle}
              onClick={async () => {
                const r = await fetch(`${API.alloc}/admit-cards/generate`, { method: 'POST' }).then((x) => x.json());
                appendLog(`Admit card batch: ${JSON.stringify(r)}`);
              }}
            >
              Generate Admit Cards (Bulk)
            </button>
            <button
              style={btnStyle}
              onClick={async () => {
                const r = await fetch(`${API.scoring}/normalisation/run`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ reason: 'Manual console run' }),
                }).then((x) => x.json());
                appendLog(`Normalisation: ${JSON.stringify(r)}`);
              }}
            >
              Run Normalisation
            </button>
            <button
              style={btnStyle}
              onClick={async () => {
                const r = await fetch(`${API.scoring}/results/publish`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ reason: 'Console publication' }),
                }).then((x) => x.json());
                appendLog(`Publish results: ${JSON.stringify(r)}`);
              }}
            >
              Publish Results
            </button>
            <button
              style={{ ...btnStyle, background: '#059669' }}
              onClick={async () => {
                const r = await fetch(`${API.app}/clock`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ advanceMs: 3600 * 1000 }),
                }).then((x) => x.json());
                setVirtualNow(r.virtualNow);
                appendLog(`Clock +1h -> ${r.virtualNow}`);
              }}
            >
              Advance Clock +1h
            </button>
          </div>

          <div style={cardStyle}>
            <h2 style={{ marginTop: 0, fontSize: 17 }}>Centres ({centres.length})</h2>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '1px solid #e2e8f0' }}>
                  <th>ID</th>
                  <th>District</th>
                  <th>Name</th>
                  <th>Seats (GF)</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {centres.map((c) => (
                  <tr key={c.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td>{c.id}</td>
                    <td>{c.district}</td>
                    <td>{c.name}</td>
                    <td>
                      {c.total_seats} ({c.ground_floor_seats})
                    </td>
                    <td>{c.is_cancelled ? 'CANCELLED' : 'ACTIVE'}</td>
                    <td>
                      {!c.is_cancelled && (
                        <button
                          style={{ ...btnStyle, padding: '4px 8px', background: '#dc2626' }}
                          onClick={async () => {
                            const r = await fetch(`${API.alloc}/centres/${c.id}/cancel`, { method: 'POST' }).then((x) =>
                              x.json()
                            );
                            appendLog(`Cancelled ${c.id}: ${JSON.stringify(r)}`);
                            void refreshAll();
                          }}
                        >
                          Cancel Centre
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={cardStyle}>
            <h2 style={{ marginTop: 0, fontSize: 17 }}>Simulator Fault Switches</h2>
            <label style={{ display: 'block', marginBottom: 8 }}>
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
                }}
              />{' '}
              Payment Gateway: Timeout + Duplicate Callback
            </label>
            <label style={{ display: 'block', marginBottom: 8 }}>
              SMS Silent Drop Rate:{' '}
              <input
                type="number"
                step="0.01"
                value={faults.smsSilentDropRate ?? 0.02}
                onChange={async (e) => {
                  const r = await fetch(`${API.sim}/faults`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ smsSilentDropRate: Number(e.target.value) }),
                  }).then((x) => x.json());
                  setFaults(r);
                }}
                style={{ width: 80 }}
              />
            </label>
          </div>
        </div>
      )}

      {tab === 'candidate' && (
        <div style={cardStyle}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>Candidate Self-Service</h2>
          <div style={{ marginBottom: 12 }}>
            <label>Select Candidate: </label>
            <select
              value={selectedCandidateId}
              onChange={(e) => setSelectedCandidateId(e.target.value)}
              style={{ padding: 6, minWidth: 280 }}
            >
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.roll_number} — {c.name} ({c.fee_status})
                </option>
              ))}
            </select>
            <button
              style={{ ...btnStyle, marginLeft: 8 }}
              onClick={async () => {
                const r = await fetch(`${API.app}/candidates/${selectedCandidateId}/photo`, {
                  method: 'PUT',
                  headers: {
                    'Content-Type': 'application/json',
                    'x-role': 'candidate',
                    'x-user-id': selectedCandidateId,
                  },
                  body: JSON.stringify({ photoData: `new-photo-${Date.now()}` }),
                }).then((x) => x.json());
                appendLog(`Photo updated (priority regen triggered): v${r.photo_version}`);
                setTimeout(() => void loadCandidateViews(selectedCandidateId), 500);
              }}
            >
              Update Photo (Priority Reissue)
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <div style={{ border: '1px solid #e2e8f0', padding: 12, borderRadius: 6 }}>
              <h3 style={{ marginTop: 0, fontSize: 15 }}>Admit Card Status</h3>
              <pre style={{ fontSize: 12, overflow: 'auto' }}>{JSON.stringify(admitView, null, 2)}</pre>
            </div>
            <div style={{ border: '1px solid #e2e8f0', padding: 12, borderRadius: 6 }}>
              <h3 style={{ marginTop: 0, fontSize: 15 }}>Result & Revision Trace</h3>
              <pre style={{ fontSize: 12, overflow: 'auto' }}>{JSON.stringify(resultView, null, 2)}</pre>
            </div>
          </div>
        </div>
      )}

      {tab === 'review' && (
        <div style={cardStyle}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>Human Review Queue (Unreadable OMR Sheets)</h2>
          {reviewItems.length === 0 ? (
            <p>No sheets in review queue.</p>
          ) : (
            reviewItems.map((item) => (
              <div key={item.id} style={{ borderBottom: '1px solid #e2e8f0', padding: '8px 0' }}>
                <div>
                  <strong>Sheet:</strong> {item.sheet_id} | <strong>Candidate:</strong> {item.candidate_id} |{' '}
                  <strong>Status:</strong> {item.status}
                </div>
                {item.status === 'OPEN' && (
                  <button
                    style={{ ...btnStyle, marginTop: 6 }}
                    onClick={async () => {
                      await fetch(`${API.scoring}/review-queue/${item.id}/resolve`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ responses: { '1': 'A', '2': 'B', '3': 'C' }, resolvedBy: 'human-op' }),
                      });
                      appendLog(`Resolved review item ${item.id}`);
                      void refreshAll();
                    }}
                  >
                    Resolve with Sample Responses
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'qr' && (
        <div style={cardStyle}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>Public QR Code Verification</h2>
          <input
            value={qrInput}
            onChange={(e) => setQrInput(e.target.value)}
            placeholder="Paste QR token (e.g. QR-...)"
            style={{ padding: 8, width: 380, marginRight: 8 }}
          />
          <button
            style={btnStyle}
            onClick={async () => {
              const r = await fetch(`${API.read}/qr/${encodeURIComponent(qrInput)}`).then((x) => x.json());
              setQrResult(r);
            }}
          >
            Verify QR
          </button>
          {qrResult && <pre style={{ fontSize: 13, marginTop: 12 }}>{JSON.stringify(qrResult, null, 2)}</pre>}
        </div>
      )}

      {tab === 'trace' && (
        <div style={cardStyle}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>Distributed Correlation ID Trace</h2>
          <input
            value={traceId}
            onChange={(e) => setTraceId(e.target.value)}
            placeholder="Enter x-correlation-id"
            style={{ padding: 8, width: 380, marginRight: 8 }}
          />
          <button
            style={btnStyle}
            onClick={async () => {
              const r = await fetch(`${API.app}/trace/${encodeURIComponent(traceId)}`).then((x) => x.json());
              setTraceSteps(r.steps || []);
            }}
          >
            Lookup Trace
          </button>
          <pre style={{ fontSize: 12, marginTop: 12 }}>{JSON.stringify(traceSteps, null, 2)}</pre>
        </div>
      )}

      <div style={{ ...cardStyle, background: '#0f172a', color: '#e2e8f0' }}>
        <strong style={{ fontSize: 13 }}>Activity Log</strong>
        <pre style={{ fontSize: 12, maxHeight: 160, overflow: 'auto', margin: '8px 0 0' }}>{log || 'Ready.'}</pre>
      </div>
    </div>
  );
}
