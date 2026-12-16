import {
  extractChannelFromUrl,
  extractCodecsFromUrl,
  extractLastCleanSegment,
  filterMasterCodecs,
  hasAdMarkers,
  inspectMediaAds,
  isMasterPlaylist,
  isMediaPlaylist,
  rewriteMediaPlaylist,
} from './hlsParser.js';

const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const PROXY_TIMEOUT_MS = 2500;
const BACKUP_CACHE_TTL_MS = 10_000;
const TOKEN_CACHE_TTL_MS = 60_000;
const AD_HOLD_WINDOW_MS = 7000;
const ZERO_LIVE_FALLBACK_THRESHOLD_MS = 5000;
const STAGE2_WARN_COOLDOWN_MS = 5000;
const STAGE2_FAIL_COOLDOWN_MS = 25_000;
const STAGE2_REQUEST_TIMEOUT_MS = 1200;
const STAGE2_WATERFALL_BUDGET_MS = 1200;
const SAFE_BUFFER_MARGIN_S = 0.25;
const DEVICE_ID = Array.from({ length: 32 }, () =>
  Math.floor(Math.random() * 36).toString(36)
).join('');

const WATERFALL_PROFILES = [
  { id: 'ps4', playerType: 'site' },
  { id: 'android', playerType: 'mobile' },
  { id: 'pbp', playerType: 'picture-by-picture' },
  { id: 'autoplay', playerType: 'autoplay' },
  { id: 'embed', playerType: 'embed' },
  { id: 'popout', playerType: 'popout' },
];

// Use platform: "web" consistently; Twitch GQL rejects non-web $platform values on web Client-ID.
const PLAYBACK_TOKEN_QUERY = `
query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $playerType: String!) {
  streamPlaybackAccessToken(
    channelName: $login,
    params: { platform: "web", playerBackend: "mediaplayer", playerType: $playerType }
  ) @include(if: $isLive) {
    value
    signature
    __typename
  }
}
`.trim();

/**
 * Three-stage adblock stream pipeline:
 * Stage 1: Optional backend manifest proxy (with silent fallback on error/timeout)
 * Stage 2: Local multi-profile waterfall (ps4, android, pbp, autoplay)
 * Stage 3: Strict segment filtering & codec guard
 */
export class AdblockEngine {
  constructor({ configStore, logger, nativeFetch }) {
    this.configStore = configStore;
    this.logger = logger;
    this.nativeFetch = nativeFetch;

    this.currentChannel = null;
    this.backupUrlCache = new Map(); // channel -> { variantUrl, profileId, fetchedAt }
    this.tokenCache = new Map(); // `${channel}:${playerType}` -> { value, signature, fetchedAt }
    this.lastCleanSegment = new Map(); // channel -> { tags, uri }
    this.statusListeners = new Set();

    this.wasMutedBeforeAd = null;
    this.stallTimer = null;
    this.stalledSince = 0;
    this.lastStallVideoTime = null;
    this.lastNudgeAt = 0;
    this.lastEntryRecoveryAt = 0;
    this.entryRecoveryTimer = null;
    this.channelSwitchedAt = 0;
    this.channelEntryRecovered = false;
    this.channelEpoch = 0;
    this.lastAdSignalAt = 0;
    this.adBreakStartedAt = 0;
    this.firstLiveDuringAdAt = 0;
    this.lastLiveSegmentsBefore = null;
    this.zeroLiveSince = 0;
    this.zeroLiveFallbackActive = false;
    this.holdTimer = null;
    this.lastStage2Warn = { channel: null, at: 0 };
    this.stage2CooldownUntil = new Map();
    this.inFlightBackup = new Map();

    this.configStore.subscribe((nextCfg) => {
      if (!nextCfg.autoMuteAds && !this.zeroLiveFallbackActive && this.wasMutedBeforeAd !== null) {
        this.#syncAutoMute(false);
      }
    });

    this.status = {
      activeStage: 'idle',
      lastChannel: null,
      isAdActive: false,
      adsBlockedCount: 0,
      proxyStatus: 'disabled', // disabled | ok | fallback
      activeProfile: null,
    };
  }

  getStatus() {
    return { ...this.status };
  }

  subscribeStatus(listener) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  #updateStatus(patch) {
    const prevAdActive = this.status.isAdActive;
    this.status = { ...this.status, ...patch };

    if (prevAdActive !== this.status.isAdActive) {
      this.#syncAutoMute(this.status.isAdActive);
      this.#syncStallGuard(this.status.isAdActive);
    }

    for (const listener of this.statusListeners) {
      try {
        listener({ ...this.status });
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  #handleChannelChange(nextChannel) {
    if (!nextChannel || nextChannel === this.currentChannel) return;

    const hadPrevious = this.currentChannel !== null;
    this.currentChannel = nextChannel;

    if (!hadPrevious) {
      this.#updateStatus({ lastChannel: nextChannel });
      return;
    }

    // Reset previous channel's backup cache and active ad-break/hold state on switch.
    this.channelEpoch += 1;
    this.backupUrlCache.clear();
    this.tokenCache.clear();
    this.lastCleanSegment.clear();
    this.stage2CooldownUntil.clear();
    this.inFlightBackup.clear();
    this.lastAdSignalAt = 0;
    this.adBreakStartedAt = 0;
    this.firstLiveDuringAdAt = 0;
    this.lastLiveSegmentsBefore = null;
    this.stalledSince = 0;
    this.lastStallVideoTime = null;
    this.lastNudgeAt = 0;
    this.lastEntryRecoveryAt = 0;
    if (this.entryRecoveryTimer !== null) {
      clearTimeout(this.entryRecoveryTimer);
      this.entryRecoveryTimer = null;
    }
    this.channelSwitchedAt = Date.now();
    this.channelEntryRecovered = false;
    this.lastStage2Warn = { channel: null, at: 0 };
    this.#clearHoldTimer();
    this.#clearZeroLiveFallback('channel changed');

    this.#updateStatus({
      lastChannel: nextChannel,
      isAdActive: false,
      activeProfile: null,
      activeStage: this.status.proxyStatus === 'ok' ? 'stage-1-proxy' : 'idle',
    });
  }

  #getBufferAheadSeconds() {
    if (typeof document === 'undefined') return null;
    const video = document.querySelector('video');
    if (!video || video.buffered.length === 0) return 0;
    const bufferEnd = video.buffered.end(video.buffered.length - 1);
    return Number(Math.max(0, bufferEnd - video.currentTime).toFixed(3));
  }

  #clearHoldTimer() {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  #refreshHoldTimer() {
    this.#clearHoldTimer();
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (!this.status.isAdActive) return;
      if (Date.now() - this.lastAdSignalAt >= AD_HOLD_WINDOW_MS) {
        this.#clearZeroLiveFallback('ad hold window expired');
        this.#updateStatus({
          isAdActive: false,
          activeStage: this.status.proxyStatus === 'ok' ? 'stage-1-proxy' : 'idle',
          activeProfile: null,
        });
      }
    }, AD_HOLD_WINDOW_MS);
  }

  #clearZeroLiveFallback(reason) {
    const wasActive = this.zeroLiveFallbackActive;
    const hadStreak = this.zeroLiveSince !== 0;
    this.zeroLiveSince = 0;
    this.zeroLiveFallbackActive = false;

    if (wasActive) {
      this.logger.debug('Engine', `Cleared zero-live-segment fallback (${reason})`);
      this.#syncAutoMute(this.status.isAdActive);
    } else if (hadStreak) {
      this.logger.debug('Engine', `Reset zero-live-segment streak (${reason})`);
    }
  }

  #syncAutoMute(isAdActive) {
    if (typeof document === 'undefined') return;
    const cfg = this.configStore.get();
    const video = document.querySelector('video');
    if (!video) return;

    const shouldMute = cfg.autoMuteAds || this.zeroLiveFallbackActive;
    if (!shouldMute) {
      if (this.wasMutedBeforeAd !== null) {
        video.muted = this.wasMutedBeforeAd;
        this.wasMutedBeforeAd = null;
        this.logger.debug('Engine', 'Restored player mute state (autoMuteAds disabled)');
      }
      return;
    }

    if (isAdActive) {
      if (this.wasMutedBeforeAd === null) {
        this.wasMutedBeforeAd = video.muted;
      }
      if (!video.muted) {
        video.muted = true;
        this.logger.debug('Engine', 'Auto-muted player during ad break');
      }
    } else if (this.wasMutedBeforeAd !== null) {
      video.muted = this.wasMutedBeforeAd;
      this.wasMutedBeforeAd = null;
      this.logger.debug('Engine', 'Restored player mute state after ad break');
    }
  }

  /**
   * Nudges playback if <video> stays in readyState <= 2 for > 1500 ms during an ad break,
   * with a 3500 ms cooldown so recovery cannot loop.
   */
  #syncStallGuard(isAdActive) {
    if (!isAdActive) {
      if (this.stallTimer !== null) {
        clearInterval(this.stallTimer);
        this.stallTimer = null;
      }
      this.stalledSince = 0;
      this.lastStallVideoTime = null;
      return;
    }

    if (this.stallTimer !== null || typeof document === 'undefined') return;

    this.stallTimer = setInterval(() => {
      if (typeof document === 'undefined' || !this.status.isAdActive) return;
      const video = document.querySelector('video');
      if (!video || video.paused || video.error) {
        this.stalledSince = 0;
        this.lastStallVideoTime = null;
        return;
      }

      const now = Date.now();
      const isStrict = this.status.activeStage === 'stage-3-strict';
      const timeFrozen =
        isStrict &&
        this.lastStallVideoTime !== null &&
        Math.abs(video.currentTime - this.lastStallVideoTime) < 0.01;
      this.lastStallVideoTime = video.currentTime;

      if (video.readyState > 2 && !timeFrozen) {
        this.stalledSince = 0;
        return;
      }

      if (this.stalledSince === 0) {
        this.stalledSince = now;
        return;
      }

      const stallThresholdMs = isStrict ? 1000 : 1500;
      const nudgeCooldownMs = isStrict ? 2200 : 3500;

      if (now - this.stalledSince <= stallThresholdMs || now - this.lastNudgeAt < nudgeCooldownMs) {
        return;
      }

      this.lastNudgeAt = now;
      this.stalledSince = 0;

      this.#nudgeVideoToLiveBuffer(video);
      video.play().catch(() => {});
      this.logger.debug('Engine', 'Nudged stalled player during ad break');
    }, 1000);
  }

  #nudgeVideoToLiveBuffer(video) {
    if (this.status.activeStage === 'stage-3-muted' || video.buffered.length === 0) {
      return false;
    }

    const currentTime = video.currentTime;
    const bufferEnd = video.buffered.end(video.buffered.length - 1);
    const bufferAheadBefore = Number(Math.max(0, bufferEnd - currentTime).toFixed(3));

    for (let i = 0; i < video.buffered.length; i += 1) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (start > currentTime + 0.1 && end - start >= 0.25) {
        video.currentTime = Math.min(start + 0.02, end);
        this.logger.debug('Engine', 'Buffer gap recovery', {
          bufferAheadBefore,
          bufferAheadAfter: Number(Math.max(0, bufferEnd - video.currentTime).toFixed(3)),
        });
        return true;
      }
    }

    if (this.status.activeStage === 'stage-3-strict' && bufferAheadBefore >= 0.45) {
      video.currentTime = Math.max(currentTime, bufferEnd - SAFE_BUFFER_MARGIN_S);
      this.logger.debug('Engine', 'Buffer edge recovery', {
        bufferAheadBefore,
        bufferAheadAfter: Number(Math.max(0, bufferEnd - video.currentTime).toFixed(3)),
      });
      return true;
    }
    if (bufferAheadBefore >= 0.5) {
      video.currentTime = Math.min(currentTime + SAFE_BUFFER_MARGIN_S, bufferEnd);
      this.logger.debug('Engine', 'Buffer forward nudge', {
        bufferAheadBefore,
        bufferAheadAfter: Number(Math.max(0, bufferEnd - video.currentTime).toFixed(3)),
      });
      return true;
    }
    return false;
  }

  #triggerStrictEntryRecovery({ delayMs = 0 } = {}) {
    if (typeof document === 'undefined') return;

    const runRecovery = () => {
      const now = Date.now();
      if (now - this.lastEntryRecoveryAt < 2000 || now - this.lastNudgeAt < 2200) return;

      const video = document.querySelector('video');
      if (!video || video.paused || video.error) return;

      this.lastEntryRecoveryAt = now;
      if (this.#nudgeVideoToLiveBuffer(video)) {
        this.lastNudgeAt = now;
        video.play().catch(() => {});
        this.logger.debug('Engine', 'Triggered fast strict-entry buffer recovery');
      }
    };

    if (delayMs > 0) {
      if (this.entryRecoveryTimer !== null) {
        clearTimeout(this.entryRecoveryTimer);
      }
      const scheduledEpoch = this.channelEpoch;
      this.entryRecoveryTimer = setTimeout(() => {
        this.entryRecoveryTimer = null;
        if (scheduledEpoch !== this.channelEpoch) return;
        runRecovery();
      }, delayMs);
      return;
    }

    runRecovery();
  }

  /**
   * Stage 1: Attempts to fetch a clean master playlist from the configured backend proxy.
   * Returns null on disabled/error/timeout so callers fall back silently to Stage 2/3.
   */
  async tryFetchMasterViaProxy(originalUrl) {
    const cfg = this.configStore.get();
    const channel = extractChannelFromUrl(originalUrl);
    if (channel) {
      this.#handleChannelChange(channel);
    }

    if (!cfg.enabled || !cfg.useProxy || !cfg.proxyUrl || !channel) {
      this.#updateStatus({ proxyStatus: cfg.useProxy ? 'fallback' : 'disabled' });
      return null;
    }

    const codecs = extractCodecsFromUrl(originalUrl);
    const query = codecs ? `?supported_codecs=${encodeURIComponent(codecs)}` : '';
    const targetUrl = `${cfg.proxyUrl}/playlist/${encodeURIComponent(channel)}.m3u8${query}`;

    const headers = {};
    if (cfg.proxyApiKey) {
      headers['X-Api-Key'] = cfg.proxyApiKey;
    }

    const requestEpoch = this.channelEpoch;
    try {
      const manifest = await this.#requestViaGmOrFetch(targetUrl, headers, PROXY_TIMEOUT_MS);
      if (requestEpoch !== this.channelEpoch) return null;
      if (!manifest || !manifest.trimStart().startsWith('#EXTM3U')) {
        throw new Error('Proxy returned non-M3U8 payload');
      }

      const guarded = filterMasterCodecs(manifest, { allow2kHevc: cfg.allow2kHevc });
      this.#updateStatus({
        activeStage: 'stage-1-proxy',
        proxyStatus: 'ok',
        isAdActive: false,
      });
      this.logger.info('Stage1', `Loaded clean master manifest via proxy for "${channel}"`);
      return guarded;
    } catch (err) {
      if (requestEpoch !== this.channelEpoch) return null;
      this.#updateStatus({ proxyStatus: 'fallback' });
      this.logger.warn('Stage1', `Proxy failed for "${channel}", falling back to Stage 2: ${err.message}`);
      return null;
    }
  }

  /**
   * Stage 3 (Master): Applies 2K/HEVC codec filtering when proxy was not used.
   */
  processMasterPlaylist(url, manifest) {
    const cfg = this.configStore.get();
    const channel = extractChannelFromUrl(url);
    if (channel) {
      this.#handleChannelChange(channel);
    }

    if (!cfg.enabled || !isMasterPlaylist(manifest)) {
      return manifest;
    }

    return filterMasterCodecs(manifest, { allow2kHevc: cfg.allow2kHevc });
  }

  /**
   * Stage 2 & Stage 3 (Media): Detects ads in media playlists, fetches a clean
   * backup stream via anonymous profiles, and rewrites/strips ad segments.
   */
  async processMediaPlaylist(url, manifest) {
    const cfg = this.configStore.get();
    if (!cfg.enabled || !isMediaPlaylist(manifest)) {
      return manifest;
    }

    const channel = extractChannelFromUrl(url) || this.currentChannel;
    if (channel) {
      this.#handleChannelChange(channel);
    }

    if (!hasAdMarkers(manifest)) {
      if (channel) {
        const cleanSeg = extractLastCleanSegment(manifest);
        if (cleanSeg) {
          this.lastCleanSegment.set(channel, cleanSeg);
        }
      }
      if (this.status.isAdActive) {
        if (this.status.activeStage === 'stage-3-strict' && this.lastLiveSegmentsBefore === 0) {
          this.lastLiveSegmentsBefore = null;
          this.#triggerStrictEntryRecovery({ delayMs: 250 });
        }
        const withinHoldWindow = Date.now() - this.lastAdSignalAt < AD_HOLD_WINDOW_MS;
        if (!withinHoldWindow) {
          this.#clearHoldTimer();
          const liveResumedAfterMs = this.adBreakStartedAt > 0 ? Date.now() - this.adBreakStartedAt : 0;
          this.adBreakStartedAt = 0;
          this.firstLiveDuringAdAt = 0;
          this.lastLiveSegmentsBefore = null;
          this.#clearZeroLiveFallback('ad break ended');
          this.logger.debug('Engine', 'Ad break ended, live stream resumed', {
            channel,
            liveResumedAfterMs,
            bufferAheadSeconds: this.#getBufferAheadSeconds(),
          });
          this.#updateStatus({
            isAdActive: false,
            lastChannel: channel ?? this.status.lastChannel,
            activeStage: this.status.proxyStatus === 'ok' ? 'stage-1-proxy' : 'idle',
            activeProfile: null,
          });
        }
      }
      return manifest;
    }

    const nowMs = Date.now();
    this.lastAdSignalAt = nowMs;
    if (this.adBreakStartedAt === 0) {
      this.adBreakStartedAt = nowMs;
      this.firstLiveDuringAdAt = 0;
      this.logger.debug('Engine', 'Ad break telemetry started', {
        channel,
        bufferAheadOnAdStart: this.#getBufferAheadSeconds(),
      });
    }
    this.#refreshHoldTimer();
    this.logger.info('Engine', 'Ad markers detected in media playlist', { url, channel });
    if (cfg.debugLogging) {
      this.logger.debug('Engine', 'Matched ad markers', { channel, ...inspectMediaAds(manifest) });
    }

    const requestEpoch = this.channelEpoch;

    const fallbackSegment = channel ? this.lastCleanSegment.get(channel) ?? null : null;

    // Stage 2: Attempt to fetch a clean backup media playlist from anonymous profiles.
    let backupResult = null;
    if (channel) {
      backupResult = await this.#fetchCleanBackupMedia(channel, cfg.preferredQuality);
      // Discard stale backup/status updates if the user switched channels while Stage 2 was awaiting.
      if (requestEpoch !== this.channelEpoch || (this.currentChannel && channel !== this.currentChannel)) {
        return rewriteMediaPlaylist(manifest, {
          strictMode: cfg.strictMode,
          fallbackSegment,
        }).manifest;
      }
    }

    const preliminaryMuteKeep =
      !backupResult && (cfg.noBackupMode === 'mute-keep' || this.zeroLiveFallbackActive);

    let rewritten = rewriteMediaPlaylist(manifest, {
      backupManifest: backupResult?.manifest ?? null,
      strictMode: preliminaryMuteKeep ? false : cfg.strictMode,
      fallbackSegment,
    });

    if (!backupResult && cfg.noBackupMode === 'strict' && cfg.strictMode) {
      if (rewritten.stats.liveSegmentsBefore === 0) {
        if (this.zeroLiveSince === 0) {
          this.zeroLiveSince = Date.now();
        } else if (
          !this.zeroLiveFallbackActive &&
          Date.now() - this.zeroLiveSince >= ZERO_LIVE_FALLBACK_THRESHOLD_MS
        ) {
          this.zeroLiveFallbackActive = true;
          this.logger.info('Engine', 'Zero-live-segment fallback activated (mute-keep)', {
            channel,
            zeroLiveDurationMs: Date.now() - this.zeroLiveSince,
          });
          rewritten = rewriteMediaPlaylist(manifest, {
            backupManifest: null,
            strictMode: false,
            fallbackSegment,
          });
        }
      } else if (this.zeroLiveSince !== 0 || this.zeroLiveFallbackActive) {
        const wasFallbackActive = this.zeroLiveFallbackActive;
        this.#clearZeroLiveFallback('live segments resumed');
        if (wasFallbackActive) {
          rewritten = rewriteMediaPlaylist(manifest, {
            backupManifest: null,
            strictMode: cfg.strictMode,
            fallbackSegment,
          });
        }
      }
    } else if (this.zeroLiveSince !== 0 || this.zeroLiveFallbackActive) {
      this.#clearZeroLiveFallback(backupResult ? 'backup stream found' : 'noBackupMode changed');
    }

    const useMuteKeep =
      !backupResult && (cfg.noBackupMode === 'mute-keep' || this.zeroLiveFallbackActive);

    if (rewritten.stats.liveSegmentsBefore > 0 && this.firstLiveDuringAdAt === 0 && this.adBreakStartedAt > 0) {
      this.firstLiveDuringAdAt = Date.now();
      this.logger.debug('Engine', 'First live segments appeared during ad break', {
        channel,
        firstLiveAfterMs: this.firstLiveDuringAdAt - this.adBreakStartedAt,
        liveSegmentsBefore: rewritten.stats.liveSegmentsBefore,
        bufferAheadSeconds: this.#getBufferAheadSeconds(),
      });
    }

    const stage = backupResult
      ? 'stage-2-waterfall'
      : useMuteKeep
        ? 'stage-3-muted'
        : cfg.strictMode
          ? 'stage-3-strict'
          : 'passthrough';

    const blockedDelta = useMuteKeep
      ? 1
      : rewritten.stats.swappedCount + rewritten.stats.strippedCount;
    const isNewAdBreak = !this.status.isAdActive && blockedDelta > 0;
    const stageChanged = this.status.activeStage !== stage;

    this.#updateStatus({
      activeStage: stage,
      lastChannel: channel ?? this.status.lastChannel,
      isAdActive: true,
      activeProfile: backupResult?.profileId ?? null,
      adsBlockedCount: this.status.adsBlockedCount + (isNewAdBreak ? 1 : 0),
    });

    if (this.zeroLiveFallbackActive) {
      this.#syncAutoMute(true);
    }

    const withinSwitchWindow =
      !this.channelEntryRecovered &&
      this.channelSwitchedAt > 0 &&
      Date.now() - this.channelSwitchedAt <= 4000;

    const liveTransitionedFromZero =
      this.lastLiveSegmentsBefore === 0 && rewritten.stats.liveSegmentsBefore >= 1;
    this.lastLiveSegmentsBefore = rewritten.stats.liveSegmentsBefore;

    if (
      stage === 'stage-3-strict' &&
      (liveTransitionedFromZero ||
        (rewritten.stats.strippedCount > 0 && (isNewAdBreak || withinSwitchWindow)))
    ) {
      this.channelEntryRecovered = true;
      this.#triggerStrictEntryRecovery({ delayMs: liveTransitionedFromZero ? 250 : 0 });
    }

    if (isNewAdBreak || stageChanged) {
      this.logger.info('Engine', `Ad break active (${stage})`, rewritten.stats);
    } else {
      this.logger.debug('Engine', `Rewrote playlist (${stage})`, rewritten.stats);
    }
    return rewritten.manifest;
  }

  async #fetchCleanBackupMedia(channel, preferredQuality) {
    const cooldownUntil = this.stage2CooldownUntil.get(channel) ?? 0;
    if (cooldownUntil > 0) {
      if (Date.now() < cooldownUntil) {
        return null;
      }
      this.stage2CooldownUntil.delete(channel);
    }

    const existingFlight = this.inFlightBackup.get(channel);
    if (existingFlight) {
      return existingFlight;
    }

    const flight = this.#runBackupSearch(channel, preferredQuality).finally(() => {
      if (this.inFlightBackup.get(channel) === flight) {
        this.inFlightBackup.delete(channel);
      }
    });
    this.inFlightBackup.set(channel, flight);
    return flight;
  }

  async #runBackupSearch(channel, preferredQuality) {

    const cached = this.backupUrlCache.get(channel);
    if (cached && Date.now() - cached.fetchedAt <= BACKUP_CACHE_TTL_MS) {
      try {
        const res = await this.#fetchWithTimeout(cached.variantUrl);
        if (res.ok) {
          const text = await res.text();
          if (isMediaPlaylist(text) && !hasAdMarkers(text)) {
            return { manifest: text, profileId: cached.profileId };
          }
          this.logger.debug('Stage2', `Cached backup "${cached.profileId}" now contains ads, rotating`);
        } else {
          this.logger.debug('Stage2', `Cached backup "${cached.profileId}" returned HTTP ${res.status}`);
        }
      } catch (err) {
        this.logger.debug('Stage2', `Cached backup "${cached.profileId}" fetch error: ${err.message}`);
      }
      this.backupUrlCache.delete(channel);
    }

    const searchStart = Date.now();
    const waterfallDeadline = searchStart + STAGE2_WATERFALL_BUDGET_MS;
    const attempts = [];
    let allRaceNoToken = false;

    // Fast-race the top 3 profiles concurrently so the first ad-free variant wins immediately.
    const raceProfiles = WATERFALL_PROFILES.slice(0, 3);
    const raceController = new AbortController();

    let winner = null;
    try {
      winner = await Promise.any(
        raceProfiles.map(async (profile) => {
          const res = await this.#probeProfile(
            channel,
            profile,
            preferredQuality,
            waterfallDeadline,
            raceController.signal
          );
          attempts.push(res.attempt);
          if (!res.ok) throw new Error(res.attempt);
          return res;
        })
      );
      raceController.abort();
    } catch {
      allRaceNoToken =
        attempts.length === raceProfiles.length &&
        attempts.every((item) => item.includes(':no-token('));
    }

    if (winner?.ok) {
      this.backupUrlCache.set(channel, {
        variantUrl: winner.variantUrl,
        profileId: winner.profileId,
        fetchedAt: Date.now(),
      });
      this.logger.info(
        'Stage2',
        `Using clean backup "${winner.profileId}" (${winner.video || 'fallback'}) for "${channel}" in ${Date.now() - searchStart}ms`
      );
      return { manifest: winner.manifest, profileId: winner.profileId };
    }

    // Fast-fail if all 3 raced profiles failed GQL token acquisition (avoids 3 more futile GQL calls).
    if (!allRaceNoToken) {
      for (const profile of WATERFALL_PROFILES.slice(3)) {
        if (Date.now() >= waterfallDeadline) {
          this.logger.debug('Stage2', `Waterfall time budget (${STAGE2_WATERFALL_BUDGET_MS}ms) exhausted`);
          break;
        }

        const res = await this.#probeProfile(channel, profile, preferredQuality, waterfallDeadline);
        attempts.push(res.attempt);

        if (res.ok) {
          this.backupUrlCache.set(channel, {
            variantUrl: res.variantUrl,
            profileId: res.profileId,
            fetchedAt: Date.now(),
          });
          this.logger.info(
            'Stage2',
            `Using clean backup "${res.profileId}" (${res.video || 'fallback'}) for "${channel}" in ${Date.now() - searchStart}ms`
          );
          return { manifest: res.manifest, profileId: res.profileId };
        }
      }
    } else {
      this.logger.debug('Stage2', 'Fast-failing remaining profiles after unanimous GQL rejection');
    }

    const now = Date.now();
    const totalMs = now - searchStart;
    this.stage2CooldownUntil.set(channel, now + STAGE2_FAIL_COOLDOWN_MS);
    this.logger.debug('Stage2', `Waterfall attempts for "${channel}" (${totalMs}ms)`, { attempts });
    if (this.lastStage2Warn.channel !== channel || now - this.lastStage2Warn.at >= STAGE2_WARN_COOLDOWN_MS) {
      this.lastStage2Warn = { channel, at: now };
      this.logger.warn('Stage2', `All backup profiles failed or contained ads for "${channel}"`, {
        totalMs,
        attempts,
      });
    }
    return null;
  }

  async #probeProfile(channel, profile, preferredQuality, deadline, signal) {
    const profileStart = Date.now();
    try {
      const remainingForToken = Math.max(200, deadline - Date.now());
      const tokenRes = await this.#fetchGqlToken(
        channel,
        profile,
        Math.min(STAGE2_REQUEST_TIMEOUT_MS, remainingForToken),
        signal
      );
      if (!tokenRes.token) {
        const ms = Date.now() - profileStart;
        this.logger.debug('Stage2', `Profile "${profile.id}": GQL token unavailable (${tokenRes.reason}, HTTP ${tokenRes.status}, ${ms}ms)`);
        return { ok: false, attempt: `${profile.id}:no-token(${ms}ms)` };
      }

      if (signal?.aborted || Date.now() >= deadline) {
        return { ok: false, attempt: `${profile.id}:budget(${Date.now() - profileStart}ms)` };
      }

      const remainingForMaster = Math.max(200, deadline - Date.now());
      const masterText = await this.#fetchUsherMaster(
        channel,
        tokenRes.token,
        Math.min(STAGE2_REQUEST_TIMEOUT_MS, remainingForMaster),
        signal
      );
      if (!masterText || !isMasterPlaylist(masterText)) {
        const ms = Date.now() - profileStart;
        this.logger.debug('Stage2', `Profile "${profile.id}": Usher master invalid (${ms}ms)`);
        return { ok: false, attempt: `${profile.id}:bad-master(${ms}ms)` };
      }

      const candidates = selectVariantCandidates(masterText, preferredQuality);
      if (candidates.length === 0) {
        const ms = Date.now() - profileStart;
        this.logger.debug('Stage2', `Profile "${profile.id}": No non-audio variants (${ms}ms)`);
        return { ok: false, attempt: `${profile.id}:no-variants(${ms}ms)` };
      }

      let lastOutcome = 'no-clean-variant';
      for (const candidate of candidates) {
        if (signal?.aborted || Date.now() >= deadline) {
          lastOutcome = 'budget';
          break;
        }
        const remainingForVariant = Math.max(200, deadline - Date.now());
        const mediaRes = await this.#fetchWithTimeout(
          candidate.uri,
          { signal },
          Math.min(STAGE2_REQUEST_TIMEOUT_MS, remainingForVariant)
        );
        if (!mediaRes.ok) {
          lastOutcome = `http${mediaRes.status}`;
          continue;
        }

        const mediaText = await mediaRes.text();
        if (!isMediaPlaylist(mediaText)) {
          lastOutcome = 'not-m3u8';
          continue;
        }

        if (hasAdMarkers(mediaText)) {
          lastOutcome = 'ads';
          continue;
        }

        const ms = Date.now() - profileStart;
        return {
          ok: true,
          profileId: profile.id,
          variantUrl: candidate.uri,
          video: candidate.video,
          manifest: mediaText,
          ms,
          attempt: `${profile.id}:ok(${ms}ms)`,
        };
      }

      const ms = Date.now() - profileStart;
      this.logger.debug('Stage2', `Profile "${profile.id}" finished: ${lastOutcome} (${ms}ms)`);
      return { ok: false, attempt: `${profile.id}:${lastOutcome}(${ms}ms)` };
    } catch (err) {
      const ms = Date.now() - profileStart;
      const reason = err?.name === 'AbortError' ? 'aborted' : 'error';
      this.logger.debug('Stage2', `Profile "${profile.id}" ${reason} (${ms}ms): ${err.message}`);
      return { ok: false, attempt: `${profile.id}:${reason}(${ms}ms)` };
    }
  }

  async #fetchGqlToken(channel, profile, timeoutMs = STAGE2_REQUEST_TIMEOUT_MS, signal) {
    const cacheKey = `${channel}:${profile.playerType}`;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt <= TOKEN_CACHE_TTL_MS) {
      return { token: cached, status: 200, reason: 'cache-hit', ms: 0 };
    }

    const start = Date.now();
    const res = await this.#fetchWithTimeout('https://gql.twitch.tv/gql', {
      method: 'POST',
      credentials: 'omit',
      signal,
      headers: {
        'Client-ID': TWITCH_CLIENT_ID,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Device-Id': DEVICE_ID,
      },
      body: JSON.stringify({
        operationName: 'PlaybackAccessToken_Template',
        variables: {
          isLive: true,
          login: channel,
          playerType: profile.playerType,
        },
        query: PLAYBACK_TOKEN_QUERY,
      }),
    }, timeoutMs);

    const ms = Date.now() - start;
    if (!res.ok) {
      this.logger.debug('GQL', `Token request failed (${profile.id})`, { status: res.status, ms });
      return { token: null, status: res.status, reason: `http${res.status}`, ms };
    }

    let json;
    try {
      json = await res.json();
    } catch {
      return { token: null, status: res.status, reason: 'invalid-json', ms };
    }

    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      const errMsg = String(json.errors[0]?.message || 'gql-error').slice(0, 80);
      this.logger.debug('GQL', `Token GraphQL error (${profile.id})`, { status: res.status, ms, errMsg });
      return { token: null, status: res.status, reason: errMsg, ms };
    }

    const token = json?.data?.streamPlaybackAccessToken;
    if (!token?.value || !token?.signature) {
      return { token: null, status: res.status, reason: 'empty-token', ms };
    }

    const entry = { value: token.value, signature: token.signature, fetchedAt: Date.now() };
    this.tokenCache.set(cacheKey, entry);
    this.logger.debug('GQL', `Token acquired (${profile.id})`, { status: res.status, ms });
    return { token: entry, status: res.status, reason: 'ok', ms };
  }

  async #fetchUsherMaster(channel, tokenData, timeoutMs = STAGE2_REQUEST_TIMEOUT_MS, signal) {
    const params = new URLSearchParams({
      allow_source: 'true',
      allow_audio_only: 'true',
      fast_bread: 'true',
      p: String(Math.floor(Math.random() * 9_999_999)),
      player_backend: 'mediaplayer',
      playlist_include_framerate: 'true',
      sig: tokenData.signature,
      token: tokenData.value,
      supported_codecs: 'avc1',
    });

    const url = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8?${params.toString()}`;
    const res = await this.#fetchWithTimeout(url, { signal }, timeoutMs);
    return res.ok ? res.text() : null;
  }

  #fetchWithTimeout(url, init = {}, timeoutMs = STAGE2_REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const externalSignal = init?.signal;
    let onExternalAbort = null;
    let signal = controller.signal;

    if (externalSignal) {
      if (typeof AbortSignal.any === 'function') {
        signal = AbortSignal.any([externalSignal, controller.signal]);
      } else if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        onExternalAbort = () => controller.abort(externalSignal.reason);
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => controller.abort(), timeoutMs);

    return this.nativeFetch(url, {
      ...init,
      signal,
    }).finally(() => {
      clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    });
  }

  #requestViaGmOrFetch(url, headers, timeoutMs) {
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          headers,
          timeout: timeoutMs,
          onload: (response) => {
            if (response.status >= 200 && response.status < 300) {
              resolve(response.responseText);
            } else {
              reject(new Error(`HTTP ${response.status}`));
            }
          },
          ontimeout: () => reject(new Error(`Timeout after ${timeoutMs}ms`)),
          onerror: () => reject(new Error('Network error')),
        });
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    return this.nativeFetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .finally(() => clearTimeout(timer));
  }
}

function selectVariantCandidates(masterManifest, preferredQuality) {
  const lines = masterManifest.split(/\r?\n/);
  const variants = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const uri = lines[i + 1];
    if (!uri || uri.startsWith('#')) continue;

    const videoMatch = line.match(/VIDEO="([^"]+)"/i);
    const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/i);
    const video = videoMatch ? videoMatch[1].toLowerCase() : '';
    if (video === 'audio_only') {
      i += 1;
      continue;
    }

    variants.push({
      video,
      bandwidth: bandwidthMatch ? Number.parseInt(bandwidthMatch[1], 10) : 0,
      uri,
    });
    i += 1;
  }

  if (variants.length === 0) return [];

  variants.sort((a, b) => b.bandwidth - a.bandwidth);

  if (preferredQuality && preferredQuality !== 'auto') {
    const target = preferredQuality.toLowerCase();
    const preferredIdx = variants.findIndex((v) => v.video === target || v.video.includes(target));
    if (preferredIdx > 0) {
      const [preferred] = variants.splice(preferredIdx, 1);
      variants.unshift(preferred);
    }
  }

  return variants;
}
