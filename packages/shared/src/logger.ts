import { getCorrelationId } from './correlation.js';

export function createLogger(serviceName: string) {
  function log(level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) {
    const entry = {
      ts: new Date().toISOString(),
      service: serviceName,
      level,
      correlationId: getCorrelationId(),
      message,
      ...(meta ? { meta } : {}),
    };
    const line = JSON.stringify(entry);
    if (level === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  return {
    info: (msg: string, meta?: Record<string, unknown>) => log('info', msg, meta),
    warn: (msg: string, meta?: Record<string, unknown>) => log('warn', msg, meta),
    error: (msg: string, meta?: Record<string, unknown>) => log('error', msg, meta),
  };
}
