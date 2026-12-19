import React, { useEffect, useState } from 'react';

export function ReviewQueueTab({
  scoringApi,
  readApi,
  reviewItems,
  onRefresh,
  onLog,
  showEvaluationControls = false,
}: {
  scoringApi: string;
  readApi?: string;
  reviewItems: any[];
  onRefresh: () => Promise<void>;
  onLog: (msg: string) => void;
  showEvaluationControls?: boolean;
}) {
  const [scoreStats, setScoreStats] = useState<any>(null);
  const [answerKeys, setAnswerKeys] = useState<any[]>([]);
  const [pubStatus, setPubStatus] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function loadEvalData() {
    if (!showEvaluationControls) return;
    try {
      const [stats, keys, pub] = await Promise.all([
        fetch(`${scoringApi}/scores/stats`).then((r) => r.json()),
        fetch(`${scoringApi}/answer-keys`).then((r) => r.json()),
        readApi ? fetch(`${readApi}/publication-status`).then((r) => r.json()) : Promise.resolve(null),
      ]);
      setScoreStats(stats);
      setAnswerKeys(keys.answerKeys || keys.keys || (Array.isArray(keys) ? keys : []));
      setPubStatus(pub);
    } catch {
      // keep existing UI usable
    }
  }

  useEffect(() => {
    void loadEvalData();
  }, [showEvaluationControls, scoringApi, readApi]);

  async function handleRunNormalisation() {
    setBusy('norm');
    try {
      const r = await fetch(`${scoringApi}/normalisation/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((x) => x.json());
      if (r.error) throw new Error(r.error);
      onLog(`Normalisation completed (version=${r.normalisationVersion || r.version || 'latest'})`);
      await loadEvalData();
      await onRefresh();
    } catch (err: any) {
      onLog(`Normalisation failed: ${err.message}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      {showEvaluationControls && (
        <div className="grid-2" style={{ marginBottom: 18 }}>
          <div className="card" style={{ marginBottom: 0 }}>
            <div className="card-title">
              <span>Scoring &amp; Normalisation</span>
              {pubStatus && (
                <span className={`badge ${pubStatus.published ? 'badge-green' : 'badge-amber'}`}>
                  {pubStatus.published ? 'Results Published' : 'Awaiting Controller Publish'}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, fontSize: 13, marginBottom: 14 }}>
              <div>
                <div style={{ fontSize: 11, color: '#64748b', textTransform: 'uppercase' }}>Total Sheets Scored</div>
                <div style={{ fontSize: 20, fontWeight: 700 }}>
                  {scoreStats?.scoredCount ?? scoreStats?.totalScored ?? scoreStats?.total ?? 0}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: '#64748b', textTransform: 'uppercase' }}>Answer Keys Loaded</div>
                <div style={{ fontSize: 20, fontWeight: 700 }}>{answerKeys.length}</div>
              </div>
            </div>
            <div className="btn-group">
              <button className="btn btn-success btn-sm" disabled={busy !== null} onClick={() => void handleRunNormalisation()}>
                {busy === 'norm' ? 'Normalising...' : 'Run Normalisation'}
              </button>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  void loadEvalData();
                  void onRefresh();
                }}
              >
                Refresh Stats
              </button>
            </div>
            <p style={{ fontSize: 12, color: '#64748b', margin: '10px 0 0' }}>
              Separation of duties: Subject Experts review OMR sheets, manage keys, and run normalisation. Final result publication is executed by the Controller.
            </p>
          </div>

          <div className="card" style={{ marginBottom: 0 }}>
            <div className="card-title">Answer Keys</div>
            {answerKeys.length === 0 ? (
              <p style={{ color: '#64748b', fontSize: 13, margin: 0 }}>
                No answer keys loaded yet. Keys appear here once uploaded by Controller or Subject Expert.
              </p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Shift</th>
                    <th>Version</th>
                    <th>Type</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {answerKeys.slice(0, 6).map((k: any, idx: number) => (
                    <tr key={k.id || idx}>
                      <td>{k.shiftId || '—'}</td>
                      <td>v{k.version ?? 1}</td>
                      <td>{k.isFinal ? 'FINAL' : 'PROVISIONAL'}</td>
                      <td>
                        <span className={`badge ${k.isFinal ? 'badge-green' : 'badge-amber'}`}>
                          {k.isFinal ? 'Active' : 'Draft'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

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
                          await fetch(`${scoringApi}/review-queue/${item.id}/resolve`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              responses: { '1': 'A', '2': 'B', '3': 'C' },
                              resolvedBy: 'subject-expert',
                            }),
                          });
                          onLog(`Resolved OMR review item ${item.id.slice(0, 8)}...`);
                          await onRefresh();
                          await loadEvalData();
                        }}
                      >
                        Resolve &amp; Score Sheet
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
