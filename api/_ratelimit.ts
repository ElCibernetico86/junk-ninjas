// Lightweight in-memory rate limiter.
//
// NOTE: On serverless platforms (Vercel), memory is per warm instance, so this
// is best-effort protection against casual abuse and bots -- not a hard
// guarantee. For stronger limits, add an edge/WAF rule or a shared store
// (e.g. Upstash) later.

type Bucket = {
  count: number;
  resetAt: number;
};

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 5000;

const pruneExpired = (now: number) => {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) {
      buckets.delete(key);
    }
  }
};

export const getClientIp = (request: any): string => {
  const forwarded = String(request.headers?.['x-forwarded-for'] || '');
  const first = forwarded.split(',')[0].trim();
  return first || request.socket?.remoteAddress || 'unknown';
};

/**
 * Returns true when `key` has exceeded `limit` hits within the current
 * `windowMs` window.
 */
export const isRateLimited = (key: string, limit: number, windowMs: number): boolean => {
  const now = Date.now();

  if (buckets.size > MAX_BUCKETS) {
    pruneExpired(now);
  }

  const bucket = buckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }

  bucket.count += 1;
  return bucket.count > limit;
};
