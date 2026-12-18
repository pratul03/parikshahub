import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

const storage = new AsyncLocalStorage<{ correlationId: string }>();

export function getCorrelationId(): string {
  return storage.getStore()?.correlationId || 'no-correlation-id';
}

export function runWithCorrelationId<T>(correlationId: string, fn: () => T): T {
  return storage.run({ correlationId }, fn);
}

export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const headerId = req.header('x-correlation-id');
  const correlationId = headerId && headerId.trim() ? headerId.trim() : randomUUID();
  res.setHeader('x-correlation-id', correlationId);
  storage.run({ correlationId }, () => next());
}
