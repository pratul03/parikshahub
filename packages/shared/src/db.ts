import { PrismaClient, Prisma } from '@prisma/client';
import { config } from './config.js';

let sharedPrisma: PrismaClient | null = null;

export function getPrisma(): PrismaClient {
  if (!sharedPrisma) {
    sharedPrisma = new PrismaClient({
      datasources: {
        db: { url: config.databaseUrl },
      },
    });
  }
  return sharedPrisma;
}

export const prisma = getPrisma();
export { Prisma, PrismaClient };
