import type { RedisService } from '../redis/redis.service';

export const EXAM_CACHE_VERSION_KEY = 'exam:cache_version';

export async function getExamCacheVersion(redis: RedisService): Promise<string> {
  try {
    return (await redis.get(EXAM_CACHE_VERSION_KEY)) || '0';
  } catch {
    return '0';
  }
}

export async function invalidateExamCaches(
  redis: RedisService,
  log: { warn: (o: any, m?: string) => void },
  examIds: string[] = [],
): Promise<void> {
  try {
    await redis.set(EXAM_CACHE_VERSION_KEY, String(Date.now()));
    for (const id of examIds) {
      await redis.del(`exam:snapshot:${id.toLowerCase()}`);
      await redis.del(`daily_test:standings:${id}`);
    }
  } catch (err) {
    log.warn({ err }, 'Exam cache invalidation failed; caches will expire by TTL');
  }
}
