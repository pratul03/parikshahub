import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { config } from './config.js';

let sharedPrisma: PrismaClient | null = null;
let sharedPool: pg.Pool | null = null;

export function getPrisma(): PrismaClient {
  if (!sharedPrisma) {
    sharedPool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 20,
    });
    const adapter = new PrismaPg(sharedPool);
    sharedPrisma = new PrismaClient({ adapter });
  }
  return sharedPrisma;
}

export const prisma = getPrisma();
export { Prisma, PrismaClient };
