/**
 * AcquisitionManager — Context-scoped clean-master/media acquisition coordinator.
 *
 * Guarantees:
 * - Isolated acquisition state per media context / compatibility key.
 * - Compatible in-flight request sharing without aborting other valid callers.
 * - Cooldowns and contaminated-profile tracking with bounded capacity.
 * - Stale-generation / stale-epoch result rejection.
 */

const DEFAULT_MAX_IN_FLIGHT = 32;
const DEFAULT_MAX_COOLDOWNS = 64;

export class AcquisitionManager {
  #inFlight = new Map();
  #cooldowns = new Map();
  #contaminatedProfiles = new Map();
  #maxInFlight;
  #maxCooldowns;
  #seq = 0;
  #sharedHits = 0;
  #staleRejected = 0;

  constructor({ maxInFlight = DEFAULT_MAX_IN_FLIGHT, maxCooldowns = DEFAULT_MAX_COOLDOWNS } = {}) {
    this.#maxInFlight = Math.max(1, maxInFlight);
    this.#maxCooldowns = Math.max(1, maxCooldowns);
  }

  buildKey({ contextId = null, channel = null, channelEpoch = 0, compatibilityKey = 'default' } = {}) {
    const scope = contextId || (channel ? `ch:${String(channel).toLowerCase()}` : null);
    if (!scope) return null;
    return `${scope}|ep:${channelEpoch}|${compatibilityKey}`;
  }

  isCoolingDown(profileKey, now = Date.now()) {
    const until = this.#cooldowns.get(profileKey) || 0;
    if (until <= now) {
      if (until > 0) this.#cooldowns.delete(profileKey);
      return false;
    }
    return true;
  }

  setCooldown(profileKey, durationMs, now = Date.now()) {
    if (!profileKey || durationMs <= 0) return;
    if (!this.#cooldowns.has(profileKey) && this.#cooldowns.size >= this.#maxCooldowns) {
      const oldest = this.#cooldowns.keys().next().value;
      if (oldest !== undefined) this.#cooldowns.delete(oldest);
    }
    this.#cooldowns.set(profileKey, now + durationMs);
  }

  markContaminated(profileKey, durationMs, now = Date.now()) {
    if (!profileKey || durationMs <= 0) return;
    if (!this.#contaminatedProfiles.has(profileKey) && this.#contaminatedProfiles.size >= this.#maxCooldowns) {
      const oldest = this.#contaminatedProfiles.keys().next().value;
      if (oldest !== undefined) this.#contaminatedProfiles.delete(oldest);
    }
    this.#contaminatedProfiles.set(profileKey, now + durationMs);
  }

  isContaminated(profileKey, now = Date.now()) {
    const until = this.#contaminatedProfiles.get(profileKey) || 0;
    if (until <= now) {
      if (until > 0) this.#contaminatedProfiles.delete(profileKey);
      return false;
    }
    return true;
  }

  /**
   * Coordinates a shared acquisition promise under a strict compatibility key.
   * Aborting a single caller's signal rejects only that caller without cancelling the shared run.
   */
  runShared(key, { channelEpoch = 0, signal = null, executor } = {}) {
    if (!key || typeof executor !== 'function') {
      return Promise.resolve(null);
    }
    if (signal?.aborted) {
      this.#staleRejected += 1;
      return Promise.resolve(null);
    }

    let entry = this.#inFlight.get(key);
    if (entry && entry.channelEpoch === channelEpoch) {
      this.#sharedHits += 1;
    } else {
      if (this.#inFlight.size >= this.#maxInFlight) {
        return Promise.resolve(null);
      }
      const acquisitionId = ++this.#seq;
      const promise = Promise.resolve()
        .then(() => executor({ acquisitionId, channelEpoch }))
        .finally(() => {
          const current = this.#inFlight.get(key);
          if (current?.acquisitionId === acquisitionId) {
            this.#inFlight.delete(key);
          }
        });
      entry = { acquisitionId, channelEpoch, promise, startedAt: Date.now() };
      this.#inFlight.set(key, entry);
    }

    if (!signal) return entry.promise;
    return new Promise((resolve) => {
      const onAbort = () => {
        this.#staleRejected += 1;
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (result) => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve(null);
        }
      );
    });
  }

  getInFlightEntry(key) {
    return key ? this.#inFlight.get(key) || null : null;
  }

  setInFlightEntry(key, entry) {
    if (!key || !entry) return false;
    if (!this.#inFlight.has(key) && this.#inFlight.size >= this.#maxInFlight) {
      return false;
    }
    this.#inFlight.set(key, entry);
    return true;
  }

  deleteInFlightEntry(key, expectedPromise = null) {
    if (!key) return false;
    if (expectedPromise !== null) {
      const current = this.#inFlight.get(key);
      if (current?.promise !== expectedPromise) return false;
    }
    return this.#inFlight.delete(key);
  }

  invalidateContext(contextId) {
    if (!contextId) return 0;
    const prefix = `${contextId}|`;
    let removed = 0;
    for (const key of [...this.#inFlight.keys()]) {
      if (key.startsWith(prefix)) {
        this.#inFlight.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear() {
    this.#inFlight.clear();
    this.#cooldowns.clear();
    this.#contaminatedProfiles.clear();
  }

  getDiagnostics() {
    return {
      inFlight: this.#inFlight.size,
      cooldowns: this.#cooldowns.size,
      contaminated: this.#contaminatedProfiles.size,
      sharedHits: this.#sharedHits,
      staleRejected: this.#staleRejected,
      seq: this.#seq,
    };
  }
}
