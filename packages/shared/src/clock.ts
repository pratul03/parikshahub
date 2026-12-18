import { getRedis } from './redis.js';

const CLOCK_PIN_KEY = 'parikshahub:virtual_now_ms';

export async function getVirtualNow(): Promise<Date> {
  const redis = getRedis();
  const pinned = await redis.get(CLOCK_PIN_KEY);
  if (pinned) {
    const ms = Number(pinned);
    if (!Number.isNaN(ms)) return new Date(ms);
  }
  return new Date();
}

export async function setVirtualNow(isoDate: string | null): Promise<Date> {
  const redis = getRedis();
  if (!isoDate) {
    await redis.del(CLOCK_PIN_KEY);
    return new Date();
  }
  const ms = new Date(isoDate).getTime();
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ISO date for virtual clock: ${isoDate}`);
  }
  await redis.set(CLOCK_PIN_KEY, String(ms));
  return new Date(ms);
}

export async function advanceVirtualClockMs(deltaMs: number): Promise<Date> {
  const current = await getVirtualNow();
  const next = new Date(current.getTime() + deltaMs);
  await setVirtualNow(next.toISOString());
  return next;
}
