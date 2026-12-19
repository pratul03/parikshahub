import test from 'node:test';
import assert from 'node:assert/strict';
import {
  signToken,
  verifyToken,
  authMiddleware,
  requireRole,
  requireCandidateAccess,
  signGatewayPayload,
  verifyGatewaySignature,
  OPS_ROLES,
} from '@parikshahub/shared';

/** Minimal Express stand-ins: enough to run a middleware and see what it did. */
function run(mw: any, req: { headers?: Record<string, string>; params?: Record<string, string>; auth?: unknown }) {
  const headers = Object.fromEntries(Object.entries(req.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const r: any = { ...req, params: req.params || {}, header: (n: string) => headers[n.toLowerCase()] };
  let status = 200;
  let nextCalled = false;
  const res: any = { status: (s: number) => ((status = s), res), json: () => res };
  mw(r, res, () => (nextCalled = true));
  return { status: nextCalled ? 200 : status, req: r };
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

test('token round-trips its claims', () => {
  const claims = verifyToken(signToken({ sub: 'cand-1', role: 'candidate' }));
  assert.equal(claims?.sub, 'cand-1');
  assert.equal(claims?.role, 'candidate');
});

test('tampered, truncated or expired tokens are rejected', () => {
  const t = signToken({ sub: 'cand-1', role: 'candidate' });
  const [h, p, s] = t.split('.');
  const elevated = Buffer.from(JSON.stringify({ sub: 'cand-1', role: 'admin', iat: 0, exp: 9e9 })).toString('base64url');
  assert.equal(verifyToken(`${h}.${elevated}.${s}`), null, 'payload swapped to admin');
  assert.equal(verifyToken(`${h}.${p}.${s.slice(0, -2)}xx`), null, 'signature altered');
  assert.equal(verifyToken(`${h}.${p}`), null, 'signature missing');
  assert.equal(verifyToken(signToken({ sub: 'c', role: 'candidate' }, -10)), null, 'expired');
});

test('x-role / x-user-id headers grant nothing (Invariant 10)', () => {
  const { req } = run(authMiddleware, { headers: { 'x-role': 'admin', 'x-user-id': 'cand-2' } });
  assert.equal(req.auth, undefined);
  const guarded = run(requireCandidateAccess('id'), { ...req, params: { id: 'cand-2' } });
  assert.equal(guarded.status, 401);
});

test('a candidate may read only their own records; staff may read any', () => {
  const asCand = run(authMiddleware, { headers: bearer(signToken({ sub: 'cand-1', role: 'candidate' })) }).req;
  assert.equal(run(requireCandidateAccess('id'), { ...asCand, params: { id: 'cand-1' } }).status, 200);
  assert.equal(run(requireCandidateAccess('id'), { ...asCand, params: { id: 'cand-2' } }).status, 403);

  const asHelpdesk = run(authMiddleware, { headers: bearer(signToken({ sub: 'staff:h', role: 'helpdesk' })) }).req;
  assert.equal(run(requireCandidateAccess('id'), { ...asHelpdesk, params: { id: 'cand-2' } }).status, 200);
});

test('operational routes refuse candidates and helpdesk, accept controller', () => {
  const guard = requireRole(...OPS_ROLES);
  for (const [role, expected] of [
    ['candidate', 403],
    ['helpdesk', 403],
    ['hub', 403],
    ['controller', 200],
    ['admin', 200],
  ] as const) {
    const req = run(authMiddleware, { headers: bearer(signToken({ sub: `x:${role}`, role })) }).req;
    assert.equal(run(guard, req).status, expected, role);
  }
  assert.equal(run(guard, {}).status, 401, 'anonymous');
});

test('gateway callbacks verify only with the gateway signature', () => {
  const body = JSON.stringify({ paymentId: 'p1', candidateId: 'c1', status: 'SUCCESS' });
  const sig = signGatewayPayload(body);
  assert.equal(verifyGatewaySignature(body, sig), true);
  assert.equal(verifyGatewaySignature(body.replace('c1', 'c2'), sig), false);
  assert.equal(verifyGatewaySignature(body, ''), false);
});
