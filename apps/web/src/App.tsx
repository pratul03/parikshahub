import React, { useEffect, useState } from 'react';
import { ScenariosPanel } from './ScenariosPanel';
import { Login } from './Login';
import { loadSession, saveSession, type Session } from './session';
import { OperationsTab } from './components/OperationsTab';
import { CandidatePortalTab } from './components/CandidatePortalTab';
import { ReviewQueueTab } from './components/ReviewQueueTab';
import { QrVerifyTab } from './components/QrVerifyTab';
import { TraceInspectorTab } from './components/TraceInspectorTab';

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
  const [totalCandidates, setTotalCandidates] = useState<number>(0);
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
      setTotalCandidates(typeof cands.total === 'number' ? cands.total : list.length);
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
            <div className="stat-value">{totalCandidates.toLocaleString()}</div>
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
              <button key={id} className={`tab-btn ${tab === id ? 'active' : ''}`} onClick={() => setTab(id as Tab)}>
                {label}
              </button>
            ))}
        </nav>

        {tab === 'ops' && (
          <OperationsTab
            API={API}
            centres={centres}
            faults={faults}
            setFaults={setFaults}
            busy={busy}
            selectedCandidateId={selectedCandidateId}
            setVirtualNow={setVirtualNow}
            runAction={runAction}
            refreshAll={refreshAll}
            loadCandidateViews={loadCandidateViews}
            appendLog={appendLog}
          />
        )}

        {tab === 'scenarios' && <ScenariosPanel API={API} onLog={appendLog} />}

        {tab === 'candidate' && (
          <CandidatePortalTab
            appApi={API.app}
            readApi={API.read}
            candidates={candidates}
            selectedCandidateId={selectedCandidateId}
            setSelectedCandidateId={setSelectedCandidateId}
            admitView={admitView}
            resultView={resultView}
            onReload={loadCandidateViews}
            onVerifyQr={(token, result) => {
              setQrInput(token);
              setQrResult(result);
              setTab('qr');
            }}
            onLog={appendLog}
          />
        )}

        {tab === 'review' && (
          <ReviewQueueTab
            scoringApi={API.scoring}
            reviewItems={reviewItems}
            onRefresh={refreshAll}
            onLog={appendLog}
          />
        )}

        {tab === 'qr' && (
          <QrVerifyTab
            readApi={API.read}
            qrInput={qrInput}
            setQrInput={setQrInput}
            qrResult={qrResult}
            setQrResult={setQrResult}
          />
        )}

        {tab === 'trace' && (
          <TraceInspectorTab
            appApi={API.app}
            traceId={traceId}
            setTraceId={setTraceId}
            traceSteps={traceSteps}
            setTraceSteps={setTraceSteps}
          />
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
