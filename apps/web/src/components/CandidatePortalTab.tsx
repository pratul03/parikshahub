import React from 'react';

export function CandidatePortalTab({
  appApi,
  readApi,
  candidates,
  selectedCandidateId,
  setSelectedCandidateId,
  admitView,
  resultView,
  onReload,
  onVerifyQr,
  onLog,
}: {
  appApi: string;
  readApi: string;
  candidates: any[];
  selectedCandidateId: string;
  setSelectedCandidateId: (id: string) => void;
  admitView: any;
  resultView: any;
  onReload: (cid: string) => Promise<void>;
  onVerifyQr: (token: string, result: any) => void;
  onLog: (msg: string) => void;
}) {
  const selectedCandidate = candidates.find((c) => c.id === selectedCandidateId);

  return (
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
              const r = await fetch(`${appApi}/candidates/${selectedCandidateId}/photo`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ photoData: `new-photo-${Date.now()}` }),
              }).then((x) => x.json());
              onLog(`Photo updated -> v${r.photoVersion} (priority admit card queued)`);
              setTimeout(() => void onReload(selectedCandidateId), 700);
            }}
          >
            Update Photo (Priority Reissue)
          </button>
          <button className="btn btn-secondary" onClick={() => void onReload(selectedCandidateId)}>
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
                      const r = await fetch(`${readApi}/qr/${encodeURIComponent(admitView.qrToken)}`).then((x) =>
                        x.json()
                      );
                      onVerifyQr(admitView.qrToken, r);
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
  );
}
