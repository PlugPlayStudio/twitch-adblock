/**
 * PlaybackManager — Context-scoped playback state evaluator backed by PlayerRegistry.
 *
 * Guarantees:
 * - Evaluates actual playback progress and decoded frames (never treats play() or readyState=4 alone as success).
 * - Protects user-initiated pauses.
 * - Keeps independent players isolated.
 */

export class PlaybackManager {
  #playerRegistry;
  #lastSnapshotByPlayer = new Map();
  #stalledChecks = 0;

  constructor({ playerRegistry }) {
    this.#playerRegistry = playerRegistry;
  }

  evaluateVideo(videoEl) {
    if (!videoEl || !this.#playerRegistry) return null;
    const entry = this.#playerRegistry.register(videoEl);
    if (!entry) return null;
    const snap = this.#playerRegistry.snapshotPlayback(entry.id);
    if (!snap) return null;
    this.#lastSnapshotByPlayer.set(entry.id, snap);

    let classification = 'unknown';
    if (snap.userPaused) {
      classification = 'paused-by-user';
    } else if (snap.paused) {
      classification = 'paused-auto';
    } else if (snap.progressed || snap.frameProgressed) {
      classification = 'playing';
      entry.stateMachine.transition('playing', 'progress-verified');
    } else if (snap.bufferedAhead >= 0.25 && snap.readyState >= 3) {
      classification = 'stalled';
      this.#stalledChecks += 1;
      entry.stateMachine.transition('stalled', 'buffer-without-progress');
    } else if (snap.readyState < 3) {
      classification = 'buffering';
      entry.stateMachine.transition('buffering', 'low-ready-state');
    }

    return { ...snap, playbackState: classification };
  }

  markUserPaused(videoEl, isPaused) {
    if (!videoEl || !this.#playerRegistry) return false;
    const entry = this.#playerRegistry.getPlayerByElement(videoEl) || this.#playerRegistry.register(videoEl);
    if (!entry) return false;
    return this.#playerRegistry.markUserPaused(entry.id, isPaused);
  }

  removePlayer(playerId) {
    if (!playerId) return false;
    return this.#lastSnapshotByPlayer.delete(playerId);
  }

  clear() {
    this.#lastSnapshotByPlayer.clear();
  }

  getDiagnostics() {
    return {
      trackedPlayers: this.#lastSnapshotByPlayer.size,
      stalledChecks: this.#stalledChecks,
    };
  }
}
