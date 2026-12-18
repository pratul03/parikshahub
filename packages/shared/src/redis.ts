import { Redis } from 'ioredis';
import { config } from './config.js';

let sharedRedis: Redis | null = null;

export function getRedis(): Redis {
  if (!sharedRedis) {
    sharedRedis = new Redis(config.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
  }
  return sharedRedis;
}

export function createRedisClient(): Redis {
  return new Redis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}
