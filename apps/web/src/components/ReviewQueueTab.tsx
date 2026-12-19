import React from 'react';

export function ReviewQueueTab({
  scoringApi,
  reviewItems,
  onRefresh,
  onLog,
}: {
  scoringApi: string;
  reviewItems: any[];
  onRefresh: () => Promise<void>;
  onLog: (msg: string) => void;
}) {
  return (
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
                            resolvedBy: 'human-op',
                          }),
                        });
                        onLog(`Resolved review item ${item.id}`);
                        await onRefresh();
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
  );
}
