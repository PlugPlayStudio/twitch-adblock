/**
 * Short-lived in-memory manifest cache with stale-if-error fallback
 * and in-flight request coalescing (single-flight deduplication).
 */
export class ManifestCache {
  /**
   * @param {object} options
   * @param {number} options.ttlMs Fresh cache lifetime in ms.
   * @param {number} options.staleTtlMs Max age in ms to serve stale entries if upstream fails.
   * @param {number} options.maxEntries Maximum cached keys before FIFO eviction.
   */
  constructor({ ttlMs = 1500, staleTtlMs = 10_000, maxEntries = 1000 } = {}) {
    this.ttlMs = ttlMs;
    this.staleTtlMs = Math.max(staleTtlMs, ttlMs);
    this.maxEntries = maxEntries;

    this.store = new Map();
    this.inFlight = new Map();

    this.stats = {
      hits: 0,
      misses: 0,
      staleHits: 0,
      coalesced: 0,
    };

    // Periodically purge expired entries beyond the stale window to bound memory.
    this.cleanupTimer = setInterval(() => this.#pruneExpired(), 30_000);
    this.cleanupTimer.unref();
  }

  /**
   * Returns a cached manifest or coalesces concurrent upstream fetches per key.
   * @param {string} key
   * @param {() => Promise<unknown>} fetcher
   * @returns {Promise<{ value: unknown, cacheStatus: 'HIT' | 'MISS' | 'STALE' }>}
   */
  async getOrFetch(key, fetcher) {
    const now = Date.now();
    const cached = this.store.get(key);

    if (cached && now - cached.fetchedAt <= this.ttlMs) {
      this.stats.hits += 1;
      return { value: cached.value, cacheStatus: 'HIT' };
    }

    const existingFlight = this.inFlight.get(key);
    if (existingFlight) {
      this.stats.coalesced += 1;
      try {
        const value = await existingFlight;
        return { value, cacheStatus: 'MISS' };
      } catch (err) {
        return this.#fallbackOrThrow(cached, now, err);
      }
    }

    this.stats.misses += 1;

    const flightPromise = (async () => {
      try {
        const value = await fetcher();
        this.#set(key, value);
        return value;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, flightPromise);

    try {
      const value = await flightPromise;
      return { value, cacheStatus: 'MISS' };
    } catch (err) {
      return this.#fallbackOrThrow(cached, Date.now(), err);
    }
  }

  #fallbackOrThrow(cached, now, err) {
    if (cached && now - cached.fetchedAt <= this.staleTtlMs) {
      this.stats.staleHits += 1;
      return { value: cached.value, cacheStatus: 'STALE' };
    }
    throw err;
  }

  #set(key, value) {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      value,
      fetchedAt: Date.now(),
    });
  }

  #pruneExpired() {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (now - entry.fetchedAt > this.staleTtlMs) {
        this.store.delete(key);
      }
    }
  }

  getStats() {
    const total = this.stats.hits + this.stats.misses + this.stats.staleHits + this.stats.coalesced;
    const hitRate = total > 0 ? Number(((this.stats.hits / total) * 100).toFixed(2)) : 0;

    return {
      entries: this.store.size,
      inFlight: this.inFlight.size,
      ttlMs: this.ttlMs,
      staleTtlMs: this.staleTtlMs,
      hits: this.stats.hits,
      misses: this.stats.misses,
      staleHits: this.stats.staleHits,
      coalesced: this.stats.coalesced,
      hitRatePercent: hitRate,
    };
  }

  destroy() {
    clearInterval(this.cleanupTimer);
    this.store.clear();
    this.inFlight.clear();
  }
}
