import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';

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
  isCandidateView = false,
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
  isCandidateView?: boolean;
}) {
  const [filterText, setFilterText] = useState('');
  const [searchResults, setSearchResults] = useState<any[] | null>(null);
  const [searchTotal, setSearchTotal] = useState<number | null>(null);
  const [searching, setSearching] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [photoUrl, setPhotoUrl] = useState<string>('');
  const [uploadMsg, setUploadMsg] = useState<string>('');
  const [uploadKind, setUploadKind] = useState<'idle' | 'info' | 'success' | 'error'>('idle');
  const [uploading, setUploading] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Server-side search across all candidates when staff types in the filter box
  useEffect(() => {
    if (isCandidateView) return;
    const q = filterText.trim();
    if (!q) {
      setSearchResults(null);
      setSearchTotal(null);
      setSearching(false);
      return;
    }
    let active = true;
    setSearching(true);
    const timer = setTimeout(() => {
      fetch(`${appApi}/candidates?limit=50&q=${encodeURIComponent(q)}`)
        .then((r) => r.json())
        .then((data) => {
          if (!active) return;
          const rows = data.candidates || [];
          setSearchResults(rows);
          setSearchTotal(typeof data.total === 'number' ? data.total : rows.length);
          if (rows.length > 0 && !rows.some((c: any) => c.id === selectedCandidateId)) {
            setSelectedCandidateId(rows[0].id);
          }
        })
        .catch(() => {
          if (active) {
            setSearchResults([]);
            setSearchTotal(0);
          }
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [appApi, filterText, isCandidateView]);

  const displayedCandidates = !isCandidateView && searchResults !== null ? searchResults : candidates;
  const selectedCandidate =
    displayedCandidates.find((c) => c.id === selectedCandidateId) ||
    candidates.find((c) => c.id === selectedCandidateId);

  // Generate scannable QR image whenever admitView.qrToken changes
  useEffect(() => {
    let active = true;
    if (!admitView?.qrToken) {
      setQrDataUrl('');
      return;
    }
    QRCode.toDataURL(admitView.qrToken, { width: 140, margin: 1 })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [admitView?.qrToken]);

  // Fetch candidate photo preview with auth header
  useEffect(() => {
    let active = true;
    let objectUrl = '';
    if (!selectedCandidateId) {
      setPhotoUrl('');
      return;
    }
    fetch(`${appApi}/candidates/${selectedCandidateId}/photo`)
      .then(async (res) => {
        if (!res.ok) return null;
        return res.blob();
      })
      .then((blob) => {
        if (!active) return;
        if (blob) {
          objectUrl = URL.createObjectURL(blob);
          setPhotoUrl(objectUrl);
        } else {
          setPhotoUrl('');
        }
      })
      .catch(() => {
        if (active) setPhotoUrl('');
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [appApi, selectedCandidateId, selectedCandidate?.photoVersion]);

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !selectedCandidateId) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setUploadKind('error');
      setUploadMsg('Upload rejected: please select a PNG, JPEG, or WebP image file.');
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
      setUploadKind('error');
      setUploadMsg(`Upload blocked: selected image is ${sizeMb} MB. Please pick an image smaller than 2 MB.`);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    setUploading(true);
    setUploadKind('info');
    setUploadMsg('Uploading photo to S3 & queuing priority admit card...');
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(file);
      });
      const r = await fetch(`${appApi}/candidates/${selectedCandidateId}/photo`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photoData: dataUrl }),
      }).then((x) => x.json());
      if (r.error) throw new Error(r.error);
      setPhotoUrl(dataUrl);
      setUploadKind('success');
      setUploadMsg(`Photo updated to v${r.photoVersion}. Priority admit card regeneration queued.`);
      onLog(`Photo updated -> v${r.photoVersion} (priority admit card queued)`);
      setTimeout(() => void onReload(selectedCandidateId), 900);
    } catch (err: any) {
      setUploadKind('error');
      setUploadMsg(`Upload failed: ${err.message}`);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleDownloadPdf() {
    if (!selectedCandidateId) return;
    setDownloadingPdf(true);
    try {
      const res = await fetch(`${readApi}/admit-cards/${selectedCandidateId}/download`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err.error || 'PDF not available yet');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `admit-card-${selectedCandidate?.rollNumber || selectedCandidateId.slice(0, 8)}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onLog(`Downloaded admit card PDF for ${selectedCandidate?.rollNumber || selectedCandidateId}`);
    } catch (err: any) {
      setUploadKind('error');
      setUploadMsg(`PDF download failed: ${err.message}`);
    } finally {
      setDownloadingPdf(false);
    }
  }

  const initials = (selectedCandidate?.name || 'PH')
    .split(/\s+/)
    .slice(0, 2)
    .map((w: string) => w[0]?.toUpperCase() || '')
    .join('');

  return (
    <div>
      {!isCandidateView ? (
        <div className="card">
          <div className="card-title">Candidate Lookup &amp; Records</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
            <input
              className="input"
              placeholder="Search all candidates (roll no. / name)..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              style={{ minWidth: 250 }}
            />
            <select
              className="select"
              value={selectedCandidateId}
              onChange={(e) => setSelectedCandidateId(e.target.value)}
              style={{ minWidth: 320 }}
            >
              {displayedCandidates.length === 0 ? (
                <option value="">{searching ? 'Searching...' : 'No matching candidates'}</option>
              ) : (
                displayedCandidates.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.rollNumber} — {c.name} ({c.feeStatus})
                  </option>
                ))
              )}
            </select>
            {searchTotal !== null && !searching && (
              <span className="badge badge-blue">{searchTotal.toLocaleString()} match(es)</span>
            )}
            <button className="btn btn-secondary" onClick={() => void onReload(selectedCandidateId)}>
              Reload Status
            </button>
          </div>

          {selectedCandidate && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 14, alignItems: 'center' }}>
              {photoUrl ? (
                <img
                  src={photoUrl}
                  alt={selectedCandidate.name}
                  style={{ width: 52, height: 52, borderRadius: 8, objectFit: 'cover', border: '1px solid #cbd5e1' }}
                />
              ) : (
                <div
                  style={{
                    width: 52,
                    height: 52,
                    borderRadius: 8,
                    background: '#e2e8f0',
                    color: '#334155',
                    display: 'grid',
                    placeItems: 'center',
                    fontWeight: 700,
                    fontSize: 16,
                  }}
                >
                  {initials}
                </div>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <span className="badge badge-blue">Roll: {selectedCandidate.rollNumber}</span>
                <span className="badge badge-green">Fee: {selectedCandidate.feeStatus}</span>
                <span className="badge badge-gray">Photo v{selectedCandidate.photoVersion || 1}</span>
                <span className="badge badge-gray">
                  Prefs: {selectedCandidate.prefDistrict1}, {selectedCandidate.prefDistrict2},{' '}
                  {selectedCandidate.prefDistrict3}
                </span>
                {selectedCandidate.needsGroundFloor && <span className="badge badge-amber">Ground Floor</span>}
                {selectedCandidate.needsScribe && <span className="badge badge-amber">Scribe Assigned</span>}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="card">
          <div className="card-title">
            <span>My Application Summary &amp; Photo</span>
            {selectedCandidate?.feeStatus && (
              <span className="badge badge-green">Fee: {selectedCandidate.feeStatus}</span>
            )}
          </div>
          {selectedCandidate ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 16, alignItems: 'center' }}>
              <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
                {photoUrl ? (
                  <img
                    src={photoUrl}
                    alt={selectedCandidate.name}
                    style={{ width: 72, height: 72, borderRadius: 10, objectFit: 'cover', border: '2px solid #bfdbfe' }}
                  />
                ) : (
                  <div
                    style={{
                      width: 72,
                      height: 72,
                      borderRadius: 10,
                      background: '#dbeafe',
                      color: '#1e3a8a',
                      display: 'grid',
                      placeItems: 'center',
                      fontWeight: 700,
                      fontSize: 22,
                    }}
                  >
                    {initials}
                  </div>
                )}
                <div style={{ fontSize: 13 }}>
                  <div style={{ marginBottom: 6 }}>
                    <strong>Name:</strong> {selectedCandidate.name} &nbsp;|&nbsp; <strong>Roll Number:</strong>{' '}
                    <code>{selectedCandidate.rollNumber}</code>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <span className="badge badge-gray">Photo v{selectedCandidate.photoVersion || 1}</span>
                    <span className="badge badge-gray">
                      Preferred Districts: {selectedCandidate.prefDistrict1}, {selectedCandidate.prefDistrict2},{' '}
                      {selectedCandidate.prefDistrict3}
                    </span>
                    {selectedCandidate.needsGroundFloor && <span className="badge badge-amber">Ground Floor Seating</span>}
                    {selectedCandidate.needsScribe && <span className="badge badge-amber">Scribe Assigned</span>}
                  </div>
                </div>
              </div>
              <div className="btn-group">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleFileUpload}
                  style={{ display: 'none' }}
                />
                <button className="btn" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
                  {uploading ? 'Uploading...' : 'Upload New Photo'}
                </button>
                <button className="btn btn-secondary" onClick={() => void onReload(selectedCandidateId)}>
                  Refresh My Status
                </button>
              </div>
            </div>
          ) : (
            <p style={{ color: '#64748b', fontSize: 13 }}>Loading your application details...</p>
          )}
          {uploadMsg && (
            <div
              role={uploadKind === 'error' ? 'alert' : 'status'}
              style={{
                marginTop: 12,
                padding: '9px 12px',
                borderRadius: 8,
                fontSize: 13,
                fontWeight: 500,
                background:
                  uploadKind === 'error'
                    ? '#fef2f2'
                    : uploadKind === 'success'
                    ? '#ecfdf5'
                    : '#eff6ff',
                border:
                  uploadKind === 'error'
                    ? '1px solid #fecaca'
                    : uploadKind === 'success'
                    ? '1px solid #a7f3d0'
                    : '1px solid #bfdbfe',
                color:
                  uploadKind === 'error'
                    ? '#b91c1c'
                    : uploadKind === 'success'
                    ? '#047857'
                    : '#1e40af',
              }}
            >
              {uploadMsg}
            </div>
          )}
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <div className="card-title">
            <span>{isCandidateView ? 'My Admit Card' : 'Admit Card Status'}</span>
            {admitView?.status && (
              <span className={`badge ${admitView.status === 'VALID' ? 'badge-green' : 'badge-amber'}`}>
                {admitView.status}
              </span>
            )}
          </div>
          {admitView && !admitView.error ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start', fontSize: 13 }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <p style={{ marginTop: 0 }}>
                  <strong>Centre:</strong> {admitView.centreId || 'Pending allocation'} <br />
                  <strong>Shift:</strong> {admitView.shiftId || '—'} &nbsp;|&nbsp; <strong>Seat:</strong>{' '}
                  {admitView.seatNumber || '—'}
                </p>
                <p>
                  <strong>Version:</strong> v{admitView.version || 0}
                </p>
                <div className="btn-group" style={{ marginTop: 10 }}>
                  {admitView.status === 'VALID' && (
                    <button className="btn btn-sm" disabled={downloadingPdf} onClick={() => void handleDownloadPdf()}>
                      {downloadingPdf ? 'Preparing PDF...' : 'Download Admit Card (PDF)'}
                    </button>
                  )}
                  {admitView.qrToken && (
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
                  )}
                </div>
                {admitView.qrToken && (
                  <div style={{ marginTop: 10 }}>
                    <code
                      style={{
                        background: '#f1f5f9',
                        padding: '4px 8px',
                        borderRadius: 6,
                        fontSize: 11,
                        wordBreak: 'break-all',
                      }}
                    >
                      {admitView.qrToken}
                    </code>
                  </div>
                )}
              </div>
              {qrDataUrl && (
                <div style={{ textAlign: 'center' }}>
                  <img
                    src={qrDataUrl}
                    alt="Admit Card QR Code"
                    style={{ width: 120, height: 120, border: '1px solid #e2e8f0', borderRadius: 8, padding: 4, background: '#fff' }}
                  />
                  <div style={{ fontSize: 11, color: '#64748b', marginTop: 4 }}>Scan to verify</div>
                </div>
              )}
            </div>
          ) : (
            <p style={{ color: '#64748b', fontSize: 13 }}>
              {isCandidateView
                ? 'Your admit card has not been released yet. Please check back closer to the exam date.'
                : 'No admit card record yet.'}
            </p>
          )}
        </div>

        <div className="card">
          <div className="card-title">
            <span>{isCandidateView ? 'My Exam Result & Marks' : 'Result & Revision Trace'}</span>
            {resultView?.latest && (
              <span className="badge badge-green">Rev {resultView.latest.revisionNumber}</span>
            )}
          </div>
          {resultView?.latest ? (
            <div style={{ fontSize: 13 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginBottom: 10 }}>
                <div>
                  <div style={{ fontSize: 11, color: '#64748b', textTransform: 'uppercase' }}>Normalised Marks</div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: '#1e3a8a' }}>
                    {resultView.latest.normalisedMarks}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: '#64748b', textTransform: 'uppercase' }}>Raw Marks</div>
                  <div style={{ fontSize: 22, fontWeight: 700 }}>{resultView.latest.rawMarks}</div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: '#64748b', textTransform: 'uppercase' }}>Merit Rank</div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: '#059669' }}>#{resultView.latest.rank}</div>
                </div>
              </div>
              <p>
                <strong>Status:</strong>{' '}
                <span className="badge badge-blue">{resultView.latest.selectionStatus}</span>
                {resultView.latest.departmentId && (
                  <>
                    {' '}
                    &nbsp;|&nbsp; <strong>Post:</strong> {resultView.latest.postName} ({resultView.latest.departmentId})
                  </>
                )}
              </p>
              <p style={{ color: '#64748b', marginBottom: 0 }}>
                <strong>Reason:</strong> {resultView.latest.reason}
              </p>
            </div>
          ) : (
            <div className="badge badge-amber" style={{ padding: '8px 12px', fontSize: 12 }}>
              {resultView?.error || 'Results are not published yet.'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
