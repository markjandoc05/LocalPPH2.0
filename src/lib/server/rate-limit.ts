type RateLimitEntry = {
  count: number;
  resetAt: number;
};

type RateLimitStore = Map<string, RateLimitEntry>;

const MAX_TRACKED_KEYS = 10_000;
const globalRateLimit = globalThis as typeof globalThis & {
  __localPagesRateLimitStore?: RateLimitStore;
};

const store =
  globalRateLimit.__localPagesRateLimitStore ||
  (globalRateLimit.__localPagesRateLimitStore = new Map());

const pruneStore = (now: number) => {
  for (const [key, entry] of store) {
    if (entry.resetAt <= now) store.delete(key);
  }

  while (store.size > MAX_TRACKED_KEYS) {
    const oldestKey = store.keys().next().value;
    if (!oldestKey) break;
    store.delete(oldestKey);
  }
};

/**
 * Client IP as reported by the reverse proxy in front of the app.
 *
 * Only headers the proxy overwrites can be trusted. Traefik (Dokploy) sets
 * X-Real-Ip to the connecting address and appends it to X-Forwarded-For, so
 * the default reads X-Real-Ip, then the last X-Forwarded-For entry. Clients
 * control the first X-Forwarded-For entry and any CF-Connecting-IP header, so
 * those are never used unless CLIENT_IP_HEADER names a header the proxy sets.
 */
export const getRequestClientIp = (
  request: Pick<Request, 'headers'>,
  configuredHeader = process.env.CLIENT_IP_HEADER,
) => {
  const header = configuredHeader?.trim().toLowerCase();
  if (header) {
    return request.headers.get(header)?.split(',').pop()?.trim() || 'unknown';
  }

  return (
    request.headers.get('x-real-ip')?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',').pop()?.trim() ||
    'unknown'
  );
};

export const consumeRateLimit = (
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
) => {
  const existing = store.get(key);

  if (!existing || existing.resetAt <= now) {
    if (store.size >= MAX_TRACKED_KEYS) pruneStore(now);
    store.set(key, { count: 1, resetAt: now + windowMs });
    return {
      allowed: true,
      remaining: Math.max(limit - 1, 0),
      retryAfterSeconds: 0,
    };
  }

  existing.count += 1;
  return {
    allowed: existing.count <= limit,
    remaining: Math.max(limit - existing.count, 0),
    retryAfterSeconds: Math.max(Math.ceil((existing.resetAt - now) / 1000), 1),
  };
};
