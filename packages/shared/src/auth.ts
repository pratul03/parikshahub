import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';

/**
 * Route guards are typed with loose params so Express still infers each
 * route's own params (req.params.id: string) for the handlers after them.
 */
type Guard = RequestHandler<any, any, any, any>;
import { config } from './config.js';

/**
 * Who a request is from. Identity comes only from a token this platform
 * signed; request headers such as x-role are never trusted (Invariant 10).
 *
 * - candidate:  sub is the candidate id; may see only their own records
 * - helpdesk:   read-only staff access to candidate records
 * - controller: runs the exam (allocation, cancellation, publication, clock)
 * - admin:      subject expert / administrator (answer keys, review, objections)
 * - hub:        a district scanning hub; may only upload scans and attendance
 * - internal:   another ParikshaHub service or simulator calling this one
 */
export type Role = 'candidate' | 'helpdesk' | 'controller' | 'admin' | 'hub' | 'internal';

export interface AuthClaims {
  sub: string;
  role: Role;
  name?: string;
  iat: number;
  exp: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthClaims;
    }
  }
}

export const STAFF_ROLES: Role[] = ['helpdesk', 'controller', 'admin', 'internal'];
export const OPS_ROLES: Role[] = ['controller', 'admin', 'internal'];

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');
const HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

function sign(input: string): string {
  return createHmac('sha256', config.jwtSecret).update(input).digest('base64url');
}

/** Issues an HS256 JWT. Default lifetime 12 hours. */
export function signToken(claims: { sub: string; role: Role; name?: string }, ttlSeconds = 12 * 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ ...claims, iat: now, exp: now + ttlSeconds }));
  return `${HEADER}.${payload}.${sign(`${HEADER}.${payload}`)}`;
}

/** Returns the claims of a valid, unexpired token signed with our secret, otherwise null. */
export function verifyToken(token: string): AuthClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== HEADER) return null;
  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`));
  const actual = Buffer.from(parts[2]);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as AuthClaims;
    if (typeof claims.exp !== 'number' || claims.exp < Math.floor(Date.now() / 1000)) return null;
    if (typeof claims.sub !== 'string' || typeof claims.role !== 'string') return null;
    return claims;
  } catch {
    return null;
  }
}

/** Attaches req.auth when a valid bearer token is present. Never rejects on its own. */
export function authMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const header = req.header('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  req.auth = match ? verifyToken(match[1].trim()) ?? undefined : undefined;
  next();
}

/** 401 without a valid token, 403 when the token's role is not allowed. */
export function requireRole(...roles: Role[]): Guard {
  return (req, res, next): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!roles.includes(req.auth.role)) {
      res.status(403).json({ error: `Forbidden for role ${req.auth.role}` });
      return;
    }
    next();
  };
}

/** Staff may see any candidate; a candidate only themself. */
export function canAccessCandidate(req: Request, candidateId: string): boolean {
  if (!req.auth) return false;
  if (STAFF_ROLES.includes(req.auth.role)) return true;
  return req.auth.role === 'candidate' && req.auth.sub === candidateId;
}

/** Like canAccessCandidate, but answers the request itself: 401, 403 or next(). */
export function requireCandidateAccess(param = 'id'): Guard {
  return (req, res, next): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!canAccessCandidate(req, String(req.params[param]))) {
      res.status(403).json({ error: "Forbidden: cannot access another candidate's records" });
      return;
    }
    next();
  };
}

const internalTokens = new Map<string, { token: string; exp: number }>();

/** Authorization header for a service-to-service call, refreshed well before expiry. */
export function internalAuthHeaders(serviceName: string): Record<string, string> {
  const now = Math.floor(Date.now() / 1000);
  let cached = internalTokens.get(serviceName);
  if (!cached || cached.exp - now < 300) {
    cached = { token: signToken({ sub: serviceName, role: 'internal' }, 3600), exp: now + 3600 };
    internalTokens.set(serviceName, cached);
  }
  return { Authorization: `Bearer ${cached.token}` };
}

/** Signature the payment gateway puts on its callbacks (header x-gateway-signature). */
export function signGatewayPayload(body: string): string {
  return createHmac('sha256', config.gatewaySecret).update(body).digest('hex');
}

export function verifyGatewaySignature(body: string, signature: string): boolean {
  const expected = Buffer.from(signGatewayPayload(body), 'hex');
  const actual = Buffer.from(signature || '', 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
