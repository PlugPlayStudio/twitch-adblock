/**
 * RecoveryManager — Context-scoped, bounded playback recovery coordinator.
 *
 * Guarantees:
 * - Bounded recovery attempts and cooldown per context/player.
 * - Rejects stale epochs/generations.
 * - Never auto-resumes a user-initiated pause.
 * - Prevents competing recovery actions on the same context.
 */

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_COOLDOWN_MS = 2200;

export class RecoveryManager {
  #states = new Map();
  #maxAttempts;
  #cooldownMs;
  #tokenSeq = 0;
  #allowedTotal = 0;
  #blockedTotal = 0;
  #staleRejected = 0;

  constructor({ maxAttempts = DEFAULT_MAX_ATTEMPTS, cooldownMs = DEFAULT_COOLDOWN_MS } = {}) {
    this.#maxAttempts = Math.max(1, maxAttempts);
    this.#cooldownMs = Math.max(0, cooldownMs);
  }

  canAttempt({ contextId, channelEpoch = 0, userPaused = false, now = Date.now() } = {}) {
    if (!contextId || userPaused) {
      this.#blockedTotal += 1;
      return false;
    }
    const state = this.#states.get(contextId);
    if (!state) return true;
    if (state.channelEpoch !== channelEpoch) {
      this.#states.delete(contextId);
      return true;
    }
    if (state.inFlight || state.attempts >= this.#maxAttempts) {
      this.#blockedTotal += 1;
      return false;
    }
    if (state.cooldownUntil !== null && now < state.cooldownUntil) {
      this.#blockedTotal += 1;
      return false;
    }
    return true;
  }

  beginAttempt({ contextId, channelEpoch = 0, now = Date.now() } = {}) {
    if (!contextId) return null;
    const prev = this.#states.get(contextId);
    const sameEpoch = prev && prev.channelEpoch === channelEpoch;
    const next = {
      contextId,
      channelEpoch,
      tokenId: ++this.#tokenSeq,
      generation: (sameEpoch ? prev.generation : 0) + 1,
      attempts: (sameEpoch ? prev.attempts : 0) + 1,
      lastAttemptAt: now,
      cooldownUntil: now + this.#cooldownMs,
      inFlight: true,
    };
    this.#states.set(contextId, next);
    this.#allowedTotal += 1;
    return { ...next };
  }

  endAttempt(token, { succeeded = false, cancelled = false } = {}) {
    if (!token?.contextId) return false;
    const state = this.#states.get(token.contextId);
    if (
      !state ||
      state.tokenId !== token.tokenId ||
      state.channelEpoch !== token.channelEpoch ||
      state.generation !== token.generation
    ) {
      this.#staleRejected += 1;
      return false;
    }
    state.inFlight = false;
    if (succeeded) {
      state.attempts = 0;
      state.cooldownUntil = null;
    } else if (cancelled) {
      state.attempts = Math.max(0, state.attempts - 1);
      state.cooldownUntil = null;
    }
    return true;
  }

  confirmStablePlayback({ contextId, channelEpoch = 0 } = {}) {
    if (!contextId) return false;
    const state = this.#states.get(contextId);
    if (!state || state.channelEpoch !== channelEpoch || state.inFlight) return false;
    state.attempts = 0;
    state.cooldownUntil = null;
    return true;
  }

  invalidateContext(contextId) {
    return this.#states.delete(contextId);
  }

  clear() {
    this.#states.clear();
  }

  getDiagnostics() {
    return {
      trackedContexts: this.#states.size,
      allowedTotal: this.#allowedTotal,
      blockedTotal: this.#blockedTotal,
      staleRejected: this.#staleRejected,
    };
  }
}
