/**
 * PlayerRegistry — Central observer and identity registry for <video> players.
 *
 * Guarantees:
 * - Assigns unique internal player IDs.
 * - Tracks creation, removal, source changes, and playback telemetry.
 * - Conservative classification (never relies blindly on DOM order or element size).
 * - Never removes or mutates legitimate Twitch players.
 * - Never speculatively binds workers to players.
 * - Bounded capacity with safe cleanup via LifecycleScope.
 */

import { StateMachine } from './mediaStateMachine.js';

const DEFAULT_MAX_PLAYERS = 32;

function safeClassList(el) {
  try {
    return typeof el?.className === 'string' ? el.className.toLowerCase() : '';
  } catch {
    return '';
  }
}

function safeAttr(el, name) {
  try {
    return el?.getAttribute?.(name) || '';
  } catch {
    return '';
  }
}

function classifyPlayer(videoEl, doc) {
  if (!videoEl) return 'unknown';
  try {
    if (doc?.pictureInPictureElement && doc.pictureInPictureElement === videoEl) {
      return 'pip';
    }
  } catch {
    // Ignore cross-origin / restricted PiP access.
  }

  const testSelector = safeAttr(videoEl, 'data-test-selector').toLowerCase();
  const className = safeClassList(videoEl);

  if (testSelector.includes('ad-video') || className.includes('ad-video')) {
    return 'ad';
  }
  if (testSelector.includes('preview') || className.includes('preview-player')) {
    return 'preview';
  }
  try {
    const pbpSelector = '[data-a-target*="pbp"], [data-test-selector*="pbp"], [data-a-target*="picture-by-picture"], [data-test-selector*="picture-by-picture"], .picture-by-picture-player';
    const pbpContainer = videoEl.closest?.(pbpSelector);
    if (pbpContainer) {
      if (typeof pbpContainer.matches === 'function') {
        if (pbpContainer.matches(pbpSelector)) return 'pbp-side';
      } else {
        const containerAttrs = `${safeAttr(pbpContainer, 'data-a-target')} ${safeAttr(pbpContainer, 'data-test-selector')} ${safeClassList(pbpContainer)}`.toLowerCase();
        if (containerAttrs.includes('pbp') || containerAttrs.includes('picture-by-picture')) {
          return 'pbp-side';
        }
      }
    }
  } catch {
    // Ignore restricted DOM traversal
  }
  if (testSelector.includes('video-player') || safeAttr(videoEl, 'data-a-target') === 'video-player') {
    return 'main';
  }
  return 'unknown';
}

function readBufferedAhead(videoEl) {
  try {
    const buffered = videoEl?.buffered;
    const currentTime = Number(videoEl?.currentTime || 0);
    if (!buffered || buffered.length === 0) return 0;
    for (let i = 0; i < buffered.length; i += 1) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (currentTime >= start - 0.1 && currentTime <= end + 0.1) {
        return Math.max(0, end - currentTime);
      }
    }
    return 0;
  } catch {
    return 0;
  }
}

function readDecodedFrames(videoEl) {
  try {
    const q = videoEl?.getVideoPlaybackQuality?.();
    return q && Number.isFinite(q.totalVideoFrames) ? q.totalVideoFrames : null;
  } catch {
    return null;
  }
}

export class PlayerRegistry {
  #nextId = 1;
  #maxPlayers;
  #entries = new Map();
  #byElement = new WeakMap();
  #doc = null;
  #observer = null;
  #rejectedCapacity = 0;
  #removedTotal = 0;
  #logger;

  constructor({ maxPlayers = DEFAULT_MAX_PLAYERS, logger = null } = {}) {
    this.#maxPlayers = Math.max(1, maxPlayers);
    this.#logger = logger;
  }

  attach(doc, lifecycleScope = null) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    this.#doc = doc;
    this.scan();

    if (typeof MutationObserver === 'function' && doc.documentElement) {
      const observer = new MutationObserver(() => {
        this.scan();
      });
      this.#observer = observer;
      if (lifecycleScope?.observe) {
        lifecycleScope.observe(observer, doc.documentElement, {
          childList: true,
          subtree: true,
        });
      } else {
        observer.observe(doc.documentElement, {
          childList: true,
          subtree: true,
        });
      }
    }
  }

  register(videoEl) {
    if (!videoEl || typeof videoEl !== 'object') return null;
    const existingId = this.#byElement.get(videoEl);
    if (existingId && this.#entries.has(existingId)) {
      const entry = this.#entries.get(existingId);
      entry.classification = classifyPlayer(videoEl, this.#doc);
      entry.lastSeenAt = Date.now();
      return entry;
    }

    if (this.#entries.size >= this.#maxPlayers) {
      this.#rejectedCapacity += 1;
      return null;
    }

    const id = `player_${this.#nextId++}`;
    const now = Date.now();
    let containerElement = null;
    try {
      containerElement = videoEl.closest?.(
        '[data-a-target="video-player"], .video-player, [data-a-target*="pbp"], [data-test-selector*="pbp"], [data-a-target*="picture-by-picture"], [data-test-selector*="picture-by-picture"], .picture-by-picture-player'
      ) || null;
    } catch {
      containerElement = null;
    }
    const entry = {
      id,
      element: videoEl,
      containerElement,
      classification: classifyPlayer(videoEl, this.#doc),
      contextId: null,
      stateMachine: new StateMachine('player', 'discovered'),
      userPaused: false,
      lastCurrentTime: Number(videoEl.currentTime || 0),
      lastDecodedFrames: readDecodedFrames(videoEl),
      lastBufferedAhead: readBufferedAhead(videoEl),
      bufferingStartedAt: null,
      bufferingStartedCurrentTime: null,
      playbackResumedAt: null,
      totalBufferingMs: 0,
      bufferingEvents: 0,
      cancelledBufferingEvents: 0,
      lastBufferingOutcome: null,
      bufferListeners: null,
      createdAt: now,
      lastSeenAt: now,
    };

    this.#entries.set(id, entry);
    this.#byElement.set(videoEl, id);
    this.#attachBufferListeners(entry, videoEl);
    return entry;
  }

  #attachBufferListeners(entry, videoEl) {
    const stop = entry.bufferListeners;
    if (stop) {
      for (const [type, listener] of stop) entry.element?.removeEventListener?.(type, listener);
    }
    const onBuffering = (event) => {
      if (entry.bufferingStartedAt !== null || videoEl.paused || videoEl.seeking || videoEl.ended) return;
      entry.bufferingStartedAt = Date.now();
      entry.bufferingStartedCurrentTime = Number(videoEl.currentTime || 0);
      entry.playbackResumedAt = null;
      entry.bufferingEvents += 1;
      this.#logger?.debug?.('PlayerRegistry', 'Video buffering started', {
        playerId: entry.id,
        playerClass: entry.classification,
        contextId: entry.contextId,
        event: event?.type || 'unknown',
        currentTime: Number(videoEl.currentTime || 0),
        bufferedAheadSeconds: readBufferedAhead(videoEl),
      });
    };
    const onPlayback = (event) => {
      if (entry.bufferingStartedAt === null) return;
      if (event?.type === 'playing') {
        entry.playbackResumedAt = Date.now();
        return;
      }
      if (event?.type !== 'timeupdate' || videoEl.paused || videoEl.seeking ||
        Number(videoEl.currentTime || 0) <= entry.bufferingStartedCurrentTime + 0.05) return;
      const durationMs = Math.max(0, Date.now() - entry.bufferingStartedAt);
      entry.totalBufferingMs += durationMs;
      entry.lastBufferingDurationMs = durationMs;
      entry.lastBufferingOutcome = 'playback-progress-observed';
      entry.bufferingStartedAt = null;
      entry.bufferingStartedCurrentTime = null;
      entry.playbackResumedAt = null;
      this.#logger?.debug?.('PlayerRegistry', 'Video buffering ended', {
        playerId: entry.id,
        playerClass: entry.classification,
        contextId: entry.contextId,
        event: event?.type || 'unknown',
        outcome: 'playback-progress-observed',
        durationMs,
        playingToProgressMs: entry.playbackResumedAt === null ? null : Math.max(0, Date.now() - entry.playbackResumedAt),
        totalBufferingMs: entry.totalBufferingMs,
        currentTime: Number(videoEl.currentTime || 0),
        bufferedAheadSeconds: readBufferedAhead(videoEl),
      });
    };
    const onInterrupted = (event) => {
      if (entry.bufferingStartedAt === null) return;
      const durationMs = Math.max(0, Date.now() - entry.bufferingStartedAt);
      entry.cancelledBufferingEvents += 1;
      entry.lastBufferingOutcome = event?.type === 'pause' ? 'paused-before-progress' : event?.type || 'interrupted';
      entry.bufferingStartedAt = null;
      entry.bufferingStartedCurrentTime = null;
      entry.playbackResumedAt = null;
      this.#logger?.debug?.('PlayerRegistry', 'Buffering observation ended without confirmed playback progress', {
        playerId: entry.id,
        contextId: entry.contextId,
        event: event?.type || 'unknown',
        outcome: entry.lastBufferingOutcome,
        elapsedMs: durationMs,
      });
    };
    const listeners = [
      ['waiting', onBuffering], ['stalled', onBuffering], ['playing', onPlayback], ['timeupdate', onPlayback],
      ['pause', onInterrupted], ['seeking', onInterrupted], ['ended', onInterrupted],
    ];
    for (const [type, listener] of listeners) videoEl.addEventListener?.(type, listener);
    entry.bufferListeners = listeners;
  }

  scan() {
    if (!this.#doc || typeof this.#doc.querySelectorAll !== 'function') return 0;
    let videos = [];
    try {
      videos = [...this.#doc.querySelectorAll('video')];
    } catch {
      return 0;
    }

    const seenIds = new Set();
    for (const videoEl of videos) {
      let container = null;
      try {
        container = videoEl.closest?.('[data-a-target="video-player"], .video-player') || null;
      } catch {
        container = null;
      }
      const staleEntry = container
        ? [...this.#entries.values()].find((entry) => entry.element?.isConnected === false && entry.containerElement === container)
        : null;
      if (staleEntry && this.replaceElement(staleEntry.id, videoEl)) {
        seenIds.add(staleEntry.id);
        continue;
      }
      const entry = this.register(videoEl);
      if (entry) seenIds.add(entry.id);
    }

    for (const [id, entry] of [...this.#entries.entries()]) {
      if (!seenIds.has(id) && entry.element?.isConnected === false) {
        this.remove(id);
      }
    }
    return this.#entries.size;
  }

  getPlayer(id) {
    return this.#entries.get(id) || null;
  }

  getPlayers() {
    return [...this.#entries.values()];
  }

  getPlayerByElement(videoEl) {
    if (!videoEl || typeof videoEl !== 'object') return null;
    const id = this.#byElement.get(videoEl);
    return id ? this.#entries.get(id) || null : null;
  }

  replaceElement(playerId, videoEl) {
    const entry = this.#entries.get(playerId);
    if (!entry || !videoEl || typeof videoEl !== 'object') return false;
    if (entry.bufferingStartedAt !== null) {
      const durationMs = Math.max(0, Date.now() - entry.bufferingStartedAt);
      entry.cancelledBufferingEvents += 1;
      entry.lastBufferingOutcome = 'player-element-replaced';
      entry.bufferingStartedAt = null;
      entry.bufferingStartedCurrentTime = null;
      entry.playbackResumedAt = null;
      this.#logger?.debug?.('PlayerRegistry', 'Video buffering measurement ended on player element replacement', {
        playerId: entry.id,
        contextId: entry.contextId,
        durationMs,
        outcome: 'player-element-replaced',
        reason: 'player-element-replaced',
      });
    }
    const currentOwner = this.#byElement.get(videoEl);
    if (currentOwner && currentOwner !== playerId) return false;
    if (entry.element) {
      for (const [type, listener] of entry.bufferListeners || []) entry.element.removeEventListener?.(type, listener);
      this.#byElement.delete(entry.element);
    }
    entry.element = videoEl;
    entry.containerElement = videoEl.closest?.('[data-a-target="video-player"], .video-player') || entry.containerElement;
    entry.classification = classifyPlayer(videoEl, this.#doc);
    entry.lastCurrentTime = Number(videoEl.currentTime || 0);
    entry.lastDecodedFrames = readDecodedFrames(videoEl);
    entry.lastBufferedAhead = readBufferedAhead(videoEl);
    entry.lastSeenAt = Date.now();
    this.#byElement.set(videoEl, playerId);
    this.#attachBufferListeners(entry, videoEl);
    return true;
  }

  bindContext(playerId, contextId) {
    const entry = this.#entries.get(playerId);
    if (!entry) return false;
    entry.contextId = contextId || null;
    if (contextId) {
      entry.stateMachine.transition('attached', 'context-bound');
    }
    return true;
  }

  snapshotPlayback(playerId) {
    const entry = this.#entries.get(playerId);
    if (!entry || !entry.element) return null;
    const el = entry.element;
    const currentTime = Number(el.currentTime || 0);
    const decodedFrames = readDecodedFrames(el);
    const bufferedAhead = readBufferedAhead(el);
    const progressed = currentTime > entry.lastCurrentTime + 0.05;
    const frameProgressed = decodedFrames !== null
      && entry.lastDecodedFrames !== null
      && decodedFrames > entry.lastDecodedFrames;

    entry.lastCurrentTime = currentTime;
    entry.lastDecodedFrames = decodedFrames;
    entry.lastBufferedAhead = bufferedAhead;
    entry.lastSeenAt = Date.now();

    return {
      id: entry.id,
      classification: entry.classification,
      contextId: entry.contextId,
      state: entry.stateMachine.state,
      currentTime,
      readyState: Number(el.readyState || 0),
      paused: Boolean(el.paused),
      seeking: Boolean(el.seeking),
      bufferedAhead,
      decodedFrames,
      progressed,
      frameProgressed,
      userPaused: entry.userPaused,
    };
  }

  markUserPaused(playerId, isPaused) {
    const entry = this.#entries.get(playerId);
    if (!entry) return false;
    entry.userPaused = Boolean(isPaused);
    if (entry.userPaused) {
      entry.stateMachine.transition('paused-by-user', 'user-pause');
    }
    return true;
  }

  remove(playerId) {
    const entry = this.#entries.get(playerId);
    if (!entry) return false;
    for (const [type, listener] of entry.bufferListeners || []) entry.element?.removeEventListener?.(type, listener);
    entry.stateMachine.transition('removed', 'player-removed');
    this.#entries.delete(playerId);
    this.#removedTotal += 1;
    return true;
  }

  clear() {
    if (this.#observer) {
      try { this.#observer.disconnect(); } catch { /* ignore */ }
      this.#observer = null;
    }
    for (const id of [...this.#entries.keys()]) {
      this.remove(id);
    }
    this.#doc = null;
  }

  get size() {
    return this.#entries.size;
  }

  getDiagnostics() {
    const byClass = {};
    const playerEntries = [...this.#entries.values()];
    const areas = new Map();
    for (const entry of playerEntries) {
      try {
        const rect = entry.containerElement?.getBoundingClientRect?.() || entry.element?.getBoundingClientRect?.();
        areas.set(entry.id, rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0);
      } catch {
        areas.set(entry.id, 0);
      }
    }
    const visibleAreas = [...areas.values()].filter((area) => area > 0).sort((a, b) => b - a);
    for (const entry of this.#entries.values()) {
      byClass[entry.classification] = (byClass[entry.classification] || 0) + 1;
    }
    return {
      activePlayers: this.#entries.size,
      maxPlayers: this.#maxPlayers,
      rejectedCapacity: this.#rejectedCapacity,
      removedTotal: this.#removedTotal,
      byClass,
      players: playerEntries.map((entry) => {
        const area = areas.get(entry.id) || 0;
        const largestArea = visibleAreas[0] || 0;
        const secondArea = visibleAreas[1] || 0;
        const role = entry.classification === 'main'
          ? 'main'
          : area > 0 && visibleAreas.length === 1
            ? 'only-visible-candidate'
            : area > 0 && area === largestArea && area >= secondArea * 3
            ? 'main-candidate'
            : area > 0 && largestArea >= area * 3
              ? 'side-player'
              : 'ambiguous';
        return {
        id: entry.id,
        classification: entry.classification,
        role,
        containerArea: area,
        contextId: entry.contextId,
        state: entry.stateMachine.state,
        connected: entry.element?.isConnected !== false,
        paused: Boolean(entry.element?.paused),
        readyState: Number(entry.element?.readyState || 0),
        currentTime: Number(entry.element?.currentTime || 0),
        bufferedAheadSeconds: readBufferedAhead(entry.element),
        buffering: entry.bufferingStartedAt !== null,
        currentBufferingMs: entry.bufferingStartedAt !== null ? Date.now() - entry.bufferingStartedAt : 0,
        lastBufferingDurationMs: entry.lastBufferingDurationMs || 0,
        totalBufferingMs: entry.totalBufferingMs,
        bufferingEvents: entry.bufferingEvents,
        cancelledBufferingEvents: entry.cancelledBufferingEvents,
        lastBufferingOutcome: entry.lastBufferingOutcome,
        };
      }),
    };
  }
}
