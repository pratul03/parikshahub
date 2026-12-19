import React from 'react';

export function TraceInspectorTab({
  appApi,
  traceId,
  setTraceId,
  traceSteps,
  setTraceSteps,
}: {
  appApi: string;
  traceId: string;
  setTraceId: (v: string) => void;
  traceSteps: any[];
  setTraceSteps: (v: any[]) => void;
}) {
  return (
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
            const r = await fetch(`${appApi}/trace/${encodeURIComponent(traceId)}`).then((x) => x.json());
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
  );
}
