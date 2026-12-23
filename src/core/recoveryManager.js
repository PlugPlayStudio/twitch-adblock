/**
 * RecoveryManager — Context-scoped, bounded playback recovery, watchdog, and
 * automatic Safe Mode coordinator.
 *
 * Guarantees:
 * - Bounded recovery attempts and cooldown per context/player.
 * - Rejects stale epochs/generations.
 * - Never auto-resumes a user-initiated or unknown-origin pause.
 * - Prevents competing recovery actions on the same context.
 * - Activates context-scoped Safe Mode strictly on verified recurring faults
 *   (never on healthy playback, short buffering, user pause, or throttling).
 * - Automatically exits Safe Mode only after sustained verified progress with
 *   anti-flapping hysteresis (never on a single play() promise).
 * - Never disables ad blocking or authorizes automatic ad-passthrough.
 */

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_COOLDOWN_MS = 2200;
const DEFAULT_SAFE_MODE_MIN_DWELL_MS = 15_000;
const DEFAULT_SAFE_MODE_MAX_DWELL_MS = 45_000;
const DEFAULT_SAFE_MODE_EXIT_STABLE_CHECKS = 4;
const DEFAULT_SAFE_MODE_EXIT_STABLE_MS = 10_000;

const SAFE_MODE_THRESHOLDS = Object.freeze({
  'repeated-recovery-failure': 2,
  'decoder-stall': 2,
  'recurring-timeline-incompatibility': 2,
  'repeated-auto-pause': 2,
  'unresolved-recovery-conflict': 2,
});

function createWatchdogEntry(contextId, channelEpoch) {
  return {
    contextId,
    channelEpoch,
    watchdogState: 'normal', // normal | issue-detected | recovering | safe-mode | recovered
    safeModeActive: false,
    safeModeReason: null,
    safeModeActivatedAt: 0,
    safeModeExitEligibleAt: 0,
    safeModeEntryCount: 0,
    consecutiveHealthyChecks: 0,
    stableSinceAt: 0,
    lastRecoveredAt: 0,
    lastTrigger: null,
    lastPauseOrigin: null,
    lastRecoveryOwner: null,
    lastRecoveryAction: null,
    lastRecoveryOutcome: null,
    lastEventAt: 0,
    signalCounts: {
      'repeated-recovery-failure': 0,
      'decoder-stall': 0,
      'recurring-timeline-incompatibility': 0,
      'repeated-auto-pause': 0,
      'unresolved-recovery-conflict': 0,
    },
  };
}

export class RecoveryManager {
  #states = new Map();
  #watchdogStates = new Map();
  #maxAttempts;
  #cooldownMs;
  #safeModeMinDwellMs;
  #safeModeMaxDwellMs;
  #safeModeExitStableChecks;
  #safeModeExitStableMs;
  #tokenSeq = 0;
  #allowedTotal = 0;
  #blockedTotal = 0;
  #staleRejected = 0;
  #safeModeTransitionsTotal = 0;
  #safeModeExitsTotal = 0;
  #conflictsPreventedTotal = 0;

  constructor({
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    safeModeMinDwellMs = DEFAULT_SAFE_MODE_MIN_DWELL_MS,
    safeModeMaxDwellMs = DEFAULT_SAFE_MODE_MAX_DWELL_MS,
    safeModeExitStableChecks = DEFAULT_SAFE_MODE_EXIT_STABLE_CHECKS,
    safeModeExitStableMs = DEFAULT_SAFE_MODE_EXIT_STABLE_MS,
  } = {}) {
    this.#maxAttempts = Math.max(1, maxAttempts);
    this.#cooldownMs = Math.max(0, cooldownMs);
    this.#safeModeMinDwellMs = Math.max(0, safeModeMinDwellMs);
    this.#safeModeMaxDwellMs = Math.max(this.#safeModeMinDwellMs, safeModeMaxDwellMs);
    this.#safeModeExitStableChecks = Math.max(1, safeModeExitStableChecks);
    this.#safeModeExitStableMs = Math.max(0, safeModeExitStableMs);
  }

  #getOrCreateWatchdog(contextId, channelEpoch = 0) {
    let entry = this.#watchdogStates.get(contextId);
    if (!entry || entry.channelEpoch !== channelEpoch) {
      entry = createWatchdogEntry(contextId, channelEpoch);
      this.#watchdogStates.set(contextId, entry);
    }
    return entry;
  }

  #activateSafeMode(entry, trigger, now) {
    if (entry.safeModeActive) {
      entry.safeModeReason = entry.safeModeReason || trigger;
      entry.consecutiveHealthyChecks = 0;
      entry.stableSinceAt = 0;
      // Extend dwell on recurring fault inside Safe Mode to prevent flapping.
      entry.safeModeExitEligibleAt = Math.max(
        entry.safeModeExitEligibleAt,
        now + Math.min(this.#safeModeMaxDwellMs, this.#safeModeMinDwellMs)
      );
      entry.lastTrigger = trigger;
      entry.lastEventAt = now;
      return false;
    }
    entry.safeModeEntryCount += 1;
    const scaledDwellMs = Math.min(
      this.#safeModeMaxDwellMs,
      Math.round(this.#safeModeMinDwellMs * Math.pow(1.5, Math.min(entry.safeModeEntryCount - 1, 3)))
    );
    entry.safeModeActive = true;
    entry.safeModeReason = trigger;
    entry.safeModeActivatedAt = now;
    entry.safeModeExitEligibleAt = now + scaledDwellMs;
    entry.consecutiveHealthyChecks = 0;
    entry.stableSinceAt = 0;
    entry.watchdogState = 'safe-mode';
    entry.lastTrigger = trigger;
    entry.lastEventAt = now;
    this.#safeModeTransitionsTotal += 1;
    return true;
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
    if (state.inFlight && now - state.lastAttemptAt >= 30_000) {
      // Auto-release abandoned in-flight lease so recovery cannot stay permanently wedged.
      state.inFlight = false;
      this.#staleRejected += 1;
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
    const wd = this.#getOrCreateWatchdog(contextId, channelEpoch);
    if (!wd.safeModeActive) wd.watchdogState = 'recovering';
    wd.lastRecoveryAction = 'begin-attempt';
    wd.lastEventAt = now;
    return { ...next };
  }

  endAttempt(token, { succeeded = false, cancelled = false, now = Date.now() } = {}) {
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
    const wd = this.#getOrCreateWatchdog(token.contextId, token.channelEpoch);
    if (succeeded) {
      state.attempts = 0;
      state.cooldownUntil = null;
      wd.lastRecoveryOutcome = 'succeeded';
      if (!wd.safeModeActive) {
        wd.watchdogState = 'recovered';
        wd.lastRecoveredAt = now;
      }
      wd.lastEventAt = now;
    } else if (cancelled) {
      state.attempts = Math.max(0, state.attempts - 1);
      state.cooldownUntil = null;
      wd.lastRecoveryOutcome = 'cancelled';
      if (!wd.safeModeActive && wd.watchdogState === 'recovering') {
        wd.watchdogState = 'normal';
      }
      wd.lastEventAt = now;
    } else {
      wd.lastRecoveryOutcome = 'failed';
      wd.lastEventAt = now;
      const exhausted = state.attempts >= this.#maxAttempts;
      this.recordWatchdogSignal({
        contextId: token.contextId,
        channelEpoch: token.channelEpoch,
        trigger: 'repeated-recovery-failure',
        forceSafeMode: exhausted,
        now,
      });
    }
    return true;
  }

  confirmStablePlayback({ contextId, channelEpoch = 0, now = Date.now() } = {}) {
    if (!contextId) return false;
    const state = this.#states.get(contextId);
    if (state && state.channelEpoch === channelEpoch && state.inFlight) return false;
    if (state && state.channelEpoch === channelEpoch) {
      state.attempts = 0;
      state.cooldownUntil = null;
    }
    const wd = this.#watchdogStates.get(contextId);
    if (wd && wd.channelEpoch === channelEpoch) {
      wd.lastRecoveryOutcome = 'stable-confirmed';
      if (!wd.safeModeActive && (wd.watchdogState === 'recovered' || wd.watchdogState === 'issue-detected')) {
        wd.watchdogState = 'normal';
      }
      wd.lastEventAt = now;
    }
    return Boolean(state && state.channelEpoch === channelEpoch);
  }

  recordWatchdogSignal({
    contextId,
    channelEpoch = 0,
    trigger,
    pauseOrigin = null,
    recoveryOwner = null,
    action = null,
    forceSafeMode = false,
    now = Date.now(),
  } = {}) {
    if (!contextId || !trigger || !(trigger in SAFE_MODE_THRESHOLDS)) {
      return { activatedSafeMode: false, safeModeActive: false, watchdogState: 'normal' };
    }
    const entry = this.#getOrCreateWatchdog(contextId, channelEpoch);
    entry.signalCounts[trigger] = (entry.signalCounts[trigger] || 0) + 1;
    entry.consecutiveHealthyChecks = 0;
    entry.stableSinceAt = 0;
    entry.lastTrigger = trigger;
    if (pauseOrigin) entry.lastPauseOrigin = pauseOrigin;
    if (recoveryOwner) entry.lastRecoveryOwner = recoveryOwner;
    if (action) entry.lastRecoveryAction = action;
    entry.lastEventAt = now;

    const threshold = SAFE_MODE_THRESHOLDS[trigger];
    let activatedSafeMode = false;
    if (forceSafeMode || entry.signalCounts[trigger] >= threshold || entry.safeModeActive) {
      activatedSafeMode = this.#activateSafeMode(entry, trigger, now);
    } else if (!entry.safeModeActive) {
      entry.watchdogState = 'issue-detected';
    }
    return {
      activatedSafeMode,
      safeModeActive: entry.safeModeActive,
      safeModeReason: entry.safeModeReason,
      watchdogState: entry.watchdogState,
      signalCount: entry.signalCounts[trigger],
    };
  }

  recordRecoveryConflict({
    contextId,
    channelEpoch = 0,
    requestedOwner = null,
    activeOwner = null,
    now = Date.now(),
  } = {}) {
    this.#conflictsPreventedTotal += 1;
    if (!contextId) return { activatedSafeMode: false, safeModeActive: false };
    const entry = this.#getOrCreateWatchdog(contextId, channelEpoch);
    entry.lastRecoveryOwner = activeOwner || entry.lastRecoveryOwner;
    entry.lastRecoveryAction = requestedOwner ? `conflict-deferred:${requestedOwner}` : 'conflict-deferred';
    entry.lastEventAt = now;
    return this.recordWatchdogSignal({
      contextId,
      channelEpoch,
      trigger: 'unresolved-recovery-conflict',
      recoveryOwner: activeOwner,
      action: entry.lastRecoveryAction,
      now,
    });
  }

  recordPauseOrigin({ contextId, channelEpoch = 0, pauseOrigin, now = Date.now() } = {}) {
    if (!contextId || !pauseOrigin) return;
    const entry = this.#getOrCreateWatchdog(contextId, channelEpoch);
    entry.lastPauseOrigin = pauseOrigin;
    entry.lastEventAt = now;
  }

  recordHealthyProgress({
    contextId,
    channelEpoch = 0,
    timelineCompatible = true,
    playerValid = true,
    now = Date.now(),
  } = {}) {
    if (!contextId) {
      return { exitedSafeMode: false, safeModeActive: false, watchdogState: 'normal' };
    }
    const entry = this.#watchdogStates.get(contextId);
    if (!entry || entry.channelEpoch !== channelEpoch) {
      return { exitedSafeMode: false, safeModeActive: false, watchdogState: 'normal' };
    }
    if (!timelineCompatible || !playerValid) {
      entry.consecutiveHealthyChecks = 0;
      entry.stableSinceAt = 0;
      return { exitedSafeMode: false, safeModeActive: entry.safeModeActive, watchdogState: entry.watchdogState };
    }
    // Never touch healthy contexts that have no active issue or Safe Mode state.
    if (entry.watchdogState === 'normal' && !entry.safeModeActive) {
      return { exitedSafeMode: false, safeModeActive: false, watchdogState: 'normal' };
    }

    if (entry.stableSinceAt === 0) entry.stableSinceAt = now;
    entry.consecutiveHealthyChecks += 1;
    entry.lastEventAt = now;

    if (entry.safeModeActive) {
      const dwellMet = now >= entry.safeModeExitEligibleAt;
      const checksMet = entry.consecutiveHealthyChecks >= this.#safeModeExitStableChecks;
      const durationMet = now - entry.stableSinceAt >= this.#safeModeExitStableMs;
      if (dwellMet && checksMet && durationMet) {
        entry.safeModeActive = false;
        entry.safeModeReason = null;
        entry.safeModeActivatedAt = 0;
        entry.safeModeExitEligibleAt = 0;
        entry.watchdogState = 'recovered';
        entry.lastRecoveredAt = now;
        entry.lastRecoveryOutcome = 'safe-mode-exited-stable';
        for (const k of Object.keys(entry.signalCounts)) entry.signalCounts[k] = 0;
        this.#safeModeExitsTotal += 1;
        const rState = this.#states.get(contextId);
        if (rState && rState.channelEpoch === channelEpoch && !rState.inFlight) {
          rState.attempts = 0;
          rState.cooldownUntil = null;
        }
        return { exitedSafeMode: true, safeModeActive: false, watchdogState: 'recovered' };
      }
      return { exitedSafeMode: false, safeModeActive: true, watchdogState: 'safe-mode' };
    }

    if (entry.watchdogState === 'recovered' && entry.consecutiveHealthyChecks >= 2) {
      entry.watchdogState = 'normal';
      entry.lastTrigger = null;
      return { exitedSafeMode: false, safeModeActive: false, watchdogState: 'normal' };
    }
    if (
      (entry.watchdogState === 'issue-detected' || entry.watchdogState === 'recovering') &&
      entry.consecutiveHealthyChecks >= 2
    ) {
      entry.watchdogState = 'recovered';
      entry.lastRecoveredAt = now;
      entry.lastRecoveryOutcome = 'progress-verified';
      for (const k of Object.keys(entry.signalCounts)) entry.signalCounts[k] = 0;
      return { exitedSafeMode: false, safeModeActive: false, watchdogState: 'recovered' };
    }
    return { exitedSafeMode: false, safeModeActive: false, watchdogState: entry.watchdogState };
  }

  isSafeModeActive(contextId, channelEpoch = null) {
    if (!contextId) return false;
    const entry = this.#watchdogStates.get(contextId);
    if (!entry) return false;
    if (channelEpoch !== null && entry.channelEpoch !== channelEpoch) return false;
    return entry.safeModeActive === true;
  }

  getWatchdogState(contextId, channelEpoch = null) {
    if (!contextId) return null;
    const entry = this.#watchdogStates.get(contextId);
    if (!entry) return null;
    if (channelEpoch !== null && entry.channelEpoch !== channelEpoch) return null;
    return { ...entry, signalCounts: { ...entry.signalCounts } };
  }

  getGlobalWatchdogSummary(channelEpoch = null) {
    let watchdogState = 'normal';
    let safeModeContextCount = 0;
    let safeModeReason = null;
    let watchdogTrigger = null;
    let lastPauseOrigin = null;
    let lastRecoveryOwner = null;
    let lastRecoveryAction = null;
    let lastRecoveryOutcome = null;
    let latestEventAt = -1;

    for (const entry of this.#watchdogStates.values()) {
      if (channelEpoch !== null && entry.channelEpoch !== channelEpoch) continue;
      if (entry.safeModeActive) {
        safeModeContextCount += 1;
        watchdogState = 'safe-mode';
        safeModeReason = safeModeReason || entry.safeModeReason;
      } else if (watchdogState !== 'safe-mode') {
        if (entry.watchdogState === 'recovering') watchdogState = 'recovering';
        else if (entry.watchdogState === 'issue-detected' && watchdogState !== 'recovering') watchdogState = 'issue-detected';
        else if (entry.watchdogState === 'recovered' && watchdogState === 'normal') watchdogState = 'recovered';
      }
      if (entry.lastEventAt >= latestEventAt) {
        latestEventAt = entry.lastEventAt;
        watchdogTrigger = entry.lastTrigger;
        lastPauseOrigin = entry.lastPauseOrigin;
        lastRecoveryOwner = entry.lastRecoveryOwner;
        lastRecoveryAction = entry.lastRecoveryAction;
        lastRecoveryOutcome = entry.lastRecoveryOutcome;
      }
    }

    return {
      watchdogState,
      watchdogTrigger,
      safeModeActive: safeModeContextCount > 0,
      safeModeReason,
      safeModeContextCount,
      safeModeTransitionsCount: this.#safeModeTransitionsTotal,
      safeModeExitsCount: this.#safeModeExitsTotal,
      recoveryConflictsPreventedCount: this.#conflictsPreventedTotal,
      lastPauseOrigin,
      lastRecoveryOwner,
      lastRecoveryAction,
      lastRecoveryOutcome,
    };
  }

  invalidateContext(contextId) {
    const removedState = this.#states.delete(contextId);
    const removedWd = this.#watchdogStates.delete(contextId);
    return removedState || removedWd;
  }

  clear() {
    this.#states.clear();
    this.#watchdogStates.clear();
  }

  getDiagnostics() {
    let safeModeContexts = 0;
    for (const entry of this.#watchdogStates.values()) {
      if (entry.safeModeActive) safeModeContexts += 1;
    }
    return {
      trackedContexts: this.#states.size,
      trackedWatchdogContexts: this.#watchdogStates.size,
      safeModeContexts,
      allowedTotal: this.#allowedTotal,
      blockedTotal: this.#blockedTotal,
      staleRejected: this.#staleRejected,
      safeModeTransitionsTotal: this.#safeModeTransitionsTotal,
      safeModeExitsTotal: this.#safeModeExitsTotal,
      conflictsPreventedTotal: this.#conflictsPreventedTotal,
    };
  }
}
