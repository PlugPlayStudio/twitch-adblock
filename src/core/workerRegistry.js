/**
 * WorkerRegistry — Bounded identity, generation, epoch, and request-lifecycle registry for Workers.
 *
 * Guarantees:
 * - Unique internal worker IDs and monotonic generation numbers.
 * - Provable contextId binding (nullable when ambiguous).
 * - Channel-epoch validation on every worker request.
 * - Individual request lifecycle tracking with AbortController cleanup.
 * - Tombstone protection against resurrecting invalidated workers.
 * - Never blindly terminates active Twitch workers.
 */

import { StateMachine } from './mediaStateMachine.js';

const DEFAULT_MAX_WORKERS = 64;
const DEFAULT_MAX_PENDING_PER_WORKER = 32;
const DEFAULT_MAX_TOMBSTONES = 256;

export class WorkerRegistry {
  #nextId = 1;
  #maxWorkers;
  #maxPendingPerWorker;
  #maxTombstones;
  #workers = new Map();
  #tombstones = new Set();
  #tombstoneOrder = [];
  #rejectedCapacity = 0;
  #staleEpochRejected = 0;
  #resurrectionBlocked = 0;
  #terminatedTotal = 0;
  #idleEvicted = 0;
  #disposableEvicted = 0;
  #onEvict = null;

  constructor({
    maxWorkers = DEFAULT_MAX_WORKERS,
    maxPendingPerWorker = DEFAULT_MAX_PENDING_PER_WORKER,
    maxTombstones = DEFAULT_MAX_TOMBSTONES,
    onEvict = null,
  } = {}) {
    this.#maxWorkers = Math.max(1, maxWorkers);
    this.#maxPendingPerWorker = Math.max(1, maxPendingPerWorker);
    this.#maxTombstones = Math.max(16, maxTombstones);
    this.#onEvict = typeof onEvict === 'function' ? onEvict : null;
  }

  register({
    id = null,
    contextId = null,
    channelEpoch = 0,
    strategy = 'standard-wrapped',
  } = {}) {
    if (id && this.#tombstones.has(id)) {
      this.#resurrectionBlocked += 1;
      return null;
    }
    if (id && this.#workers.has(id)) {
      return this.#workers.get(id);
    }
    if (this.#workers.size >= this.#maxWorkers) {
      let evictId = null;
      // Only evict explicitly disposable or invalidated workers without active/pending requests.
      // Momentarily request-free workers are NOT assumed disposable.
      for (const [existingId, existingRec] of this.#workers.entries()) {
        const metaInFlight = existingRec?.meta?.inFlightCount || 0;
        const pendingCount = existingRec?.pendingRequests?.size || 0;
        if (metaInFlight === 0 && pendingCount === 0 && (existingRec.disposable || !existingRec.valid)) {
          evictId = existingId;
          break;
        }
      }
      if (evictId !== null) {
        const evictedRec = this.#workers.get(evictId);
        this.#disposableEvicted += 1;
        this.teardownWorker(evictId, 'capacity-evict-disposable');
        try {
          this.#onEvict?.(evictId, evictedRec, 'capacity-evict-disposable');
        } catch {
          // Eviction callbacks must not break worker registration.
        }
      } else {
        this.#rejectedCapacity += 1;
        return null;
      }
    }

    const workerId = id || `worker_${this.#nextId++}`;
    const now = Date.now();
    const record = {
      id: workerId,
      generation: 1,
      contextId: contextId || null,
      channelEpoch: Number.isFinite(channelEpoch) ? channelEpoch : 0,
      strategy,
      stateMachine: new StateMachine('worker', 'created'),
      pendingRequests: new Map(),
      valid: true,
      createdAt: now,
      updatedAt: now,
    };

    this.#workers.set(workerId, record);
    return record;
  }

  getWorker(workerId) {
    if (!workerId || typeof workerId !== 'string') return null;
    if (this.#tombstones.has(workerId)) {
      this.#resurrectionBlocked += 1;
      return null;
    }
    const record = this.#workers.get(workerId) || null;
    return record && record.valid ? record : null;
  }

  markReady(workerId) {
    const record = this.getWorker(workerId);
    if (!record) return false;
    record.stateMachine.transition('ready', 'worker-ready');
    record.updatedAt = Date.now();
    return true;
  }

  markActive(workerId) {
    const record = this.getWorker(workerId);
    if (!record) return false;
    record.stateMachine.transition('active', 'worker-active');
    record.updatedAt = Date.now();
    return true;
  }

  bindContext(workerId, contextId, channelEpoch = null) {
    const record = this.getWorker(workerId);
    if (!record) return false;
    record.contextId = contextId || null;
    if (channelEpoch !== null && Number.isFinite(channelEpoch)) {
      record.channelEpoch = channelEpoch;
    }
    record.generation += 1;
    record.updatedAt = Date.now();
    return true;
  }

  validateRequest(workerId, requestEpoch = null) {
    const record = this.getWorker(workerId);
    if (!record) return false;
    if (requestEpoch !== null && record.channelEpoch !== requestEpoch) {
      this.#staleEpochRejected += 1;
      return false;
    }
    return true;
  }

  beginRequest(workerId, requestId, controller = null) {
    const record = this.getWorker(workerId);
    if (!record || !requestId) return null;
    if (record.pendingRequests.size >= this.#maxPendingPerWorker) {
      this.#rejectedCapacity += 1;
      return null;
    }
    const abortController = controller || new AbortController();
    const token = {
      requestId,
      workerGeneration: record.generation,
      channelEpoch: record.channelEpoch,
      controller: abortController,
      startedAt: Date.now(),
    };
    record.pendingRequests.set(requestId, token);
    record.stateMachine.transition('active', 'request-started');
    record.updatedAt = token.startedAt;
    return token;
  }

  endRequest(workerId, requestId) {
    const record = this.#workers.get(workerId);
    if (!record) return false;
    const deleted = record.pendingRequests.delete(requestId);
    record.updatedAt = Date.now();
    return deleted;
  }

  abortPending(workerId, reason = 'worker-invalidated') {
    const record = this.#workers.get(workerId);
    if (!record) return 0;
    let count = 0;
    for (const token of record.pendingRequests.values()) {
      try {
        if (!token.controller.signal.aborted) {
          token.controller.abort(new Error(reason));
        }
      } catch {
        // Ignore abort errors during cleanup.
      }
      count += 1;
    }
    record.pendingRequests.clear();
    return count;
  }

  teardownWorker(workerId, reason = 'worker-terminated') {
    const record = this.#workers.get(workerId);
    if (!record) return false;
    record.valid = false;
    this.abortPending(workerId, reason);
    record.stateMachine.transition('invalidated', reason);
    record.stateMachine.transition('terminated', reason);
    this.#workers.delete(workerId);
    this.#recordTombstone(workerId);
    this.#terminatedTotal += 1;
    return true;
  }

  clear(reason = 'runtime-teardown') {
    const ids = [...this.#workers.keys()];
    for (const id of ids) {
      this.teardownWorker(id, reason);
    }
  }

  #recordTombstone(id) {
    if (this.#tombstones.has(id)) return;
    this.#tombstones.add(id);
    this.#tombstoneOrder.push(id);
    if (this.#tombstoneOrder.length > this.#maxTombstones) {
      const oldest = this.#tombstoneOrder.shift();
      this.#tombstones.delete(oldest);
    }
  }

  ids() {
    return [...this.#workers.keys()];
  }

  get size() {
    return this.#workers.size;
  }

  markDisposable(workerId) {
    const record = this.#workers.get(workerId);
    if (!record) return false;
    record.disposable = true;
    record.updatedAt = Date.now();
    return true;
  }

  getDiagnostics() {
    let pendingRequests = 0;
    for (const record of this.#workers.values()) {
      pendingRequests += record.pendingRequests.size;
    }
    return {
      activeWorkers: this.#workers.size,
      maxWorkers: this.#maxWorkers,
      pendingRequests,
      tombstones: this.#tombstones.size,
      rejectedCapacity: this.#rejectedCapacity,
      staleEpochRejected: this.#staleEpochRejected,
      resurrectionBlocked: this.#resurrectionBlocked,
      terminatedTotal: this.#terminatedTotal,
      disposableEvicted: this.#disposableEvicted,
      idleEvicted: this.#idleEvicted,
    };
  }
}
