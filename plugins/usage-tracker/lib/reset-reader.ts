export interface CachedReaderPersistence<T> {
  load: () => Promise<T | null> | T | null;
  save: (value: T) => Promise<void> | void;
}

function extractRetryAfterMs(err: unknown): number | null {
  if (typeof err !== "object" || err === null || !("retryAfterMs" in err)) {
    return null;
  }
  const value = (err as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Remembers the last good value and re-reads at most once per ttl. A failed or
 * empty re-read keeps the old value and is retried after retryMs (or a longer
 * retryAfterMs backoff reported by a rate-limit error).
 */
export function cachedReader<T>(
  read: () => Promise<T | null>,
  ttlMs: number,
  now: () => number = Date.now,
  retryMs: number = ttlMs,
  persistence?: CachedReaderPersistence<T>,
): () => Promise<T | null> {
  let value: T | null = null;
  let hydrated = persistence === undefined;
  let validUntil = Number.NEGATIVE_INFINITY;
  let pending: Promise<T | null> | null = null;
  return () => {
    if (now() < validUntil) return Promise.resolve(value);
    pending ??= (async () => {
      if (!hydrated && persistence !== undefined) {
        hydrated = true;
        const stored = await Promise.resolve(persistence.load()).catch(() => null);
        if (stored !== null && value === null) {
          value = stored;
        }
      }
      try {
        const next = await read();
        validUntil = now() + (next === null ? retryMs : ttlMs);
        if (next !== null) {
          value = next;
          await Promise.resolve(persistence?.save(next)).catch(() => {});
        }
        return value;
      } catch (err) {
        const retryAfterMs = extractRetryAfterMs(err);
        validUntil =
          now() + (retryAfterMs === null ? retryMs : Math.max(retryMs, retryAfterMs));
        return value;
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
}
