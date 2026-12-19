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

const ROLE_CONFIG: Record<
  Session['role'],
  {
    label: string;
    subtitle: string;
    topbarClass: string;
    accentClass: string;
    tabs: Tab[];
    tabLabels: Partial<Record<Tab, string>>;
    showClock: boolean;
    showConsole: boolean;
  }
> = {
  controller: {
    label: 'Controller',
    subtitle: 'Exam Operations Command Centre',
    topbarClass: 'topbar-controller',
    accentClass: '',
    tabs: ['ops', 'scenarios', 'candidate', 'review', 'qr', 'trace'],
    tabLabels: {
      ops: 'Operations & Simulators',
      scenarios: 'Scenarios (1–18)',
      candidate: 'Candidate Records',
      qr: 'QR Verification',
      trace: 'Trace Inspector',
    },
    showClock: true,
    showConsole: true,
  },
  admin: {
    label: 'Subject Expert',
    subtitle: 'Evaluation & OMR Review Console',
    topbarClass: 'topbar-admin',
    accentClass: 'topbar-admin-accent',
    tabs: ['review', 'candidate', 'qr', 'trace'],
    tabLabels: {
      candidate: 'Candidate Records',
      qr: 'QR Verification',
      trace: 'Trace Inspector',
    },
    showClock: true,
    showConsole: true,
  },
  helpdesk: {
    label: 'Helpdesk',
    subtitle: 'Candidate Support Desk',
    topbarClass: 'topbar-helpdesk',
    accentClass: 'topbar-helpdesk-accent',
    tabs: ['candidate', 'review', 'qr', 'trace'],
    tabLabels: {
      candidate: 'Candidate Lookup',
      qr: 'QR Verification',
      trace: 'Trace Inspector',
    },
    showClock: false,
    showConsole: false,
  },
  candidate: {
    label: 'Applicant',
    subtitle: 'Applicant Self-Service Portal',
    topbarClass: 'topbar-candidate',
    accentClass: 'topbar-candidate-accent',
    tabs: ['candidate', 'qr'],
    tabLabels: {
      candidate: 'My Application',
      qr: 'Verify Admit QR',
    },
    showClock: false,
    showConsole: false,
  },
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
  const cfg = ROLE_CONFIG[role];
  const allowedTabs = cfg.tabs;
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
        cfg.showClock ? fetch(`${API.app}/clock`).then((r) => r.json()) : Promise.resolve({ virtualNow: '' }),
        isStaff
          ? fetch(`${API.app}/candidates?limit=50`).then((r) => r.json())
          : fetch(`${API.app}/candidates/${session.sub}`)
              .then((r) => r.json())
              .then((c) => ({ candidates: c.id ? [c] : [] })),
        isStaff ? fetch(`${API.alloc}/centres`).then((r) => r.json()) : Promise.resolve({ centres: [] }),
        isStaff ? fetch(`${API.scoring}/review-queue`).then((r) => r.json()) : Promise.resolve({ items: [] }),
        role === 'controller' ? fetch(`${API.sim}/faults`).then((r) => r.json()) : Promise.resolve({}),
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
  const resolvedReviewCount = reviewItems.filter((i) => i.status !== 'OPEN').length;
  const activeCentres = centres.filter((c) => !c.isCancelled).length;
  const selectedCandidate = candidates.find((c) => c.id === selectedCandidateId);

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
    <div className={cfg.accentClass}>
      <header className={`topbar ${cfg.topbarClass}`}>
        <div className="topbar-inner">
          <div className="brand">
            <div className="brand-badge">PH</div>
            <div>
              <h1>ParikshaHub</h1>
              <div className="brand-sub">Saptagiri State Recruitment Board · {cfg.subtitle}</div>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            {cfg.showClock && (
              <div className="clock-pill" title="System Virtual Clock">
                Clock: {virtualNow ? new Date(virtualNow).toLocaleString() : 'loading...'}
              </div>
            )}
            <span className="role-pill">{cfg.label}</span>
            <span className="clock-pill" title={session.sub}>
              {session.name || session.rollNumber || session.sub}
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
        {role === 'candidate' && (
          <div className="hero-banner">
            <div>
              <h2 className="hero-banner-title">
                Welcome, {selectedCandidate?.name || session.name || 'Applicant'}
              </h2>
              <p className="hero-banner-sub">
                Roll Number: <strong>{selectedCandidate?.rollNumber || session.rollNumber || '—'}</strong> ·
                Track your application, admit card, and published exam result.
              </p>
            </div>
            <span className="badge badge-blue" style={{ fontSize: 12, padding: '6px 12px' }}>
              Verified Personal Session
            </span>
          </div>
        )}

        {role === 'controller' && (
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
        )}

        {role === 'admin' && (
          <div className="stats-row">
            <div className="stat-card">
              <div className="stat-label">Open OMR Reviews</div>
              <div className="stat-value" style={{ color: openReviewCount > 0 ? '#d97706' : '#059669' }}>
                {openReviewCount}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Resolved Sheets</div>
              <div className="stat-value" style={{ color: '#059669' }}>
                {resolvedReviewCount}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Total in Review Queue</div>
              <div className="stat-value">{reviewItems.length}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Registered Candidates</div>
              <div className="stat-value">{totalCandidates.toLocaleString()}</div>
            </div>
          </div>
        )}

        {role === 'helpdesk' && (
          <div className="stats-row">
            <div className="stat-card">
              <div className="stat-label">Active Lookup</div>
              <div className="stat-value" style={{ fontSize: 16, marginTop: 8 }}>
                {selectedCandidate?.rollNumber || '—'}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Fee Status</div>
              <div className="stat-value" style={{ fontSize: 15, marginTop: 10 }}>
                <span className="badge badge-green">{selectedCandidate?.feeStatus || '—'}</span>
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Admit Card</div>
              <div className="stat-value" style={{ fontSize: 15, marginTop: 10 }}>
                <span className={`badge ${admitView?.status === 'VALID' ? 'badge-green' : 'badge-amber'}`}>
                  {admitView?.status || 'Pending'}
                </span>
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Result Status</div>
              <div className="stat-value" style={{ fontSize: 15, marginTop: 10 }}>
                {resultView?.latest ? (
                  <span className="badge badge-green">Published (Rev {resultView.latest.revisionNumber})</span>
                ) : (
                  <span className="badge badge-amber">Not Published</span>
                )}
              </div>
            </div>
          </div>
        )}

        {role === 'candidate' && (
          <div className="stats-row">
            <div className="stat-card">
              <div className="stat-label">Application Fee</div>
              <div className="stat-value" style={{ fontSize: 15, marginTop: 10 }}>
                <span className="badge badge-green">{selectedCandidate?.feeStatus || '—'}</span>
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">My Admit Card</div>
              <div className="stat-value" style={{ fontSize: 15, marginTop: 10 }}>
                <span className={`badge ${admitView?.status === 'VALID' ? 'badge-green' : 'badge-amber'}`}>
                  {admitView?.status || 'Awaiting Release'}
                </span>
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Assigned Centre</div>
              <div className="stat-value" style={{ fontSize: 16, marginTop: 8 }}>
                {admitView?.centreId || 'Pending'}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">My Result</div>
              <div className="stat-value" style={{ fontSize: 15, marginTop: 10 }}>
                {resultView?.latest ? (
                  <span className="badge badge-blue">Rank #{resultView.latest.rank}</span>
                ) : (
                  <span className="badge badge-amber">Not Published</span>
                )}
              </div>
            </div>
          </div>
        )}

        <nav className="tabs">
          {(
            [
              ['ops', cfg.tabLabels.ops || 'Operations & Simulators'],
              ['scenarios', cfg.tabLabels.scenarios || 'Scenarios (1–18)'],
              ['candidate', cfg.tabLabels.candidate || 'Candidate Portal'],
              ['review', `OMR Review Queue (${openReviewCount})`],
              ['qr', cfg.tabLabels.qr || 'QR Verification'],
              ['trace', cfg.tabLabels.trace || 'Trace Inspector'],
            ] as [Tab, string][]
          )
            .filter(([id]) => allowedTabs.includes(id))
            .map(([id, label]) => (
              <button key={id} className={`tab-btn ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>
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
            isCandidateView={role === 'candidate'}
          />
        )}

        {tab === 'review' && (
          <ReviewQueueTab
            scoringApi={API.scoring}
            readApi={API.read}
            reviewItems={reviewItems}
            onRefresh={refreshAll}
            onLog={appendLog}
            showEvaluationControls={role === 'admin' || role === 'controller'}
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

        {cfg.showConsole ? (
          <div className="console">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 13 }}>
                {role === 'admin' ? 'Evaluation Activity Log' : 'Live Activity Console'}
              </strong>
              {log && (
                <button className="btn btn-secondary btn-sm" onClick={() => setLog('')}>
                  Clear
                </button>
              )}
            </div>
            <pre>
              {log ||
                (role === 'admin'
                  ? 'Ready. Resolve unreadable OMR sheets in the queue above.'
                  : 'Ready. Use Operations & Simulators to run the exam lifecycle.')}
            </pre>
          </div>
        ) : (
          <div className="info-banner">
            {role === 'candidate'
              ? 'Your personal details, photo, and admit card are private to your session. If you spot any discrepancy, please contact the Candidate Helpdesk.'
              : 'Read-only support workspace: lookup candidate status, verify QR tokens, and inspect request traces by correlation ID.'}
          </div>
        )}
      </main>
    </div>
  );
}
