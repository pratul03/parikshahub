import React from 'react';

export function QrVerifyTab({
  readApi,
  qrInput,
  setQrInput,
  qrResult,
  setQrResult,
}: {
  readApi: string;
  qrInput: string;
  setQrInput: (v: string) => void;
  qrResult: any;
  setQrResult: (v: any) => void;
}) {
  return (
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
            const r = await fetch(`${readApi}/qr/${encodeURIComponent(qrInput)}`).then((x) => x.json());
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
  );
}
