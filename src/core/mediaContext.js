/**
 * MediaContextManager — Isolated per-stream/source media context registry.
 *
 * Guarantees:
 * - Unique internal context IDs (never conflates two workers of the same channel).
 * - Anti-resurrection tombstones so invalidated/removed contexts cannot be revived.
 * - Bounded capacity with safe passthrough when exhausted (no blind eviction of active contexts).
 * - Strict separation of ad state, acquisition generation, and playback generation per context.
 * - Ambiguous/channelless requests resolve to null (safe unchanged passthrough).
 */

import { StateMachine } from './mediaStateMachine.js';

const DEFAULT_MAX_CONTEXTS = 64;
const DEFAULT_MAX_TOMBSTONES = 256;
const DEFAULT_MAX_SOURCE_LINKS = 128;

function sanitizeSourceKey(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    // Keep host + normalized path without query tokens/signatures to prevent secret retention.
    const path = parsed.pathname.replace(/\/v1\/playlist\/[^/]+\.m3u8$/i, '/v1/playlist/[playlist].m3u8');
    return `${parsed.host.toLowerCase()}${path}`;
  } catch {
    return null;
  }
}

export class MediaContextManager {
  #nextId = 1;
  #maxContexts;
  #maxTombstones;
  #maxSourceLinks;
  #contexts = new Map();
  #tombstones = new Set();
  #tombstoneOrder = [];
  #rejectedCapacity = 0;
  #resurrectionBlocked = 0;
  #invalidatedTotal = 0;

  constructor({
    maxContexts = DEFAULT_MAX_CONTEXTS,
    maxTombstones = DEFAULT_MAX_TOMBSTONES,
    maxSourceLinks = DEFAULT_MAX_SOURCE_LINKS,
  } = {}) {
    this.#maxContexts = Math.max(1, maxContexts);
    this.#maxTombstones = Math.max(16, maxTombstones);
    this.#maxSourceLinks = Math.max(8, maxSourceLinks);
  }

  createContext({
    channel = null,
    channelEpoch = 0,
    sourceUrl = null,
    masterUrl = null,
    workerId = null,
    playerId = null,
  } = {}) {
    if (this.#contexts.size >= this.#maxContexts) {
      this.#rejectedCapacity += 1;
      return null;
    }

    const now = Date.now();
    const id = `ctx_${this.#nextId++}`;
    const normalizedChannel = typeof channel === 'string' && channel.trim()
      ? channel.trim().toLowerCase()
      : null;

    const context = {
      id,
      channel: normalizedChannel,
      channelEpoch: Number.isFinite(channelEpoch) ? channelEpoch : 0,
      sourceIdentity: sanitizeSourceKey(sourceUrl || masterUrl),
      masterIdentity: sanitizeSourceKey(masterUrl),
      mediaIdentities: new Set(),
      stateMachine: new StateMachine('media', 'initializing'),
      acquisitionGeneration: 0,
      playbackGeneration: 0,
      liveTimelineEstablished: false,
      valid: true,
      invalidatedReason: null,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      workerIds: new Set(),
      playerIds: new Set(),
      adState: {
        isAdActive: false,
        primaryAdActive: false,
        activeStage: 'idle',
        adBreakStartTs: 0,
        adHoldUntilTs: 0,
        lastAdSeenTs: 0,
      },
    };

    if (workerId) context.workerIds.add(workerId);
    if (playerId) context.playerIds.add(playerId);

    this.#contexts.set(id, context);
    return context;
  }

  getContext(id) {
    if (!id || typeof id !== 'string') return null;
    if (this.#tombstones.has(id)) {
      this.#resurrectionBlocked += 1;
      return null;
    }
    const ctx = this.#contexts.get(id) || null;
    if (!ctx || !ctx.valid) return null;
    return ctx;
  }

  getAllContexts() {
    return [...this.#contexts.values()].filter((context) => context.valid);
  }

  hasTombstone(id) {
    return Boolean(id && this.#tombstones.has(id));
  }

  touch(id) {
    const ctx = this.getContext(id);
    if (!ctx) return false;
    const now = Date.now();
    ctx.updatedAt = now;
    ctx.lastActivityAt = now;
    return true;
  }

  transitionState(id, nextState, reason = null) {
    const ctx = this.getContext(id);
    if (!ctx) return false;
    const ok = ctx.stateMachine.transition(nextState, reason);
    if (ok) {
      ctx.updatedAt = Date.now();
      ctx.lastActivityAt = ctx.updatedAt;
    }
    return ok;
  }

  linkMediaToMaster(id, mediaUrl, masterUrl = null) {
    const ctx = this.getContext(id);
    if (!ctx) return false;
    if (masterUrl) {
      ctx.masterIdentity = sanitizeSourceKey(masterUrl);
    }
    const mediaKey = sanitizeSourceKey(mediaUrl);
    if (mediaKey) {
      if (ctx.mediaIdentities.size >= this.#maxSourceLinks && !ctx.mediaIdentities.has(mediaKey)) {
        return false;
      }
      ctx.mediaIdentities.add(mediaKey);
      if (!ctx.sourceIdentity) ctx.sourceIdentity = mediaKey;
      ctx.stateMachine.transition('source-mapped', 'media-linked');
    }
    ctx.updatedAt = Date.now();
    ctx.lastActivityAt = ctx.updatedAt;
    return true;
  }

  bindWorker(id, workerId) {
    const ctx = this.getContext(id);
    if (!ctx || !workerId) return false;
    ctx.workerIds.add(workerId);
    ctx.updatedAt = Date.now();
    return true;
  }

  setChannel(id, channel, channelEpoch = null) {
    const ctx = this.getContext(id);
    const normalized = typeof channel === 'string' && channel.trim() ? channel.trim().toLowerCase() : null;
    if (!ctx || !normalized) return false;
    ctx.channel = normalized;
    if (Number.isFinite(channelEpoch)) ctx.channelEpoch = channelEpoch;
    ctx.updatedAt = Date.now();
    ctx.lastActivityAt = ctx.updatedAt;
    return true;
  }

  unbindWorker(id, workerId) {
    const ctx = this.#contexts.get(id);
    if (!ctx || !workerId) return false;
    ctx.workerIds.delete(workerId);
    ctx.updatedAt = Date.now();
    return true;
  }

  bindPlayer(id, playerId) {
    const ctx = this.getContext(id);
    if (!ctx || !playerId) return false;
    ctx.playerIds.add(playerId);
    ctx.updatedAt = Date.now();
    return true;
  }

  unbindPlayer(id, playerId) {
    const ctx = this.#contexts.get(id);
    if (!ctx || !playerId) return false;
    ctx.playerIds.delete(playerId);
    ctx.updatedAt = Date.now();
    return true;
  }

  nextAcquisitionGeneration(id) {
    const ctx = this.getContext(id);
    if (!ctx) return 0;
    ctx.acquisitionGeneration += 1;
    ctx.updatedAt = Date.now();
    return ctx.acquisitionGeneration;
  }

  nextPlaybackGeneration(id) {
    const ctx = this.getContext(id);
    if (!ctx) return 0;
    ctx.playbackGeneration += 1;
    ctx.updatedAt = Date.now();
    return ctx.playbackGeneration;
  }

  isEpochValid(id, channelEpoch) {
    const ctx = this.getContext(id);
    if (!ctx) return false;
    return ctx.channelEpoch === channelEpoch;
  }

  updateAdState(id, patch) {
    const ctx = this.getContext(id);
    if (!ctx || !patch || typeof patch !== 'object') return false;
    if (typeof patch.isAdActive === 'boolean') ctx.adState.isAdActive = patch.isAdActive;
    if (typeof patch.primaryAdActive === 'boolean') ctx.adState.primaryAdActive = patch.primaryAdActive;
    if (typeof patch.activeStage === 'string') ctx.adState.activeStage = patch.activeStage;
    if (Number.isFinite(patch.adBreakStartTs)) ctx.adState.adBreakStartTs = patch.adBreakStartTs;
    if (Number.isFinite(patch.adHoldUntilTs)) ctx.adState.adHoldUntilTs = patch.adHoldUntilTs;
    if (Number.isFinite(patch.lastAdSeenTs)) ctx.adState.lastAdSeenTs = patch.lastAdSeenTs;
    ctx.updatedAt = Date.now();
    return true;
  }

  /**
   * Resolves a context strictly by provable identifiers.
   * Ambiguous or channelless lookups return null (safe unchanged passthrough).
   */
  resolveContext({ contextId = null, workerId = null, channelEpoch = null } = {}) {
    if (contextId) {
      const ctx = this.getContext(contextId);
      if (!ctx) return null;
      if (channelEpoch !== null && ctx.channelEpoch !== channelEpoch) return null;
      return ctx;
    }
    if (workerId) {
      const matches = [];
      for (const ctx of this.#contexts.values()) {
        if (!ctx.valid) continue;
        if (ctx.workerIds.has(workerId)) {
          if (channelEpoch === null || ctx.channelEpoch === channelEpoch) {
            matches.push(ctx);
          }
        }
      }
      if (matches.length === 1) return matches[0];
    }
    return null;
  }

  invalidateContext(id, reason = 'invalidated') {
    const ctx = this.#contexts.get(id);
    if (!ctx) return false;
    ctx.valid = false;
    ctx.invalidatedReason = reason;
    ctx.stateMachine.transition('invalidated', reason);
    ctx.stateMachine.transition('teardown', reason);
    ctx.workerIds.clear();
    ctx.playerIds.clear();
    ctx.mediaIdentities.clear();
    this.#contexts.delete(id);
    this.#recordTombstone(id);
    this.#invalidatedTotal += 1;
    return true;
  }

  invalidateByChannel(channel, { exceptEpoch = null, reason = 'channel-change' } = {}) {
    const normalized = typeof channel === 'string' && channel.trim()
      ? channel.trim().toLowerCase()
      : null;
    if (!normalized) return 0;
    const toInvalidate = [];
    for (const [id, ctx] of this.#contexts.entries()) {
      if (ctx.channel !== normalized) continue;
      if (exceptEpoch !== null && ctx.channelEpoch === exceptEpoch) continue;
      toInvalidate.push(id);
    }
    for (const id of toInvalidate) {
      this.invalidateContext(id, reason);
    }
    return toInvalidate.length;
  }

  clear(reason = 'runtime-teardown') {
    const ids = [...this.#contexts.keys()];
    for (const id of ids) {
      this.invalidateContext(id, reason);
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

  hasOtherActiveAdContext(excludeContextId) {
    for (const [id, ctx] of this.#contexts.entries()) {
      if (!ctx.valid) continue;
      if (excludeContextId && id === excludeContextId) continue;
      if (ctx.adState?.isAdActive || ctx.adState?.primaryAdActive) return true;
    }
    return false;
  }

  getActiveAdSummary(channelEpoch = null) {
    let anyPrimaryAdActive = false;
    let anyUnresolvedAdActive = false;
    let activeStage = null;
    for (const ctx of this.#contexts.values()) {
      if (!ctx.valid) continue;
      if (channelEpoch !== null && ctx.channelEpoch !== channelEpoch) continue;
      if (ctx.adState?.primaryAdActive || ctx.adState?.isAdActive) {
        anyPrimaryAdActive = true;
        if (ctx.adState?.isAdActive) {
          anyUnresolvedAdActive = true;
          activeStage = ctx.adState.activeStage || activeStage;
        } else if (!activeStage) {
          activeStage = ctx.adState.activeStage || 'stage-2-clean-master';
        }
      }
    }
    return { anyPrimaryAdActive, anyUnresolvedAdActive, activeStage };
  }

  get size() {
    return this.#contexts.size;
  }

  getDiagnostics() {
    return {
      activeContexts: this.#contexts.size,
      maxContexts: this.#maxContexts,
      tombstones: this.#tombstones.size,
      rejectedCapacity: this.#rejectedCapacity,
      resurrectionBlocked: this.#resurrectionBlocked,
      invalidatedTotal: this.#invalidatedTotal,
    };
  }
}
