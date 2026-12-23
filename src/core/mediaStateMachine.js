/**
 * MediaStateMachine — Explicit state-domain separation and guarded transitions.
 *
 * Separates:
 * - global product states
 * - channel states
 * - media context states
 * - player states
 * - worker states
 *
 * Invalid transitions are rejected and counted without disrupting stream playback.
 */

export const GLOBAL_STATES = Object.freeze([
  'initializing',
  'ready',
  'degraded',
  'destroying',
  'destroyed',
  'failed',
]);

export const CHANNEL_STATES = Object.freeze([
  'idle',
  'active',
  'switching',
  'invalidated',
]);

export const MEDIA_STATES = Object.freeze([
  'initializing',
  'source-mapped',
  'live',
  'ad-detected',
  'acquiring',
  'clean-verified',
  'clean-handoff',
  'recovery',
  'safe-fallback',
  'channel-switch',
  'invalidated',
  'teardown',
]);

export const PLAYER_STATES = Object.freeze([
  'discovered',
  'attached',
  'playing',
  'paused-by-user',
  'paused-auto',
  'buffering',
  'stalled',
  'recovering',
  'removed',
]);

export const WORKER_STATES = Object.freeze([
  'created',
  'ready',
  'active',
  'degraded',
  'invalidated',
  'terminated',
]);

const GLOBAL_TRANSITIONS = Object.freeze({
  initializing: new Set(['ready', 'degraded', 'failed', 'destroying']),
  ready: new Set(['degraded', 'destroying', 'failed']),
  degraded: new Set(['ready', 'destroying', 'failed']),
  failed: new Set(['destroying', 'initializing']),
  destroying: new Set(['destroyed']),
  destroyed: new Set(['initializing']),
});

const CHANNEL_TRANSITIONS = Object.freeze({
  idle: new Set(['active', 'switching', 'invalidated']),
  active: new Set(['switching', 'invalidated', 'idle']),
  switching: new Set(['active', 'invalidated', 'idle']),
  invalidated: new Set(['idle', 'active']),
});

const MEDIA_TRANSITIONS = Object.freeze({
  initializing: new Set(['source-mapped', 'live', 'ad-detected', 'safe-fallback', 'channel-switch', 'invalidated', 'teardown']),
  'source-mapped': new Set(['live', 'ad-detected', 'acquiring', 'clean-verified', 'safe-fallback', 'channel-switch', 'invalidated', 'teardown']),
  live: new Set(['ad-detected', 'acquiring', 'recovery', 'safe-fallback', 'channel-switch', 'invalidated', 'teardown', 'source-mapped']),
  'ad-detected': new Set(['acquiring', 'clean-verified', 'clean-handoff', 'live', 'recovery', 'safe-fallback', 'channel-switch', 'invalidated', 'teardown']),
  acquiring: new Set(['clean-verified', 'safe-fallback', 'ad-detected', 'live', 'channel-switch', 'invalidated', 'teardown']),
  'clean-verified': new Set(['clean-handoff', 'live', 'ad-detected', 'safe-fallback', 'channel-switch', 'invalidated', 'teardown']),
  'clean-handoff': new Set(['live', 'recovery', 'ad-detected', 'safe-fallback', 'channel-switch', 'invalidated', 'teardown']),
  recovery: new Set(['live', 'ad-detected', 'safe-fallback', 'channel-switch', 'invalidated', 'teardown']),
  'safe-fallback': new Set(['live', 'ad-detected', 'acquiring', 'recovery', 'channel-switch', 'invalidated', 'teardown']),
  'channel-switch': new Set(['initializing', 'source-mapped', 'invalidated', 'teardown']),
  invalidated: new Set(['teardown']),
  teardown: new Set([]),
});

const PLAYER_TRANSITIONS = Object.freeze({
  discovered: new Set(['attached', 'playing', 'paused-by-user', 'paused-auto', 'buffering', 'removed']),
  attached: new Set(['playing', 'paused-by-user', 'paused-auto', 'buffering', 'stalled', 'recovering', 'removed']),
  playing: new Set(['paused-by-user', 'paused-auto', 'buffering', 'stalled', 'recovering', 'attached', 'removed']),
  'paused-by-user': new Set(['playing', 'buffering', 'attached', 'removed']),
  'paused-auto': new Set(['playing', 'paused-by-user', 'buffering', 'stalled', 'recovering', 'attached', 'removed']),
  buffering: new Set(['playing', 'paused-by-user', 'paused-auto', 'stalled', 'recovering', 'attached', 'removed']),
  stalled: new Set(['recovering', 'playing', 'buffering', 'paused-by-user', 'paused-auto', 'removed']),
  recovering: new Set(['playing', 'buffering', 'stalled', 'paused-by-user', 'paused-auto', 'removed']),
  removed: new Set([]),
});

const WORKER_TRANSITIONS = Object.freeze({
  created: new Set(['ready', 'active', 'degraded', 'invalidated', 'terminated']),
  ready: new Set(['active', 'degraded', 'invalidated', 'terminated']),
  active: new Set(['degraded', 'invalidated', 'terminated']),
  degraded: new Set(['active', 'invalidated', 'terminated']),
  invalidated: new Set(['terminated']),
  terminated: new Set([]),
});

const DOMAIN_TABLES = Object.freeze({
  global: GLOBAL_TRANSITIONS,
  channel: CHANNEL_TRANSITIONS,
  media: MEDIA_TRANSITIONS,
  player: PLAYER_TRANSITIONS,
  worker: WORKER_TRANSITIONS,
});

export function canTransition(domain, fromState, toState) {
  const table = DOMAIN_TABLES[domain];
  if (!table) return false;
  if (fromState === toState) return true;
  const allowed = table[fromState];
  return Boolean(allowed && allowed.has(toState));
}

export class StateMachine {
  #domain;
  #state;
  #transitions = 0;
  #rejected = 0;
  #lastRejected = null;
  #history = [];
  #maxHistory;

  constructor(domain, initialState, { maxHistory = 16 } = {}) {
    if (!DOMAIN_TABLES[domain]) {
      throw new Error(`Unknown state machine domain: ${String(domain)}`);
    }
    if (!DOMAIN_TABLES[domain][initialState]) {
      throw new Error(`Invalid initial state "${String(initialState)}" for domain "${domain}"`);
    }
    this.#domain = domain;
    this.#state = initialState;
    this.#maxHistory = Math.max(0, maxHistory);
  }

  get domain() {
    return this.#domain;
  }

  get state() {
    return this.#state;
  }

  transition(nextState, reason = null) {
    if (nextState === this.#state) return true;
    if (!canTransition(this.#domain, this.#state, nextState)) {
      this.#rejected += 1;
      this.#lastRejected = {
        from: this.#state,
        to: nextState,
        reason: reason || 'invalid-transition',
        ts: Date.now(),
      };
      return false;
    }
    const prev = this.#state;
    this.#state = nextState;
    this.#transitions += 1;
    if (this.#maxHistory > 0) {
      this.#history.push({ from: prev, to: nextState, reason: reason || null, ts: Date.now() });
      if (this.#history.length > this.#maxHistory) {
        this.#history.shift();
      }
    }
    return true;
  }

  getDiagnostics() {
    return {
      domain: this.#domain,
      state: this.#state,
      transitions: this.#transitions,
      rejected: this.#rejected,
      lastRejected: this.#lastRejected ? { ...this.#lastRejected } : null,
      recent: this.#history.slice(-5),
    };
  }
}
