import React, { useState } from 'react';
import type { Session } from './session';

const STAFF = [
  { username: 'controller', label: 'Controller of Examinations' },
  { username: 'admin', label: 'Admin / Subject Expert' },
  { username: 'helpdesk', label: 'Candidate Helpdesk' },
];

export function Login({ appApi, onLogin }: { appApi: string; onLogin: (s: Session) => void }) {
  const [mode, setMode] = useState<'staff' | 'candidate'>('staff');
  const [username, setUsername] = useState('controller');
  const [password, setPassword] = useState('');
  const [rollNumber, setRollNumber] = useState('');
  const [dob, setDob] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = mode === 'staff' ? { username, password } : { rollNumber: rollNumber.trim(), dob };
      const res = await fetch(`${appApi}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Login failed (${res.status})`);
      onLogin(data as Session);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="container" style={{ maxWidth: 440, marginTop: 60 }}>
      <div className="card">
        <div className="card-title">Sign in to ParikshaHub</div>
        <div className="btn-group" style={{ marginBottom: 16 }}>
          <button type="button" className={`btn btn-sm ${mode === 'staff' ? '' : 'btn-secondary'}`} onClick={() => setMode('staff')}>
            Board staff
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'candidate' ? '' : 'btn-secondary'}`}
            onClick={() => setMode('candidate')}
          >
            Candidate
          </button>
        </div>
        <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
          {mode === 'staff' ? (
            <>
              <select className="select" value={username} onChange={(e) => setUsername(e.target.value)}>
                {STAFF.map((s) => (
                  <option key={s.username} value={s.username}>
                    {s.label} ({s.username})
                  </option>
                ))}
              </select>
              <input
                className="input"
                type="password"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
            </>
          ) : (
            <>
              <input
                className="input"
                placeholder="Roll number (PH2026-...)"
                value={rollNumber}
                onChange={(e) => setRollNumber(e.target.value)}
              />
              <label style={{ fontSize: 13, color: '#475569' }}>
                Date of birth
                <input className="input" type="date" value={dob} onChange={(e) => setDob(e.target.value)} style={{ display: 'block', marginTop: 4 }} />
              </label>
            </>
          )}
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          {error && <div className="badge badge-red" style={{ padding: '8px 12px' }}>{error}</div>}
        </form>
        <p style={{ fontSize: 12, color: '#64748b', marginBottom: 0 }}>Demo credentials for each role are listed in the README.</p>
      </div>
    </main>
  );
}
