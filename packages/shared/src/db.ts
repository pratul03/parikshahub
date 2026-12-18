import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { config } from './config.js';

const { Pool } = pg;

let sharedPool: pg.Pool | null = null;

export function getPgPool(): pg.Pool {
  if (!sharedPool) {
    sharedPool = new Pool({
      connectionString: config.databaseUrl,
      max: 20,
    });
  }
  return sharedPool;
}

export function createDb<TSchema extends Record<string, unknown>>(schema: TSchema) {
  return drizzle(getPgPool(), { schema });
}
