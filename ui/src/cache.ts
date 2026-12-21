/**
 * Tiny stale-while-revalidate cache for API reads, so route changes
 * render instantly from the last known data and refresh in background.
 */
export interface Cache {
  get<T>(key: string): T | undefined;
  getStale<T>(key: string): T | undefined;
  set(key: string, value: unknown, ttlMs: number): void;
  invalidate(key?: string): void;
}

export function createCache(now: () => number = Date.now): Cache {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    get<T>(key: string): T | undefined {
      const entry = entries.get(key);
      if (!entry || now() > entry.expiresAt) return undefined;
      return entry.value as T;
    },
    getStale<T>(key: string): T | undefined {
      return entries.get(key)?.value as T | undefined;
    },
    set(key: string, value: unknown, ttlMs: number): void {
      entries.set(key, { value, expiresAt: now() + ttlMs });
    },
    invalidate(key?: string): void {
      if (key === undefined) entries.clear();
      else entries.delete(key);
    },
  };
}

/** Shared instance for dashboard reads (15s fresh, stale served while revalidating). */
export const apiCache = createCache();
export const CACHE_TTL_MS = 15_000;

/**
 * Stale-while-revalidate read: if we have any cached value, apply it
 * immediately (instant route change), then fetch and apply fresh data.
 * Errors only surface when there was nothing cached to show.
 */
/** Drop every cached read (logout / identity change: never show the
 *  previous account's data to the next sign-in). */
export function clearApiCache(): void {
  apiCache.invalidate();
}

export async function swr<T>(
  key: string,
  fetcher: () => Promise<T>,
  apply: (data: T) => void,
  onError?: (error: unknown) => void,
): Promise<void> {
  const stale = apiCache.getStale<T>(key);
  if (stale !== undefined) apply(stale);
  try {
    const fresh = await fetcher();
    apiCache.set(key, fresh, CACHE_TTL_MS);
    apply(fresh);
  } catch (error) {
    // Stale data stays on screen, but the caller is told it may be stale
    // so it never presents an old all-clear as current truth.
    onError?.(error);
    if (stale === undefined) throw error;
  }
}

/** Warm the cache for a route the user is about to open (nav hover/focus). */
export function prefetch<T>(key: string, fetcher: () => Promise<T>): void {
  if (apiCache.get(key) !== undefined) return;
  void fetcher()
    .then((data) => apiCache.set(key, data, CACHE_TTL_MS))
    .catch(() => { /* prefetch is best-effort */ });
}
