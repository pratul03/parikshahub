export type Role = 'controller' | 'admin' | 'helpdesk' | 'candidate';

export interface Session {
  token: string;
  role: Role;
  sub: string;
  name?: string;
  rollNumber?: string;
}

const KEY = 'parikshahub.session';

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Session;
    // Drop an expired token rather than sending it and getting 401s.
    const payload = JSON.parse(atob(s.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) {
      localStorage.removeItem(KEY);
      return null;
    }
    return s;
  } catch {
    return null;
  }
}

export function saveSession(s: Session | null) {
  if (s) localStorage.setItem(KEY, JSON.stringify(s));
  else localStorage.removeItem(KEY);
}

/**
 * Every API call carries the signed-in user's token. Installed once, so the
 * existing fetch calls across the UI need no changes. Requests to other
 * origins are left alone.
 */
export function installAuthFetch() {
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const sameApp = url.startsWith('/') || url.startsWith(window.location.origin) || /:\d{4}\//.test(url);
    const session = loadSession();
    if (!sameApp || !session) return original(input, init);
    const headers = new Headers(init.headers || {});
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${session.token}`);
    return original(input, { ...init, headers });
  };
}
