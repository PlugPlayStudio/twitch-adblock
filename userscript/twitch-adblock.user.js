// ==UserScript==
// @name         Twitch Adblock
// @namespace    https://github.com/PlugPlayStudio/twitch-adblock
// @version      2.0.2
// @description  Blocks Twitch pre-roll and mid-roll ads via optional manifest proxy, local multi-profile waterfall, strict segment filtering, and quality forcelock.
// @author       PlugPlayStudio
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      *
// @license      MIT
// ==/UserScript==

(() => {
  // src/core/config.js
  var STORAGE_KEY = "twitch_adblock_v2_config";
  var DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    proxyUrl: "",
    proxyApiKey: "",
    useProxy: false,
    qualityForcelock: true,
    preferredQuality: "chunked",
    allow2kHevc: true,
    strictMode: true,
    noBackupMode: "strict",
    autoMuteAds: false,
    debugLogging: false,
    pillRight: 20,
    pillBottom: 20
  });
  function hasGmStorage() {
    return typeof GM_getValue === "function" && typeof GM_setValue === "function";
  }
  function readRawStorage() {
    if (hasGmStorage()) {
      try {
        return GM_getValue(STORAGE_KEY, null);
      } catch {
      }
    }
    try {
      return globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
    } catch {
      return null;
    }
  }
  function writeRawStorage(serialized) {
    if (hasGmStorage()) {
      try {
        GM_setValue(STORAGE_KEY, serialized);
        return;
      } catch {
      }
    }
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, serialized);
    } catch {
    }
  }
  function sanitizeConfig(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const normalizeBool = (key) => typeof source[key] === "boolean" ? source[key] : DEFAULT_CONFIG[key];
    const normalizeStr = (key) => typeof source[key] === "string" ? source[key].trim() : DEFAULT_CONFIG[key];
    const normalizeCoord = (key) => typeof source[key] === "number" && Number.isFinite(source[key]) ? Math.max(12, Math.round(source[key])) : DEFAULT_CONFIG[key];
    const normalizedProxyUrl = normalizeStr("proxyUrl").replace(/\/+$/, "");
    const normalizedNoBackupMode = source.noBackupMode === "mute-keep" ? "mute-keep" : DEFAULT_CONFIG.noBackupMode;
    return {
      enabled: normalizeBool("enabled"),
      proxyUrl: normalizedProxyUrl,
      proxyApiKey: normalizeStr("proxyApiKey"),
      useProxy: normalizeBool("useProxy"),
      qualityForcelock: normalizeBool("qualityForcelock"),
      preferredQuality: normalizeStr("preferredQuality") || DEFAULT_CONFIG.preferredQuality,
      allow2kHevc: normalizeBool("allow2kHevc"),
      strictMode: normalizeBool("strictMode"),
      noBackupMode: normalizedNoBackupMode,
      autoMuteAds: normalizeBool("autoMuteAds"),
      debugLogging: normalizeBool("debugLogging"),
      pillRight: normalizeCoord("pillRight"),
      pillBottom: normalizeCoord("pillBottom")
    };
  }
  var ConfigStore = class {
    constructor() {
      this.listeners = /* @__PURE__ */ new Set();
      this.state = this.#load();
    }
    #load() {
      const raw = readRawStorage();
      if (!raw) {
        return { ...DEFAULT_CONFIG };
      }
      if (typeof raw === "string") {
        try {
          return sanitizeConfig(JSON.parse(raw));
        } catch {
          return { ...DEFAULT_CONFIG };
        }
      }
      return sanitizeConfig(raw);
    }
    get() {
      return { ...this.state };
    }
    update(patch) {
      const next = sanitizeConfig({ ...this.state, ...patch });
      this.state = next;
      writeRawStorage(JSON.stringify(next));
      for (const listener of this.listeners) {
        try {
          listener({ ...next });
        } catch {
        }
      }
      return { ...next };
    }
    reset() {
      return this.update({ ...DEFAULT_CONFIG });
    }
    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }
  };

  // src/core/logger.js
  var PREFIX = "[TwitchAdblock]";
  var Logger = class {
    /**
     * @param {object} [options]
     * @param {number} [options.maxEntries]
     * @param {() => boolean} [options.isDebugEnabled]
     */
    constructor({ maxEntries = 300, isDebugEnabled = () => false } = {}) {
      this.maxEntries = maxEntries;
      this.isDebugEnabled = isDebugEnabled;
      this.buffer = [];
    }
    info(scope, message, data) {
      this.#record("INFO", scope, message, data, console.info);
    }
    warn(scope, message, data) {
      this.#record("WARN", scope, message, data, console.warn);
    }
    error(scope, message, data) {
      this.#record("ERROR", scope, message, data, console.error);
    }
    debug(scope, message, data) {
      if (!this.isDebugEnabled()) return;
      this.#record("DEBUG", scope, message, data, console.debug);
    }
    #record(level, scope, message, data, consoleFn) {
      const timestamp = (/* @__PURE__ */ new Date()).toISOString();
      const formatted = `${PREFIX}[${level}][${scope}] ${message}`;
      if (data !== void 0) {
        consoleFn(formatted, data);
      } else {
        consoleFn(formatted);
      }
      const entry = {
        timestamp,
        level,
        scope,
        message: data !== void 0 ? `${message} ${safeStringify(data)}` : message
      };
      if (this.buffer.length >= this.maxEntries) {
        this.buffer.shift();
      }
      this.buffer.push(entry);
    }
    getEntries() {
      return [...this.buffer];
    }
    exportText() {
      return this.buffer.map((entry) => `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`).join("\n");
    }
    clear() {
      this.buffer.length = 0;
    }
  };
  function safeStringify(value) {
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  // src/core/hlsParser.js
  var AD_MARKERS = [
    "twitch-stitched-ad",
    "stitched-ad",
    "x-tv-twitch-ad",
    "scte35-out",
    "amazon-ad",
    "ext-x-scte35-out",
    "ext-x-twitch-ad"
  ];
  var NON_H264_CODEC_REGEX = /\b(av01|hev1|hvc1)\b/i;
  function hasAdMarkers(manifest) {
    if (typeof manifest !== "string" || manifest.length === 0) return false;
    const lower = manifest.toLowerCase();
    return AD_MARKERS.some((marker) => lower.includes(marker));
  }
  function getMatchedAdMarkers(manifest) {
    if (typeof manifest !== "string" || manifest.length === 0) return [];
    const lower = manifest.toLowerCase();
    return AD_MARKERS.filter((marker) => lower.includes(marker));
  }
  function isMasterPlaylist(manifest) {
    return typeof manifest === "string" && manifest.includes("#EXT-X-STREAM-INF");
  }
  function isMediaPlaylist(manifest) {
    return typeof manifest === "string" && (manifest.includes("#EXTINF:") || manifest.includes("#EXT-X-TARGETDURATION"));
  }
  var CHANNEL_SLUG_REGEX = /^[a-z0-9_]{1,25}$/;
  var NON_CHANNEL_ROUTES = /* @__PURE__ */ new Set([
    "directory",
    "settings",
    "p",
    "u",
    "moderator",
    "popout",
    "videos",
    "downloads",
    "jobs",
    "turbo",
    "subscriptions",
    "inventory",
    "drops",
    "wallet",
    "friends",
    "search"
  ]);
  function extractChannelFromUrl(url) {
    if (typeof url === "string") {
      const match = url.match(/\/api\/channel\/hls\/([a-z0-9_]{1,25})\.m3u8/i);
      if (match) {
        return match[1].toLowerCase();
      }
    }
    const pathname = globalThis.location?.pathname;
    if (typeof pathname === "string" && pathname.length > 1) {
      const firstSegment = pathname.replace(/^\/+/, "").split("/")[0]?.toLowerCase() ?? "";
      if (firstSegment && !NON_CHANNEL_ROUTES.has(firstSegment) && CHANNEL_SLUG_REGEX.test(firstSegment)) {
        return firstSegment;
      }
    }
    return null;
  }
  function extractCodecsFromUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.searchParams.get("supported_codecs") || "";
    } catch {
      return "";
    }
  }
  function filterMasterCodecs(manifest, { allow2kHevc = true } = {}) {
    if (allow2kHevc || !isMasterPlaylist(manifest)) {
      return manifest;
    }
    const lines = manifest.split(/\r?\n/);
    const kept = [];
    let keptVideoVariants = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const nextLine = lines[i + 1] ?? "";
        const codecsMatch = line.match(/CODECS="([^"]+)"/i);
        const codecsValue = codecsMatch ? codecsMatch[1] : "";
        const isNonH264 = NON_H264_CODEC_REGEX.test(codecsValue);
        if (isNonH264) {
          if (nextLine && !nextLine.startsWith("#")) {
            i += 1;
          }
          continue;
        }
        keptVideoVariants += 1;
        kept.push(line);
        if (nextLine && !nextLine.startsWith("#")) {
          kept.push(nextLine);
          i += 1;
        }
        continue;
      }
      kept.push(line);
    }
    return keptVideoVariants > 0 ? kept.join("\n") : manifest;
  }
  function lineContainsAdTag(line) {
    return hasAdMarkers(line);
  }
  function nextSegmentLooksLive(lines, discontinuityIndex) {
    for (let j = discontinuityIndex + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next) continue;
      if (next.startsWith("#EXT-X-SCTE35-IN")) return true;
      if (lineContainsAdTag(next)) return false;
      if (next.startsWith("#EXTINF:")) {
        const lower = next.toLowerCase();
        if (lower.includes(",live")) return true;
        return false;
      }
      if (!next.startsWith("#")) {
        return !lineContainsAdTag(next);
      }
    }
    return false;
  }
  function parseMediaPlaylist(manifest) {
    const lines = manifest.split(/\r?\n/);
    const headers = [];
    const segments = [];
    const footers = [];
    let pendingTags = [];
    let mediaSequence = 0;
    let seenFirstSegment = false;
    let inAdRange = false;
    let seenAdSegmentInRange = false;
    let adTagLines = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line === "") continue;
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        const parsedSeq = Number.parseInt(line.split(":")[1] ?? "0", 10);
        if (Number.isFinite(parsedSeq)) {
          mediaSequence = parsedSeq;
        }
        if (!seenFirstSegment) {
          headers.push(line);
        }
        continue;
      }
      if (line.startsWith("#EXT-X-ENDLIST")) {
        footers.push(line);
        continue;
      }
      if (line.startsWith("#")) {
        if (lineContainsAdTag(line)) {
          adTagLines += 1;
        }
        if (line.startsWith("#EXT-X-DATERANGE:") && lineContainsAdTag(line)) {
          inAdRange = true;
          seenAdSegmentInRange = false;
          continue;
        }
        if (line.startsWith("#EXT-X-SCTE35-OUT")) {
          inAdRange = true;
          seenAdSegmentInRange = false;
          continue;
        }
        if (line.startsWith("#EXT-X-SCTE35-IN")) {
          inAdRange = false;
          seenAdSegmentInRange = false;
          continue;
        }
        if (line.startsWith("#EXT-X-TWITCH-PREFETCH:")) {
          if (inAdRange || lineContainsAdTag(line)) {
            continue;
          }
        }
        if (line.startsWith("#EXT-X-DISCONTINUITY") && inAdRange && seenAdSegmentInRange) {
          if (nextSegmentLooksLive(lines, i)) {
            inAdRange = false;
            seenAdSegmentInRange = false;
          }
        }
        if (!seenFirstSegment && !isSegmentScopedTag(line)) {
          headers.push(line);
        } else {
          pendingTags.push(line);
        }
        continue;
      }
      seenFirstSegment = true;
      const tagHasAd = pendingTags.some((tag) => lineContainsAdTag(tag));
      const isAd = inAdRange || tagHasAd || lineContainsAdTag(line);
      if (isAd && inAdRange) {
        seenAdSegmentInRange = true;
      }
      const cleanTags = pendingTags.filter((tag) => !lineContainsAdTag(tag) || tag.startsWith("#EXTINF:")).map((tag) => {
        if (tag.startsWith("#EXTINF:") && lineContainsAdTag(tag)) {
          const commaIdx = tag.indexOf(",");
          return commaIdx !== -1 ? `${tag.slice(0, commaIdx + 1)}live` : tag;
        }
        return tag;
      });
      segments.push({
        tags: cleanTags,
        uri: line,
        isAd
      });
      pendingTags = [];
    }
    const adSegments = segments.reduce((count, seg) => count + (seg.isAd ? 1 : 0), 0);
    return { headers, segments, footers, mediaSequence, adTagLines, adSegments };
  }
  function inspectMediaAds(manifest) {
    const parsed = parseMediaPlaylist(manifest);
    const sampleAdLines = [];
    for (const rawLine of manifest.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("#") || !lineContainsAdTag(line)) continue;
      sampleAdLines.push(line.length > 160 ? `${line.slice(0, 157)}...` : line);
      if (sampleAdLines.length >= 6) break;
    }
    return {
      markers: getMatchedAdMarkers(manifest),
      adSegments: parsed.adSegments,
      keptSegments: parsed.segments.length - parsed.adSegments,
      totalSegments: parsed.segments.length,
      adTagLines: parsed.adTagLines,
      sampleAdLines
    };
  }
  function isSegmentScopedTag(line) {
    return line.startsWith("#EXTINF:") || line.startsWith("#EXT-X-PROGRAM-DATE-TIME:") || line.startsWith("#EXT-X-DISCONTINUITY") || line.startsWith("#EXT-X-BYTERANGE:") || line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-MAP:");
  }
  function extractLastCleanSegment(manifest) {
    const parsed = parseMediaPlaylist(manifest);
    for (let i = parsed.segments.length - 1; i >= 0; i -= 1) {
      const seg = parsed.segments[i];
      if (!seg.isAd) {
        return { tags: [...seg.tags], uri: seg.uri };
      }
    }
    return null;
  }
  function rewriteMediaPlaylist(manifest, { backupManifest = null, strictMode = true, fallbackSegment = null } = {}) {
    const primary = parseMediaPlaylist(manifest);
    const backupSegments = backupManifest ? parseMediaPlaylist(backupManifest).segments.filter((seg) => !seg.isAd) : [];
    let backupCursor = Math.max(0, backupSegments.length - primary.segments.length);
    let leadingStripped = 0;
    let seenKeptSegment = false;
    let needDiscontinuity = false;
    let strippedCount = 0;
    let swappedCount = 0;
    const outputSegments = [];
    const hasPlaylistAds = hasAdMarkers(manifest);
    const stripAllPrefetch = strictMode && backupSegments.length === 0 && hasPlaylistAds;
    for (const segment of primary.segments) {
      if (!segment.isAd) {
        const tags = stripAllPrefetch ? segment.tags.filter((tag) => !tag.startsWith("#EXT-X-TWITCH-PREFETCH:")) : [...segment.tags];
        if (needDiscontinuity && !tags.includes("#EXT-X-DISCONTINUITY")) {
          tags.unshift("#EXT-X-DISCONTINUITY");
        }
        needDiscontinuity = false;
        seenKeptSegment = true;
        outputSegments.push({ ...segment, tags });
        if (backupCursor < backupSegments.length) {
          backupCursor += 1;
        }
        continue;
      }
      const replacement = backupSegments[backupCursor];
      if (replacement) {
        backupCursor += 1;
        swappedCount += 1;
        seenKeptSegment = true;
        const tags = [...replacement.tags];
        if (!tags.includes("#EXT-X-DISCONTINUITY")) {
          tags.unshift("#EXT-X-DISCONTINUITY");
        }
        outputSegments.push({
          tags,
          uri: replacement.uri,
          isAd: false
        });
        needDiscontinuity = true;
        continue;
      }
      if (strictMode) {
        strippedCount += 1;
        if (!seenKeptSegment) {
          leadingStripped += 1;
        } else {
          needDiscontinuity = true;
        }
        continue;
      }
      seenKeptSegment = true;
      outputSegments.push(segment);
    }
    if (strictMode && leadingStripped > 0 && outputSegments.length > 0) {
      const firstTags = outputSegments[0].tags;
      if (!firstTags.includes("#EXT-X-DISCONTINUITY")) {
        firstTags.unshift("#EXT-X-DISCONTINUITY");
      }
    }
    if (strictMode && outputSegments.length === 0 && fallbackSegment?.uri) {
      const rawTags = fallbackSegment.tags ?? [];
      const tags = stripAllPrefetch ? rawTags.filter((tag) => !tag.startsWith("#EXT-X-TWITCH-PREFETCH:")) : [...rawTags];
      if (!tags.includes("#EXT-X-DISCONTINUITY")) {
        tags.unshift("#EXT-X-DISCONTINUITY");
      }
      outputSegments.push({
        tags,
        uri: fallbackSegment.uri,
        isAd: false
      });
      leadingStripped = Math.max(0, leadingStripped - 1);
    }
    const finalHeaders = primary.headers.filter((line) => {
      if ((stripAllPrefetch || lineContainsAdTag(line)) && line.startsWith("#EXT-X-TWITCH-PREFETCH:")) {
        return false;
      }
      return !lineContainsAdTag(line);
    }).map((line) => {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        return `#EXT-X-MEDIA-SEQUENCE:${primary.mediaSequence + leadingStripped}`;
      }
      return line;
    });
    const lines = [...finalHeaders];
    for (const seg of outputSegments) {
      lines.push(...seg.tags, seg.uri);
    }
    lines.push(...primary.footers);
    return {
      manifest: `${lines.join("\n")}
`,
      stats: {
        totalSegments: primary.segments.length,
        adSegmentsBefore: primary.adSegments,
        liveSegmentsBefore: primary.segments.length - primary.adSegments,
        swappedCount,
        strippedCount,
        remainingSegments: outputSegments.length
      }
    };
  }

  // src/core/engine.js
  var TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
  var PROXY_TIMEOUT_MS = 2500;
  var BACKUP_CACHE_TTL_MS = 1e4;
  var TOKEN_CACHE_TTL_MS = 6e4;
  var AD_HOLD_WINDOW_MS = 7e3;
  var ZERO_LIVE_FALLBACK_THRESHOLD_MS = 5e3;
  var STAGE2_WARN_COOLDOWN_MS = 5e3;
  var STAGE2_FAIL_COOLDOWN_MS = 25e3;
  var STAGE2_REQUEST_TIMEOUT_MS = 1200;
  var STAGE2_WATERFALL_BUDGET_MS = 1200;
  var SAFE_BUFFER_MARGIN_S = 0.25;
  var DEVICE_ID = Array.from(
    { length: 32 },
    () => Math.floor(Math.random() * 36).toString(36)
  ).join("");
  var WATERFALL_PROFILES = [
    { id: "ps4", playerType: "site" },
    { id: "android", playerType: "mobile" },
    { id: "pbp", playerType: "picture-by-picture" },
    { id: "autoplay", playerType: "autoplay" },
    { id: "embed", playerType: "embed" },
    { id: "popout", playerType: "popout" }
  ];
  var PLAYBACK_TOKEN_QUERY = `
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
  var AdblockEngine = class {
    constructor({ configStore: configStore2, logger: logger2, nativeFetch: nativeFetch2 }) {
      this.configStore = configStore2;
      this.logger = logger2;
      this.nativeFetch = nativeFetch2;
      this.currentChannel = null;
      this.backupUrlCache = /* @__PURE__ */ new Map();
      this.tokenCache = /* @__PURE__ */ new Map();
      this.lastCleanSegment = /* @__PURE__ */ new Map();
      this.statusListeners = /* @__PURE__ */ new Set();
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
      this.stage2CooldownUntil = /* @__PURE__ */ new Map();
      this.inFlightBackup = /* @__PURE__ */ new Map();
      this.configStore.subscribe((nextCfg) => {
        if (!nextCfg.autoMuteAds && !this.zeroLiveFallbackActive && this.wasMutedBeforeAd !== null) {
          this.#syncAutoMute(false);
        }
      });
      this.status = {
        activeStage: "idle",
        lastChannel: null,
        isAdActive: false,
        adsBlockedCount: 0,
        proxyStatus: "disabled",
        // disabled | ok | fallback
        activeProfile: null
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
      this.#clearZeroLiveFallback("channel changed");
      this.#updateStatus({
        lastChannel: nextChannel,
        isAdActive: false,
        activeProfile: null,
        activeStage: this.status.proxyStatus === "ok" ? "stage-1-proxy" : "idle"
      });
    }
    #getBufferAheadSeconds() {
      if (typeof document === "undefined") return null;
      const video = document.querySelector("video");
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
          this.#clearZeroLiveFallback("ad hold window expired");
          this.#updateStatus({
            isAdActive: false,
            activeStage: this.status.proxyStatus === "ok" ? "stage-1-proxy" : "idle",
            activeProfile: null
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
        this.logger.debug("Engine", `Cleared zero-live-segment fallback (${reason})`);
        this.#syncAutoMute(this.status.isAdActive);
      } else if (hadStreak) {
        this.logger.debug("Engine", `Reset zero-live-segment streak (${reason})`);
      }
    }
    #syncAutoMute(isAdActive) {
      if (typeof document === "undefined") return;
      const cfg = this.configStore.get();
      const video = document.querySelector("video");
      if (!video) return;
      const shouldMute = cfg.autoMuteAds || this.zeroLiveFallbackActive;
      if (!shouldMute) {
        if (this.wasMutedBeforeAd !== null) {
          video.muted = this.wasMutedBeforeAd;
          this.wasMutedBeforeAd = null;
          this.logger.debug("Engine", "Restored player mute state (autoMuteAds disabled)");
        }
        return;
      }
      if (isAdActive) {
        if (this.wasMutedBeforeAd === null) {
          this.wasMutedBeforeAd = video.muted;
        }
        if (!video.muted) {
          video.muted = true;
          this.logger.debug("Engine", "Auto-muted player during ad break");
        }
      } else if (this.wasMutedBeforeAd !== null) {
        video.muted = this.wasMutedBeforeAd;
        this.wasMutedBeforeAd = null;
        this.logger.debug("Engine", "Restored player mute state after ad break");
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
      if (this.stallTimer !== null || typeof document === "undefined") return;
      this.stallTimer = setInterval(() => {
        if (typeof document === "undefined" || !this.status.isAdActive) return;
        const video = document.querySelector("video");
        if (!video || video.paused || video.error) {
          this.stalledSince = 0;
          this.lastStallVideoTime = null;
          return;
        }
        const now = Date.now();
        const isStrict = this.status.activeStage === "stage-3-strict";
        const timeFrozen = isStrict && this.lastStallVideoTime !== null && Math.abs(video.currentTime - this.lastStallVideoTime) < 0.01;
        this.lastStallVideoTime = video.currentTime;
        if (video.readyState > 2 && !timeFrozen) {
          this.stalledSince = 0;
          return;
        }
        if (this.stalledSince === 0) {
          this.stalledSince = now;
          return;
        }
        const stallThresholdMs = isStrict ? 1e3 : 1500;
        const nudgeCooldownMs = isStrict ? 2200 : 3500;
        if (now - this.stalledSince <= stallThresholdMs || now - this.lastNudgeAt < nudgeCooldownMs) {
          return;
        }
        this.lastNudgeAt = now;
        this.stalledSince = 0;
        this.#nudgeVideoToLiveBuffer(video);
        video.play().catch(() => {
        });
        this.logger.debug("Engine", "Nudged stalled player during ad break");
      }, 1e3);
    }
    #nudgeVideoToLiveBuffer(video) {
      if (this.status.activeStage === "stage-3-muted" || video.buffered.length === 0) {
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
          this.logger.debug("Engine", "Buffer gap recovery", {
            bufferAheadBefore,
            bufferAheadAfter: Number(Math.max(0, bufferEnd - video.currentTime).toFixed(3))
          });
          return true;
        }
      }
      if (this.status.activeStage === "stage-3-strict" && bufferAheadBefore >= 0.45) {
        video.currentTime = Math.max(currentTime, bufferEnd - SAFE_BUFFER_MARGIN_S);
        this.logger.debug("Engine", "Buffer edge recovery", {
          bufferAheadBefore,
          bufferAheadAfter: Number(Math.max(0, bufferEnd - video.currentTime).toFixed(3))
        });
        return true;
      }
      if (bufferAheadBefore >= 0.5) {
        video.currentTime = Math.min(currentTime + SAFE_BUFFER_MARGIN_S, bufferEnd);
        this.logger.debug("Engine", "Buffer forward nudge", {
          bufferAheadBefore,
          bufferAheadAfter: Number(Math.max(0, bufferEnd - video.currentTime).toFixed(3))
        });
        return true;
      }
      return false;
    }
    #triggerStrictEntryRecovery({ delayMs = 0 } = {}) {
      if (typeof document === "undefined") return;
      const runRecovery = () => {
        const now = Date.now();
        if (now - this.lastEntryRecoveryAt < 2e3 || now - this.lastNudgeAt < 2200) return;
        const video = document.querySelector("video");
        if (!video || video.paused || video.error) return;
        this.lastEntryRecoveryAt = now;
        if (this.#nudgeVideoToLiveBuffer(video)) {
          this.lastNudgeAt = now;
          video.play().catch(() => {
          });
          this.logger.debug("Engine", "Triggered fast strict-entry buffer recovery");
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
        this.#updateStatus({ proxyStatus: cfg.useProxy ? "fallback" : "disabled" });
        return null;
      }
      const codecs = extractCodecsFromUrl(originalUrl);
      const query = codecs ? `?supported_codecs=${encodeURIComponent(codecs)}` : "";
      const targetUrl = `${cfg.proxyUrl}/playlist/${encodeURIComponent(channel)}.m3u8${query}`;
      const headers = {};
      if (cfg.proxyApiKey) {
        headers["X-Api-Key"] = cfg.proxyApiKey;
      }
      const requestEpoch = this.channelEpoch;
      try {
        const manifest = await this.#requestViaGmOrFetch(targetUrl, headers, PROXY_TIMEOUT_MS);
        if (requestEpoch !== this.channelEpoch) return null;
        if (!manifest || !manifest.trimStart().startsWith("#EXTM3U")) {
          throw new Error("Proxy returned non-M3U8 payload");
        }
        const guarded = filterMasterCodecs(manifest, { allow2kHevc: cfg.allow2kHevc });
        this.#updateStatus({
          activeStage: "stage-1-proxy",
          proxyStatus: "ok",
          isAdActive: false
        });
        this.logger.info("Stage1", `Loaded clean master manifest via proxy for "${channel}"`);
        return guarded;
      } catch (err) {
        if (requestEpoch !== this.channelEpoch) return null;
        this.#updateStatus({ proxyStatus: "fallback" });
        this.logger.warn("Stage1", `Proxy failed for "${channel}", falling back to Stage 2: ${err.message}`);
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
          if (this.status.activeStage === "stage-3-strict" && this.lastLiveSegmentsBefore === 0) {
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
            this.#clearZeroLiveFallback("ad break ended");
            this.logger.debug("Engine", "Ad break ended, live stream resumed", {
              channel,
              liveResumedAfterMs,
              bufferAheadSeconds: this.#getBufferAheadSeconds()
            });
            this.#updateStatus({
              isAdActive: false,
              lastChannel: channel ?? this.status.lastChannel,
              activeStage: this.status.proxyStatus === "ok" ? "stage-1-proxy" : "idle",
              activeProfile: null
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
        this.logger.debug("Engine", "Ad break telemetry started", {
          channel,
          bufferAheadOnAdStart: this.#getBufferAheadSeconds()
        });
      }
      this.#refreshHoldTimer();
      this.logger.info("Engine", "Ad markers detected in media playlist", { url, channel });
      if (cfg.debugLogging) {
        this.logger.debug("Engine", "Matched ad markers", { channel, ...inspectMediaAds(manifest) });
      }
      const requestEpoch = this.channelEpoch;
      const fallbackSegment = channel ? this.lastCleanSegment.get(channel) ?? null : null;
      let backupResult = null;
      if (channel) {
        backupResult = await this.#fetchCleanBackupMedia(channel, cfg.preferredQuality);
        if (requestEpoch !== this.channelEpoch || this.currentChannel && channel !== this.currentChannel) {
          return rewriteMediaPlaylist(manifest, {
            strictMode: cfg.strictMode,
            fallbackSegment
          }).manifest;
        }
      }
      const preliminaryMuteKeep = !backupResult && (cfg.noBackupMode === "mute-keep" || this.zeroLiveFallbackActive);
      let rewritten = rewriteMediaPlaylist(manifest, {
        backupManifest: backupResult?.manifest ?? null,
        strictMode: preliminaryMuteKeep ? false : cfg.strictMode,
        fallbackSegment
      });
      if (!backupResult && cfg.noBackupMode === "strict" && cfg.strictMode) {
        if (rewritten.stats.liveSegmentsBefore === 0) {
          if (this.zeroLiveSince === 0) {
            this.zeroLiveSince = Date.now();
          } else if (!this.zeroLiveFallbackActive && Date.now() - this.zeroLiveSince >= ZERO_LIVE_FALLBACK_THRESHOLD_MS) {
            this.zeroLiveFallbackActive = true;
            this.logger.info("Engine", "Zero-live-segment fallback activated (mute-keep)", {
              channel,
              zeroLiveDurationMs: Date.now() - this.zeroLiveSince
            });
            rewritten = rewriteMediaPlaylist(manifest, {
              backupManifest: null,
              strictMode: false,
              fallbackSegment
            });
          }
        } else if (this.zeroLiveSince !== 0 || this.zeroLiveFallbackActive) {
          const wasFallbackActive = this.zeroLiveFallbackActive;
          this.#clearZeroLiveFallback("live segments resumed");
          if (wasFallbackActive) {
            rewritten = rewriteMediaPlaylist(manifest, {
              backupManifest: null,
              strictMode: cfg.strictMode,
              fallbackSegment
            });
          }
        }
      } else if (this.zeroLiveSince !== 0 || this.zeroLiveFallbackActive) {
        this.#clearZeroLiveFallback(backupResult ? "backup stream found" : "noBackupMode changed");
      }
      const useMuteKeep = !backupResult && (cfg.noBackupMode === "mute-keep" || this.zeroLiveFallbackActive);
      if (rewritten.stats.liveSegmentsBefore > 0 && this.firstLiveDuringAdAt === 0 && this.adBreakStartedAt > 0) {
        this.firstLiveDuringAdAt = Date.now();
        this.logger.debug("Engine", "First live segments appeared during ad break", {
          channel,
          firstLiveAfterMs: this.firstLiveDuringAdAt - this.adBreakStartedAt,
          liveSegmentsBefore: rewritten.stats.liveSegmentsBefore,
          bufferAheadSeconds: this.#getBufferAheadSeconds()
        });
      }
      const stage = backupResult ? "stage-2-waterfall" : useMuteKeep ? "stage-3-muted" : cfg.strictMode ? "stage-3-strict" : "passthrough";
      const blockedDelta = useMuteKeep ? 1 : rewritten.stats.swappedCount + rewritten.stats.strippedCount;
      const isNewAdBreak = !this.status.isAdActive && blockedDelta > 0;
      const stageChanged = this.status.activeStage !== stage;
      this.#updateStatus({
        activeStage: stage,
        lastChannel: channel ?? this.status.lastChannel,
        isAdActive: true,
        activeProfile: backupResult?.profileId ?? null,
        adsBlockedCount: this.status.adsBlockedCount + (isNewAdBreak ? 1 : 0)
      });
      if (this.zeroLiveFallbackActive) {
        this.#syncAutoMute(true);
      }
      const withinSwitchWindow = !this.channelEntryRecovered && this.channelSwitchedAt > 0 && Date.now() - this.channelSwitchedAt <= 4e3;
      const liveTransitionedFromZero = this.lastLiveSegmentsBefore === 0 && rewritten.stats.liveSegmentsBefore >= 1;
      this.lastLiveSegmentsBefore = rewritten.stats.liveSegmentsBefore;
      if (stage === "stage-3-strict" && (liveTransitionedFromZero || rewritten.stats.strippedCount > 0 && (isNewAdBreak || withinSwitchWindow))) {
        this.channelEntryRecovered = true;
        this.#triggerStrictEntryRecovery({ delayMs: liveTransitionedFromZero ? 250 : 0 });
      }
      if (isNewAdBreak || stageChanged) {
        this.logger.info("Engine", `Ad break active (${stage})`, rewritten.stats);
      } else {
        this.logger.debug("Engine", `Rewrote playlist (${stage})`, rewritten.stats);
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
            this.logger.debug("Stage2", `Cached backup "${cached.profileId}" now contains ads, rotating`);
          } else {
            this.logger.debug("Stage2", `Cached backup "${cached.profileId}" returned HTTP ${res.status}`);
          }
        } catch (err) {
          this.logger.debug("Stage2", `Cached backup "${cached.profileId}" fetch error: ${err.message}`);
        }
        this.backupUrlCache.delete(channel);
      }
      const searchStart = Date.now();
      const waterfallDeadline = searchStart + STAGE2_WATERFALL_BUDGET_MS;
      const attempts = [];
      let allRaceNoToken = false;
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
        allRaceNoToken = attempts.length === raceProfiles.length && attempts.every((item) => item.includes(":no-token("));
      }
      if (winner?.ok) {
        this.backupUrlCache.set(channel, {
          variantUrl: winner.variantUrl,
          profileId: winner.profileId,
          fetchedAt: Date.now()
        });
        this.logger.info(
          "Stage2",
          `Using clean backup "${winner.profileId}" (${winner.video || "fallback"}) for "${channel}" in ${Date.now() - searchStart}ms`
        );
        return { manifest: winner.manifest, profileId: winner.profileId };
      }
      if (!allRaceNoToken) {
        for (const profile of WATERFALL_PROFILES.slice(3)) {
          if (Date.now() >= waterfallDeadline) {
            this.logger.debug("Stage2", `Waterfall time budget (${STAGE2_WATERFALL_BUDGET_MS}ms) exhausted`);
            break;
          }
          const res = await this.#probeProfile(channel, profile, preferredQuality, waterfallDeadline);
          attempts.push(res.attempt);
          if (res.ok) {
            this.backupUrlCache.set(channel, {
              variantUrl: res.variantUrl,
              profileId: res.profileId,
              fetchedAt: Date.now()
            });
            this.logger.info(
              "Stage2",
              `Using clean backup "${res.profileId}" (${res.video || "fallback"}) for "${channel}" in ${Date.now() - searchStart}ms`
            );
            return { manifest: res.manifest, profileId: res.profileId };
          }
        }
      } else {
        this.logger.debug("Stage2", "Fast-failing remaining profiles after unanimous GQL rejection");
      }
      const now = Date.now();
      const totalMs = now - searchStart;
      this.stage2CooldownUntil.set(channel, now + STAGE2_FAIL_COOLDOWN_MS);
      this.logger.debug("Stage2", `Waterfall attempts for "${channel}" (${totalMs}ms)`, { attempts });
      if (this.lastStage2Warn.channel !== channel || now - this.lastStage2Warn.at >= STAGE2_WARN_COOLDOWN_MS) {
        this.lastStage2Warn = { channel, at: now };
        this.logger.warn("Stage2", `All backup profiles failed or contained ads for "${channel}"`, {
          totalMs,
          attempts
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
          const ms2 = Date.now() - profileStart;
          this.logger.debug("Stage2", `Profile "${profile.id}": GQL token unavailable (${tokenRes.reason}, HTTP ${tokenRes.status}, ${ms2}ms)`);
          return { ok: false, attempt: `${profile.id}:no-token(${ms2}ms)` };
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
          const ms2 = Date.now() - profileStart;
          this.logger.debug("Stage2", `Profile "${profile.id}": Usher master invalid (${ms2}ms)`);
          return { ok: false, attempt: `${profile.id}:bad-master(${ms2}ms)` };
        }
        const candidates = selectVariantCandidates(masterText, preferredQuality);
        if (candidates.length === 0) {
          const ms2 = Date.now() - profileStart;
          this.logger.debug("Stage2", `Profile "${profile.id}": No non-audio variants (${ms2}ms)`);
          return { ok: false, attempt: `${profile.id}:no-variants(${ms2}ms)` };
        }
        let lastOutcome = "no-clean-variant";
        for (const candidate of candidates) {
          if (signal?.aborted || Date.now() >= deadline) {
            lastOutcome = "budget";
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
            lastOutcome = "not-m3u8";
            continue;
          }
          if (hasAdMarkers(mediaText)) {
            lastOutcome = "ads";
            continue;
          }
          const ms2 = Date.now() - profileStart;
          return {
            ok: true,
            profileId: profile.id,
            variantUrl: candidate.uri,
            video: candidate.video,
            manifest: mediaText,
            ms: ms2,
            attempt: `${profile.id}:ok(${ms2}ms)`
          };
        }
        const ms = Date.now() - profileStart;
        this.logger.debug("Stage2", `Profile "${profile.id}" finished: ${lastOutcome} (${ms}ms)`);
        return { ok: false, attempt: `${profile.id}:${lastOutcome}(${ms}ms)` };
      } catch (err) {
        const ms = Date.now() - profileStart;
        const reason = err?.name === "AbortError" ? "aborted" : "error";
        this.logger.debug("Stage2", `Profile "${profile.id}" ${reason} (${ms}ms): ${err.message}`);
        return { ok: false, attempt: `${profile.id}:${reason}(${ms}ms)` };
      }
    }
    async #fetchGqlToken(channel, profile, timeoutMs = STAGE2_REQUEST_TIMEOUT_MS, signal) {
      const cacheKey = `${channel}:${profile.playerType}`;
      const cached = this.tokenCache.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt <= TOKEN_CACHE_TTL_MS) {
        return { token: cached, status: 200, reason: "cache-hit", ms: 0 };
      }
      const start = Date.now();
      const res = await this.#fetchWithTimeout("https://gql.twitch.tv/gql", {
        method: "POST",
        credentials: "omit",
        signal,
        headers: {
          "Client-ID": TWITCH_CLIENT_ID,
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-Device-Id": DEVICE_ID
        },
        body: JSON.stringify({
          operationName: "PlaybackAccessToken_Template",
          variables: {
            isLive: true,
            login: channel,
            playerType: profile.playerType
          },
          query: PLAYBACK_TOKEN_QUERY
        })
      }, timeoutMs);
      const ms = Date.now() - start;
      if (!res.ok) {
        this.logger.debug("GQL", `Token request failed (${profile.id})`, { status: res.status, ms });
        return { token: null, status: res.status, reason: `http${res.status}`, ms };
      }
      let json;
      try {
        json = await res.json();
      } catch {
        return { token: null, status: res.status, reason: "invalid-json", ms };
      }
      if (Array.isArray(json?.errors) && json.errors.length > 0) {
        const errMsg = String(json.errors[0]?.message || "gql-error").slice(0, 80);
        this.logger.debug("GQL", `Token GraphQL error (${profile.id})`, { status: res.status, ms, errMsg });
        return { token: null, status: res.status, reason: errMsg, ms };
      }
      const token = json?.data?.streamPlaybackAccessToken;
      if (!token?.value || !token?.signature) {
        return { token: null, status: res.status, reason: "empty-token", ms };
      }
      const entry = { value: token.value, signature: token.signature, fetchedAt: Date.now() };
      this.tokenCache.set(cacheKey, entry);
      this.logger.debug("GQL", `Token acquired (${profile.id})`, { status: res.status, ms });
      return { token: entry, status: res.status, reason: "ok", ms };
    }
    async #fetchUsherMaster(channel, tokenData, timeoutMs = STAGE2_REQUEST_TIMEOUT_MS, signal) {
      const params = new URLSearchParams({
        allow_source: "true",
        allow_audio_only: "true",
        fast_bread: "true",
        p: String(Math.floor(Math.random() * 9999999)),
        player_backend: "mediaplayer",
        playlist_include_framerate: "true",
        sig: tokenData.signature,
        token: tokenData.value,
        supported_codecs: "avc1"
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
        if (typeof AbortSignal.any === "function") {
          signal = AbortSignal.any([externalSignal, controller.signal]);
        } else if (externalSignal.aborted) {
          controller.abort(externalSignal.reason);
        } else {
          onExternalAbort = () => controller.abort(externalSignal.reason);
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      return this.nativeFetch(url, {
        ...init,
        signal
      }).finally(() => {
        clearTimeout(timer);
        if (externalSignal && onExternalAbort) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      });
    }
    #requestViaGmOrFetch(url, headers, timeoutMs) {
      if (typeof GM_xmlhttpRequest === "function") {
        return new Promise((resolve, reject) => {
          GM_xmlhttpRequest({
            method: "GET",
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
            onerror: () => reject(new Error("Network error"))
          });
        });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      return this.nativeFetch(url, {
        method: "GET",
        headers,
        signal: controller.signal
      }).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      }).finally(() => clearTimeout(timer));
    }
  };
  function selectVariantCandidates(masterManifest, preferredQuality) {
    const lines = masterManifest.split(/\r?\n/);
    const variants = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
      const uri = lines[i + 1];
      if (!uri || uri.startsWith("#")) continue;
      const videoMatch = line.match(/VIDEO="([^"]+)"/i);
      const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/i);
      const video = videoMatch ? videoMatch[1].toLowerCase() : "";
      if (video === "audio_only") {
        i += 1;
        continue;
      }
      variants.push({
        video,
        bandwidth: bandwidthMatch ? Number.parseInt(bandwidthMatch[1], 10) : 0,
        uri
      });
      i += 1;
    }
    if (variants.length === 0) return [];
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    if (preferredQuality && preferredQuality !== "auto") {
      const target = preferredQuality.toLowerCase();
      const preferredIdx = variants.findIndex((v) => v.video === target || v.video.includes(target));
      if (preferredIdx > 0) {
        const [preferred] = variants.splice(preferredIdx, 1);
        variants.unshift(preferred);
      }
    }
    return variants;
  }

  // src/core/qualityLock.js
  var QualityLock = class {
    constructor({ logger: logger2 }) {
      this.logger = logger2;
      this.active = false;
      this.installed = false;
      this.originalHiddenDescriptor = null;
      this.originalVisibilityDescriptor = null;
      this.visibilityBlocker = (event) => {
        if (!this.active) return;
        event.stopImmediatePropagation();
      };
    }
    setEnabled(enabled) {
      if (enabled === this.active) return;
      this.active = Boolean(enabled);
      if (typeof document === "undefined") return;
      if (this.active) {
        this.#install();
        this.logger.debug("QualityLock", "Background quality forcelock enabled");
      } else {
        this.#uninstall();
        this.logger.debug("QualityLock", "Background quality forcelock disabled");
      }
    }
    #install() {
      if (this.installed) return;
      try {
        this.originalHiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "hidden") ?? Object.getOwnPropertyDescriptor(document, "hidden");
        this.originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState") ?? Object.getOwnPropertyDescriptor(document, "visibilityState");
        Object.defineProperty(document, "hidden", {
          configurable: true,
          get: () => false
        });
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible"
        });
        document.addEventListener("visibilitychange", this.visibilityBlocker, true);
        document.addEventListener("webkitvisibilitychange", this.visibilityBlocker, true);
        this.installed = true;
      } catch (err) {
        this.logger.warn("QualityLock", `Failed to install visibility override: ${err.message}`);
      }
    }
    #uninstall() {
      if (!this.installed) return;
      try {
        if (this.originalHiddenDescriptor) {
          Object.defineProperty(document, "hidden", this.originalHiddenDescriptor);
        } else {
          delete document.hidden;
        }
        if (this.originalVisibilityDescriptor) {
          Object.defineProperty(document, "visibilityState", this.originalVisibilityDescriptor);
        } else {
          delete document.visibilityState;
        }
        document.removeEventListener("visibilitychange", this.visibilityBlocker, true);
        document.removeEventListener("webkitvisibilitychange", this.visibilityBlocker, true);
      } catch (err) {
        this.logger.warn("QualityLock", `Failed to restore visibility descriptors: ${err.message}`);
      } finally {
        this.installed = false;
      }
    }
  };

  // src/core/firefoxfix.js
  var BLOB_REVOKE_DELAY_MS = 1e4;
  function isFirefoxEnvironment() {
    if (typeof exportFunction === "function") {
      return true;
    }
    if (typeof navigator === "undefined") {
      return false;
    }
    const ua = navigator.userAgent || "";
    return /Firefox\/\d+/i.test(ua) || /Gecko\/\d+/i.test(ua);
  }
  function exportToPage(fn, target, defineAs) {
    if (!target || typeof fn !== "function") return fn;
    if (typeof exportFunction === "function") {
      try {
        return defineAs ? exportFunction(fn, target, { defineAs }) : exportFunction(fn, target);
      } catch {
      }
    }
    if (defineAs) {
      target[defineAs] = fn;
    }
    return fn;
  }
  function toPagePromise(pageWindow2, promiseLike) {
    const PagePromise = pageWindow2?.Promise || Promise;
    if (promiseLike instanceof PagePromise) {
      return promiseLike;
    }
    return new PagePromise((resolve, reject) => {
      Promise.resolve(promiseLike).then(resolve, reject);
    });
  }
  function toPageResponse(pageWindow2, response) {
    const PageResponse = pageWindow2?.Response;
    if (!PageResponse || !response || response instanceof PageResponse) {
      return response;
    }
    try {
      return response.text().then(
        (bodyText) => new PageResponse(bodyText, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        })
      );
    } catch {
      return response;
    }
  }
  function createFirefoxSafeWorkerProxy(OriginalWorker, wrapWorkerScript, logger2) {
    const pageWindow2 = typeof unsafeWindow !== "undefined" ? unsafeWindow : globalThis;
    const PageBlob = pageWindow2?.Blob || Blob;
    const PageURL = pageWindow2?.URL || URL;
    function FirefoxSafeWorker(scriptURL, options) {
      const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
      if (options?.type === "module") {
        return new OriginalWorker(scriptURL, options);
      }
      let worker = null;
      let wrapperUrl = null;
      try {
        const wrapped = wrapWorkerScript(urlString, options);
        if (!wrapped || typeof wrapped.bootstrapCode !== "string") {
          return new OriginalWorker(scriptURL, options);
        }
        const blob = new PageBlob([wrapped.bootstrapCode], {
          type: "application/javascript"
        });
        wrapperUrl = PageURL.createObjectURL(blob);
        worker = new OriginalWorker(wrapperUrl, options);
        setTimeout(() => {
          try {
            PageURL.revokeObjectURL(wrapperUrl);
          } catch {
          }
        }, BLOB_REVOKE_DELAY_MS);
        worker.addEventListener(
          "error",
          (event) => {
            logger2?.warn?.(
              "FirefoxFix",
              `Wrapped Worker runtime error (${urlString.startsWith("blob:") ? "blob:" : "url"}): ${event?.message || "unknown"}`
            );
          },
          { once: true }
        );
        wrapped.onWorkerCreated?.(worker);
        return worker;
      } catch (err) {
        if (wrapperUrl) {
          try {
            PageURL.revokeObjectURL(wrapperUrl);
          } catch {
          }
        }
        logger2?.warn?.(
          "FirefoxFix",
          `blob: Worker wrap failed, falling back to native Worker: ${err?.message || err}`
        );
        return new OriginalWorker(scriptURL, options);
      }
    }
    try {
      FirefoxSafeWorker.prototype = OriginalWorker.prototype;
    } catch {
    }
    return exportToPage(FirefoxSafeWorker, pageWindow2, "Worker");
  }
  function installMainThreadFallbackHooks({ pageWindow: pageWindow2, hookedFetch, installXhr, logger: logger2 }) {
    try {
      const wrappedFetch = function firefoxSafeFetch(input, init) {
        const resultPromise = Promise.resolve(hookedFetch(input, init)).then(
          (res) => toPageResponse(pageWindow2, res)
        );
        return toPagePromise(pageWindow2, resultPromise);
      };
      exportToPage(wrappedFetch, pageWindow2, "fetch");
    } catch (err) {
      logger2?.warn?.("FirefoxFix", `Main-thread fetch fallback hook failed: ${err?.message || err}`);
    }
    try {
      installXhr();
      const xhrProto = pageWindow2?.XMLHttpRequest?.prototype;
      if (xhrProto && typeof exportFunction === "function") {
        if (typeof xhrProto.open === "function") {
          exportToPage(xhrProto.open, xhrProto, "open");
        }
        if (typeof xhrProto.send === "function") {
          exportToPage(xhrProto.send, xhrProto, "send");
        }
        if (typeof xhrProto.abort === "function") {
          exportToPage(xhrProto.abort, xhrProto, "abort");
        }
      }
    } catch (err) {
      logger2?.warn?.("FirefoxFix", `Main-thread XHR fallback hook failed: ${err?.message || err}`);
    }
  }

  // src/core/hooks.js
  var WORKER_MSG_TYPE = "__TWITCH_ADBLOCK_PROCESS_M3U8__";
  var WORKER_RES_TYPE = "__TWITCH_ADBLOCK_M3U8_RESULT__";
  var SEGMENT_EXT_REGEX = /\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;
  function isUsherMasterUrl(url) {
    return typeof url === "string" && url.includes("usher.ttvnw.net/api/channel/hls/");
  }
  function isMediaPlaylistUrl(url) {
    if (typeof url !== "string" || url.length === 0) return false;
    if (isUsherMasterUrl(url) || SEGMENT_EXT_REGEX.test(url)) return false;
    const isTwitchHost = url.includes("ttvnw.net/") || url.includes("twitch.tv/");
    if (!isTwitchHost) return false;
    return url.includes("/v1/playlist/") || url.includes(".m3u8");
  }
  function isAdTrackingUrl(url) {
    return typeof url === "string" && url.includes("edge.ads.twitch.tv");
  }
  function resolveFetchUrl(input) {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === "string") return input.url;
    return "";
  }
  function buildWorkerBootstrap(originalUrl) {
    return `
    (() => {
      const nativeFetch = self.fetch.bind(self);
      const pending = new Map();
      const segExtRegex = /\\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;
      let seq = 0;

      function isPlaylistUrl(url) {
        if (!url || segExtRegex.test(url)) return false;
        if (!url.includes('ttvnw.net/') && !url.includes('twitch.tv/')) return false;
        return url.includes('usher.ttvnw.net/api/channel/hls/') || url.includes('/v1/playlist/') || url.includes('.m3u8');
      }

      self.addEventListener('message', (event) => {
        const data = event.data;
        if (!data || data.type !== '${WORKER_RES_TYPE}') return;
        event.stopImmediatePropagation();
        const resolver = pending.get(data.id);
        if (resolver) {
          pending.delete(data.id);
          resolver(data);
        }
      }, true);

      function emergencyStripAds(manifest) {
        const markers = [
          'twitch-stitched-ad',
          'stitched-ad',
          'x-tv-twitch-ad',
          'scte35-out',
          'amazon-ad',
          'ext-x-scte35-out',
          'ext-x-twitch-ad',
        ];
        const hasMarker = (str) => {
          const lower = str.toLowerCase();
          return markers.some((m) => lower.includes(m));
        };
        if (typeof manifest !== 'string' || !hasMarker(manifest)) return manifest;

        const lines = manifest.split(/\\r?\\n/);
        const headers = [];
        const segments = [];
        const footers = [];
        let pendingTags = [];
        let mediaSequence = 0;
        let seenFirstSegment = false;
        let inAdRange = false;
        let seenAdInRange = false;

        const nextIsLive = (idx) => {
          for (let j = idx + 1; j < lines.length; j += 1) {
            const nxt = lines[j];
            if (!nxt) continue;
            if (nxt.startsWith('#EXT-X-SCTE35-IN')) return true;
            if (hasMarker(nxt)) return false;
            if (nxt.startsWith('#EXTINF:')) return nxt.toLowerCase().includes(',live');
            if (!nxt.startsWith('#')) return !hasMarker(nxt);
          }
          return false;
        };

        const isSegTag = (l) =>
          l.startsWith('#EXTINF:') ||
          l.startsWith('#EXT-X-PROGRAM-DATE-TIME:') ||
          l.startsWith('#EXT-X-DISCONTINUITY') ||
          l.startsWith('#EXT-X-BYTERANGE:') ||
          l.startsWith('#EXT-X-KEY:') ||
          l.startsWith('#EXT-X-MAP:');

        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          if (!line) continue;
          if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
            const seqNum = Number.parseInt(line.split(':')[1] || '0', 10);
            if (Number.isFinite(seqNum)) mediaSequence = seqNum;
            if (!seenFirstSegment) headers.push(line);
            continue;
          }
          if (line.startsWith('#EXT-X-ENDLIST')) { footers.push(line); continue; }
          if (line.startsWith('#')) {
            if (line.startsWith('#EXT-X-DATERANGE:') && hasMarker(line)) {
              inAdRange = true; seenAdInRange = false; continue;
            }
            if (line.startsWith('#EXT-X-SCTE35-OUT')) {
              inAdRange = true; seenAdInRange = false; continue;
            }
            if (line.startsWith('#EXT-X-SCTE35-IN')) {
              inAdRange = false; seenAdInRange = false; continue;
            }
            if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) continue;
            if (line.startsWith('#EXT-X-DISCONTINUITY') && inAdRange && seenAdInRange && nextIsLive(i)) {
              inAdRange = false; seenAdInRange = false;
            }
            if (!seenFirstSegment && !isSegTag(line)) {
              headers.push(line);
            } else {
              pendingTags.push(line);
            }
            continue;
          }
          seenFirstSegment = true;
          const isAd = inAdRange || pendingTags.some(hasMarker) || hasMarker(line);
          if (isAd && inAdRange) seenAdInRange = true;
          const cleanTags = pendingTags
            .filter((t) => !hasMarker(t) || t.startsWith('#EXTINF:'))
            .map((t) => {
              if (t.startsWith('#EXTINF:') && hasMarker(t)) {
                const idx = t.indexOf(',');
                return idx !== -1 ? t.slice(0, idx + 1) + 'live' : t;
              }
              return t;
            });
          segments.push({ tags: cleanTags, uri: line, isAd });
          pendingTags = [];
        }

        let leadingStripped = 0;
        let seenKept = false;
        let needDisc = false;
        const kept = [];
        for (const seg of segments) {
          if (!seg.isAd) {
            const tags = [...seg.tags];
            if (needDisc && !tags.includes('#EXT-X-DISCONTINUITY')) tags.unshift('#EXT-X-DISCONTINUITY');
            needDisc = false;
            seenKept = true;
            kept.push({ tags, uri: seg.uri });
          } else if (!seenKept) {
            leadingStripped += 1;
          } else {
            needDisc = true;
          }
        }

        if (kept.length === 0 && segments.length > 0) {
          const last = segments[segments.length - 1];
          const tags = [...last.tags];
          if (!tags.includes('#EXT-X-DISCONTINUITY')) tags.unshift('#EXT-X-DISCONTINUITY');
          kept.push({ tags, uri: last.uri });
          leadingStripped = Math.max(0, leadingStripped - 1);
        }

        const outHeaders = headers
          .filter((l) => !hasMarker(l) && !l.startsWith('#EXT-X-TWITCH-PREFETCH:'))
          .map((l) => (l.startsWith('#EXT-X-MEDIA-SEQUENCE:') ? '#EXT-X-MEDIA-SEQUENCE:' + (mediaSequence + leadingStripped) : l));

        const out = [...outHeaders];
        for (const s of kept) out.push(...s.tags, s.uri);
        out.push(...footers);
        return out.join('\\n') + '\\n';
      }

      function processInMainThread(kind, url, text) {
        return new Promise((resolve) => {
          const id = ++seq;
          const timer = setTimeout(() => {
            pending.delete(id);
            const fallbackText =
              kind === 'media' && typeof text === 'string' ? emergencyStripAds(text) : text;
            resolve({ text: fallbackText, timedOut: true });
          }, 5000);

          pending.set(id, (result) => {
            clearTimeout(timer);
            resolve(result);
          });

          self.postMessage({ type: '${WORKER_MSG_TYPE}', id, kind, url, text });
        });
      }

      self.fetch = async function patchedWorkerFetch(input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';

        if (url.includes('edge.ads.twitch.tv')) {
          return new Response('', { status: 204 });
        }

        if (url.includes('usher.ttvnw.net/api/channel/hls/')) {
          const proxyResult = await processInMainThread('master-proxy', url, null);
          if (proxyResult && typeof proxyResult.text === 'string') {
            return new Response(proxyResult.text, {
              status: 200,
              headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
            });
          }
        }

        const response = await nativeFetch(input, init);
        if (!isPlaylistUrl(url) || !response.ok) {
          return response;
        }

        const originalText = await response.text();
        const kind = url.includes('usher.ttvnw.net/api/channel/hls/') ? 'master' : 'media';
        const processed = await processInMainThread(kind, url, originalText);

        return new Response(processed?.text ?? originalText, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      };

      importScripts(${JSON.stringify(originalUrl)});
    })();
  `;
  }
  function installXhrHook({ pageWindow: pageWindow2, nativeFetch: nativeFetch2, configStore: configStore2, engine: engine2, logger: logger2 }) {
    const XHR = pageWindow2.XMLHttpRequest;
    if (typeof XHR !== "function") return;
    const nativeOpen = XHR.prototype.open;
    const nativeSend = XHR.prototype.send;
    const nativeAbort = XHR.prototype.abort;
    XHR.prototype.open = function hookedOpen(method, url, ...rest) {
      this._taMethod = typeof method === "string" ? method.toUpperCase() : "GET";
      this._taUrl = url instanceof URL ? url.href : String(url ?? "");
      this._taAborted = false;
      return nativeOpen.call(this, method, url, ...rest);
    };
    XHR.prototype.abort = function hookedAbort() {
      this._taAborted = true;
      if (this._taAbortController) {
        this._taAbortController.abort();
        this._taAbortController = null;
      }
      return nativeAbort.call(this);
    };
    XHR.prototype.send = function hookedSend(body) {
      const cfg = configStore2.get();
      const url = this._taUrl ?? "";
      if (!cfg.enabled) {
        return nativeSend.call(this, body);
      }
      if (cfg.strictMode && isAdTrackingUrl(url)) {
        logger2.debug("Hooks", `Blocked XHR ad tracking request: ${url}`);
        completeSyntheticXhr(this, { status: 204, statusText: "No Content", text: "" });
        return void 0;
      }
      const isMaster = isUsherMasterUrl(url);
      const isMedia = !isMaster && isMediaPlaylistUrl(url);
      const isTextResponse = !this.responseType || this.responseType === "text";
      if (!isMaster && !isMedia || !isTextResponse) {
        return nativeSend.call(this, body);
      }
      this._taAborted = false;
      const controller = new AbortController();
      this._taAbortController = controller;
      (async () => {
        try {
          if (isMaster) {
            const proxyManifest = await engine2.tryFetchMasterViaProxy(url);
            if (this._taAborted) return;
            if (proxyManifest !== null) {
              completeSyntheticXhr(this, {
                status: 200,
                statusText: "OK",
                text: proxyManifest,
                responseURL: url
              });
              return;
            }
          }
          const res = await nativeFetch2(url, {
            method: this._taMethod || "GET",
            signal: controller.signal
          });
          const rawText = await res.text();
          if (this._taAborted) return;
          const finalText = res.ok ? isMaster ? engine2.processMasterPlaylist(url, rawText) : await engine2.processMediaPlaylist(url, rawText) : rawText;
          if (this._taAborted) return;
          completeSyntheticXhr(this, {
            status: res.status,
            statusText: res.statusText || "OK",
            text: finalText,
            responseURL: res.url || url
          });
        } catch (err) {
          if (this._taAborted || err?.name === "AbortError") return;
          logger2.debug("Hooks", `XHR playlist hook error, falling back: ${err?.message}`);
          nativeSend.call(this, body);
        } finally {
          this._taAbortController = null;
        }
      })();
      return void 0;
    };
  }
  function completeSyntheticXhr(xhr, { status, statusText, text, responseURL = "" }) {
    let currentState = 1;
    const contentType = text.trimStart().startsWith("#EXTM3U") ? "application/vnd.apple.mpegurl" : "text/plain";
    Object.defineProperties(xhr, {
      readyState: { configurable: true, get: () => currentState },
      status: { configurable: true, get: () => currentState >= 2 ? status : 0 },
      statusText: { configurable: true, get: () => currentState >= 2 ? statusText : "" },
      responseText: { configurable: true, get: () => currentState >= 3 ? text : "" },
      response: { configurable: true, get: () => currentState >= 3 ? text : "" },
      responseURL: { configurable: true, get: () => responseURL },
      getResponseHeader: {
        configurable: true,
        value: (name) => String(name).toLowerCase() === "content-type" ? contentType : null
      },
      getAllResponseHeaders: {
        configurable: true,
        value: () => `content-type: ${contentType}\r
`
      }
    });
    queueMicrotask(() => {
      for (const nextState of [2, 3, 4]) {
        if (xhr._taAborted) return;
        currentState = nextState;
        xhr.dispatchEvent(new Event("readystatechange"));
      }
      if (xhr._taAborted) return;
      const progressInit = {
        lengthComputable: true,
        loaded: text.length,
        total: text.length
      };
      xhr.dispatchEvent(new ProgressEvent("load", progressInit));
      xhr.dispatchEvent(new ProgressEvent("loadend", progressInit));
    });
  }
  function attachWorkerMessageBridge(worker, { configStore: configStore2, engine: engine2, logger: logger2 }) {
    worker.addEventListener("message", async (event) => {
      const data = event.data;
      if (!data || data.type !== WORKER_MSG_TYPE) return;
      event.stopImmediatePropagation();
      let resultText = data.text;
      try {
        if (data.kind === "master-proxy") {
          resultText = await engine2.tryFetchMasterViaProxy(data.url);
        } else if (data.kind === "master") {
          resultText = engine2.processMasterPlaylist(data.url, data.text);
        } else if (data.kind === "media") {
          resultText = await engine2.processMediaPlaylist(data.url, data.text);
        }
      } catch (err) {
        logger2.warn("Hooks", `Worker playlist processing error: ${err.message}`);
        const cfg = configStore2.get();
        if (cfg.enabled && data.kind === "media" && hasAdMarkers(data.text)) {
          resultText = rewriteMediaPlaylist(data.text, { strictMode: cfg.strictMode }).manifest;
        }
      }
      try {
        worker.postMessage({
          type: WORKER_RES_TYPE,
          id: data.id,
          text: resultText
        });
      } catch {
      }
    });
  }
  function installHooks({ pageWindow: pageWindow2, configStore: configStore2, engine: engine2, logger: logger2 }) {
    const nativeFetch2 = pageWindow2.fetch.bind(pageWindow2);
    const NativeWorker = pageWindow2.Worker;
    const firefoxMode = isFirefoxEnvironment();
    const hookedFetch = async function hookedFetch2(input, init) {
      const cfg = configStore2.get();
      if (!cfg.enabled) {
        return nativeFetch2(input, init);
      }
      const url = resolveFetchUrl(input);
      if (cfg.strictMode && isAdTrackingUrl(url)) {
        logger2.debug("Hooks", `Blocked ad tracking request: ${url}`);
        return new Response("", { status: 204 });
      }
      if (isUsherMasterUrl(url)) {
        const proxyManifest = await engine2.tryFetchMasterViaProxy(url);
        if (proxyManifest !== null) {
          return new Response(proxyManifest, {
            status: 200,
            headers: { "Content-Type": "application/vnd.apple.mpegurl" }
          });
        }
        const response = await nativeFetch2(input, init);
        if (!response.ok) return response;
        const text = await response.text();
        const processed = engine2.processMasterPlaylist(url, text);
        return new Response(processed, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        });
      }
      if (isMediaPlaylistUrl(url)) {
        const response = await nativeFetch2(input, init);
        if (!response.ok) return response;
        const text = await response.text();
        const processed = await engine2.processMediaPlaylist(url, text);
        return new Response(processed, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        });
      }
      return nativeFetch2(input, init);
    };
    if (firefoxMode) {
      installMainThreadFallbackHooks({
        pageWindow: pageWindow2,
        hookedFetch,
        installXhr: () => installXhrHook({ pageWindow: pageWindow2, nativeFetch: nativeFetch2, configStore: configStore2, engine: engine2, logger: logger2 }),
        logger: logger2
      });
    } else {
      pageWindow2.fetch = hookedFetch;
      installXhrHook({ pageWindow: pageWindow2, nativeFetch: nativeFetch2, configStore: configStore2, engine: engine2, logger: logger2 });
    }
    if (typeof NativeWorker === "function") {
      if (firefoxMode) {
        createFirefoxSafeWorkerProxy(
          NativeWorker,
          (urlString) => {
            const absoluteUrl = new URL(urlString, pageWindow2.location.href).href;
            return {
              bootstrapCode: buildWorkerBootstrap(absoluteUrl),
              onWorkerCreated: (worker) => attachWorkerMessageBridge(worker, { configStore: configStore2, engine: engine2, logger: logger2 })
            };
          },
          logger2
        );
      } else {
        pageWindow2.Worker = function HookedWorker(scriptURL, options) {
          const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
          if (options?.type === "module") {
            return new NativeWorker(scriptURL, options);
          }
          let worker;
          try {
            const absoluteUrl = new URL(urlString, pageWindow2.location.href).href;
            const blob = new Blob([buildWorkerBootstrap(absoluteUrl)], {
              type: "application/javascript"
            });
            const wrapperUrl = URL.createObjectURL(blob);
            worker = new NativeWorker(wrapperUrl, options);
            URL.revokeObjectURL(wrapperUrl);
          } catch (err) {
            logger2.warn("Hooks", `Worker wrap failed, falling back to native Worker: ${err.message}`);
            return new NativeWorker(scriptURL, options);
          }
          attachWorkerMessageBridge(worker, { configStore: configStore2, engine: engine2, logger: logger2 });
          return worker;
        };
        pageWindow2.Worker.prototype = NativeWorker.prototype;
      }
    }
    logger2.info("Hooks", "Installed fetch, XHR, and Worker hooks");
  }

  // src/ui/styles.js
  var PAGE_COSMETIC_STYLES = `
  [data-a-target*="display-ad"]:not(video):not(#twitch-adblock-ui-host),
  [data-a-target*="companion"]:not(video):not(#twitch-adblock-ui-host),
  [data-test-selector*="display-ad"]:not(video):not(#twitch-adblock-ui-host),
  [data-test-selector*="companion-ad"]:not(video):not(#twitch-adblock-ui-host),
  .stream-display-ad:not(video),
  .display-ad-banner:not(video),
  .side-nav-ad-slot:not(video) {
    display: none !important;
  }
`;
  var LIQUID_GLASS_STYLES = `
  :host {
    all: initial;
    position: fixed;
    z-index: 2147483647;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    color: rgba(255, 255, 255, 0.94);
    font-size: 13px;
    line-height: 1.35;
  }

  *, *::before, *::after {
    box-sizing: border-box;
  }

  .ta-root {
    position: fixed;
    right: 20px;
    bottom: 20px;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 12px;
    pointer-events: none;
  }

  /* Floating Liquid Glass Pill Trigger */
  .ta-pill {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 9px;
    height: 40px;
    padding: 0 14px 0 12px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.28);
    background: linear-gradient(
      155deg,
      rgba(255, 255, 255, 0.2),
      rgba(255, 255, 255, 0.08) 45%,
      rgba(15, 20, 28, 0.22)
    );
    backdrop-filter: blur(36px) saturate(215%) brightness(1.14);
    -webkit-backdrop-filter: blur(36px) saturate(215%) brightness(1.14);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.44),
      inset 1px 0 0 rgba(255, 255, 255, 0.2),
      inset 0 -1px 0 rgba(255, 255, 255, 0.08),
      0 10px 28px rgba(0, 0, 0, 0.28);
    color: rgba(255, 255, 255, 0.98);
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.55);
    cursor: pointer;
    user-select: none;
    touch-action: none;
    will-change: transform;
    transition:
      transform 0.32s cubic-bezier(0.2, 0.9, 0.3, 1.08),
      box-shadow 0.26s cubic-bezier(0.32, 0.72, 0, 1),
      border-color 0.26s cubic-bezier(0.32, 0.72, 0, 1);
  }

  .ta-pill:hover {
    border-color: rgba(255, 255, 255, 0.34);
    transform: translateY(-1.5px) scale(1.015);
  }

  .ta-pill:active {
    transform: scale(0.965);
  }

  .ta-pill-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: #30d158;
    box-shadow: 0 0 8px rgba(48, 209, 88, 0.7);
    flex-shrink: 0;
    transition: background 0.2s ease, box-shadow 0.2s ease;
  }

  .ta-pill-dot[data-state="ad"],
  .ta-pill-dot[data-state="fallback"] {
    background: #ffd60a;
    box-shadow: 0 0 8px rgba(255, 214, 10, 0.7);
  }

  .ta-pill-dot[data-state="disabled"] {
    background: rgba(142, 142, 147, 0.7);
    box-shadow: none;
  }

  .ta-pill-icon {
    width: 16px;
    height: 16px;
    color: rgba(255, 255, 255, 0.92);
    flex-shrink: 0;
  }

  .ta-pill-label {
    font-weight: 600;
    font-size: 12.5px;
    letter-spacing: -0.01em;
  }

  .ta-pill-count {
    font-variant-numeric: tabular-nums;
    font-size: 11.5px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.11);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: rgba(255, 255, 255, 0.9);
  }

  /* Control Center Sheet */
  .ta-panel {
    pointer-events: auto;
    width: 368px;
    max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
    max-height: calc(100svh - 88px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    max-height: calc(100dvh - 88px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    display: flex;
    flex-direction: column;
    border-radius: 24px;
    border: 1px solid rgba(255, 255, 255, 0.24);
    background: linear-gradient(
      155deg,
      rgba(255, 255, 255, 0.16),
      rgba(255, 255, 255, 0.06) 36%,
      rgba(15, 20, 28, 0.22)
    );
    backdrop-filter: blur(36px) saturate(215%) brightness(1.14);
    -webkit-backdrop-filter: blur(36px) saturate(215%) brightness(1.14);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.42),
      inset 1px 0 0 rgba(255, 255, 255, 0.18),
      inset 0 -1px 0 rgba(255, 255, 255, 0.08),
      0 20px 54px rgba(0, 0, 0, 0.36);
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.48);
    overflow: hidden;
    transform-origin: bottom right;
    opacity: 0;
    transform: translateY(14px) scale(0.94);
    visibility: hidden;
    pointer-events: none;
    will-change: transform, opacity;
    transition:
      opacity 0.26s cubic-bezier(0.32, 0.72, 0, 1),
      transform 0.36s cubic-bezier(0.2, 0.9, 0.3, 1.08),
      visibility 0.26s linear;
  }

  .ta-panel.is-open {
    opacity: 1;
    transform: translateY(0) scale(1);
    visibility: visible;
    pointer-events: auto;
  }

  .ta-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 18px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    flex-shrink: 0;
  }

  .ta-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .ta-title {
    font-size: 16px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #ffffff;
  }

  .ta-version-pill {
    font-size: 10.5px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.1);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: rgba(255, 255, 255, 0.8);
    font-variant-numeric: tabular-nums;
  }

  .ta-close-btn {
    width: 28px;
    height: 28px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.08);
    color: rgba(255, 255, 255, 0.82);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background 0.15s ease, transform 0.15s ease;
  }

  .ta-close-btn:hover {
    background: rgba(255, 255, 255, 0.16);
  }

  .ta-close-btn:active {
    transform: scale(0.94);
  }

  .ta-scroll {
    padding: 12px 14px 16px;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 12px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
  }

  .ta-scroll::-webkit-scrollbar {
    width: 5px;
  }

  .ta-scroll::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.2);
    border-radius: 999px;
  }

  /* Grouped iOS Inset Card */
  .ta-card {
    flex-shrink: 0;
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.14), rgba(15, 20, 28, 0.14));
    border: 1px solid rgba(255, 255, 255, 0.16);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.22),
      inset 0 -1px 0 rgba(255, 255, 255, 0.04);
    border-radius: 16px;
    overflow: hidden;
  }

  .ta-section-label {
    flex-shrink: 0;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: rgba(255, 255, 255, 0.52);
    padding: 0 6px;
    margin-bottom: -6px;
  }

  /* Telemetry Grid */
  .ta-telemetry {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1px;
    background: rgba(255, 255, 255, 0.08);
  }

  .ta-metric {
    padding: 10px 12px;
    background: rgba(15, 20, 28, 0.12);
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .ta-metric-label {
    font-size: 11px;
    color: rgba(255, 255, 255, 0.54);
  }

  .ta-metric-value {
    font-size: 13px;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.95);
    font-variant-numeric: tabular-nums;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .ta-badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: #30d158;
    flex-shrink: 0;
  }

  .ta-badge-dot[data-tone="warn"] {
    background: #ffd60a;
  }

  .ta-badge-dot[data-tone="muted"] {
    background: rgba(142, 142, 147, 0.75);
  }

  .ta-badge-dot[data-tone="accent"] {
    background: #0a84ff;
  }

  /* Setting Row */
  .ta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 11px 14px;
    position: relative;
  }

  .ta-row + .ta-row {
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }

  .ta-row-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .ta-row-title {
    font-size: 13.5px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.94);
  }

  .ta-row-sub {
    font-size: 11.5px;
    color: rgba(255, 255, 255, 0.54);
  }

  /* Authentic iOS Toggle Switch (51x31) */
  .ta-switch {
    position: relative;
    display: inline-block;
    width: 51px;
    height: 31px;
    flex-shrink: 0;
  }

  .ta-switch input {
    opacity: 0;
    width: 0;
    height: 0;
    position: absolute;
  }

  .ta-switch-track {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    background: rgba(120, 120, 128, 0.36);
    border: 1px solid rgba(255, 255, 255, 0.14);
    cursor: pointer;
    transition: background 0.28s cubic-bezier(0.32, 0.72, 0, 1);
  }

  .ta-switch-thumb {
    position: absolute;
    top: 1px;
    left: 1px;
    width: 27px;
    height: 27px;
    border-radius: 999px;
    background: #ffffff;
    box-shadow: 0 3px 8px rgba(0, 0, 0, 0.28), 0 1px 2px rgba(0, 0, 0, 0.16);
    transition: transform 0.34s cubic-bezier(0.2, 0.9, 0.3, 1.08);
    pointer-events: none;
  }

  .ta-switch input:checked + .ta-switch-track {
    background: #34c759;
    border-color: rgba(52, 199, 89, 0.5);
  }

  .ta-switch input:checked + .ta-switch-track .ta-switch-thumb {
    transform: translateX(20px);
  }

  .ta-switch input:focus-visible + .ta-switch-track {
    box-shadow: 0 0 0 3px rgba(10, 132, 255, 0.45);
  }

  /* Form Fields */
  .ta-field-row {
    padding: 10px 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .ta-field-row + .ta-field-row,
  .ta-row + .ta-field-row {
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }

  .ta-field-label {
    font-size: 12px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.72);
  }

  .ta-input-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }

  .ta-input {
    width: 100%;
    height: 34px;
    padding: 0 10px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(0, 0, 0, 0.28);
    color: rgba(255, 255, 255, 0.95);
    font-family: inherit;
    font-size: 12.5px;
    outline: none;
    transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
  }

  .ta-input.has-action {
    padding-right: 34px;
  }

  .ta-input::placeholder {
    color: rgba(255, 255, 255, 0.34);
  }

  .ta-input:focus {
    border-color: rgba(10, 132, 255, 0.85);
    background: rgba(0, 0, 0, 0.42);
    box-shadow: 0 0 0 3px rgba(10, 132, 255, 0.28);
  }

  .ta-input-action {
    position: absolute;
    right: 6px;
    width: 24px;
    height: 24px;
    border: none;
    background: transparent;
    color: rgba(255, 255, 255, 0.58);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    border-radius: 6px;
  }

  .ta-input-action:hover {
    color: rgba(255, 255, 255, 0.9);
    background: rgba(255, 255, 255, 0.08);
  }

  /* Quality Pill Selector */
  .ta-quality-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    padding: 2px 0 4px;
  }

  .ta-quality-pill {
    height: 30px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: rgba(255, 255, 255, 0.78);
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: background 0.16s ease, border-color 0.16s ease, transform 0.14s ease, color 0.16s ease;
  }

  .ta-quality-pill:hover {
    background: rgba(255, 255, 255, 0.11);
  }

  .ta-quality-pill:active {
    transform: scale(0.97);
  }

  .ta-quality-pill.is-active {
    background: rgba(10, 132, 255, 0.85);
    border-color: rgba(255, 255, 255, 0.28);
    color: #ffffff;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.35), 0 4px 12px rgba(10, 132, 255, 0.35);
  }

  /* 2-Option Segmented Pill Control */
  .ta-segmented {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
    padding: 3px;
    border-radius: 12px;
    background: rgba(0, 0, 0, 0.26);
    border: 1px solid rgba(255, 255, 255, 0.09);
  }

  .ta-seg-btn {
    height: 28px;
    border-radius: 9px;
    border: 1px solid transparent;
    background: transparent;
    color: rgba(255, 255, 255, 0.72);
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.16s ease, color 0.16s ease, transform 0.14s ease;
  }

  .ta-seg-btn:hover {
    color: rgba(255, 255, 255, 0.92);
  }

  .ta-seg-btn:active {
    transform: scale(0.98);
  }

  .ta-seg-btn.is-active {
    background: rgba(255, 255, 255, 0.16);
    border-color: rgba(255, 255, 255, 0.18);
    color: #ffffff;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.24);
  }

  /* Action Buttons */
  .ta-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    padding: 10px 14px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }

  .ta-btn {
    height: 34px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.08);
    color: rgba(255, 255, 255, 0.92);
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    transition: background 0.16s ease, transform 0.14s ease, border-color 0.16s ease;
  }

  .ta-btn:hover {
    background: rgba(255, 255, 255, 0.14);
  }

  .ta-btn:active {
    transform: scale(0.98);
  }

  .ta-btn.is-success {
    background: rgba(52, 199, 89, 0.24);
    border-color: rgba(52, 199, 89, 0.55);
    color: #70f08e;
  }

  .ta-btn-destructive {
    grid-column: 1 / -1;
    background: rgba(255, 69, 58, 0.14);
    border-color: rgba(255, 69, 58, 0.3);
    color: #ff6961;
  }

  .ta-btn-destructive:hover {
    background: rgba(255, 69, 58, 0.24);
  }

  /* Live Ad-Status Toast Banner */
  .ta-toast {
    position: fixed;
    top: 68px;
    left: 24px;
    transform: translateY(-10px) scale(0.94);
    pointer-events: none;
    user-select: none;
    display: inline-flex;
    align-items: center;
    gap: 9px;
    height: 36px;
    padding: 0 15px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.28);
    background: linear-gradient(
      155deg,
      rgba(255, 255, 255, 0.2),
      rgba(255, 255, 255, 0.08) 45%,
      rgba(15, 20, 28, 0.22)
    );
    backdrop-filter: blur(36px) saturate(215%) brightness(1.14);
    -webkit-backdrop-filter: blur(36px) saturate(215%) brightness(1.14);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.44),
      inset 1px 0 0 rgba(255, 255, 255, 0.2),
      inset 0 -1px 0 rgba(255, 255, 255, 0.08),
      0 12px 32px rgba(0, 0, 0, 0.28);
    color: rgba(255, 255, 255, 0.98);
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.55);
    font-size: 12.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    white-space: nowrap;
    opacity: 0;
    visibility: hidden;
    will-change: transform, opacity;
    transition:
      opacity 0.26s cubic-bezier(0.32, 0.72, 0, 1),
      transform 0.36s cubic-bezier(0.2, 0.9, 0.3, 1.08),
      visibility 0.26s linear;
  }

  .ta-toast.is-visible {
    opacity: 1;
    transform: translateY(0) scale(1);
    visibility: visible;
  }

  .ta-toast-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: #ffd60a;
    box-shadow: 0 0 8px rgba(255, 214, 10, 0.75);
    flex-shrink: 0;
  }

  .ta-toast-dot[data-tone="clean"] {
    background: #30d158;
    box-shadow: 0 0 8px rgba(48, 209, 88, 0.75);
  }

  @media (max-width: 1024px) {
    .ta-root {
      right: max(16px, env(safe-area-inset-right, 0px));
      bottom: max(16px, env(safe-area-inset-bottom, 0px));
    }

    .ta-panel {
      width: min(368px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
      max-height: calc(100svh - 84px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
      max-height: calc(100dvh - 84px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    }
  }

  @media (max-width: 640px) {
    .ta-root {
      right: max(12px, env(safe-area-inset-right, 0px));
      bottom: max(12px, env(safe-area-inset-bottom, 0px));
      max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
    }

    .ta-panel {
      width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
      max-width: none;
      max-height: calc(100svh - 76px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
      max-height: calc(100dvh - 76px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
      border-radius: 20px;
    }

    .ta-header {
      padding: 14px 16px 10px;
    }

    .ta-close-btn {
      width: 32px;
      height: 32px;
    }

    .ta-scroll {
      padding: 10px 12px 14px;
      gap: 10px;
    }

    .ta-row {
      padding: 10px 12px;
    }

    .ta-quality-pill {
      height: 34px;
    }

    .ta-seg-btn {
      height: 32px;
    }

    .ta-btn {
      height: 38px;
    }

    .ta-toast {
      max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 12px;
      height: 34px;
      padding: 0 12px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .ta-pill,
    .ta-panel,
    .ta-toast,
    .ta-switch-track,
    .ta-switch-thumb,
    .ta-btn,
    .ta-quality-pill {
      transition: none !important;
    }
  }
`;

  // src/ui/components.js
  var SVG_NS = "http://www.w3.org/2000/svg";
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === void 0 || value === null) continue;
      if (key === "className") {
        node.className = value;
      } else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === "dataset" && typeof value === "object") {
        Object.assign(node.dataset, value);
      } else {
        node.setAttribute(key, String(value));
      }
    }
    for (const child of children) {
      if (child === null || child === void 0 || child === false) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }
  function createIcon(pathData, { size = 15, className = "" } = {}) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    if (className) svg.setAttribute("class", className);
    for (const d of Array.isArray(pathData) ? pathData : [pathData]) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
    }
    return svg;
  }
  var ICONS = {
    shield: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"],
    close: ["M18 6L6 18", "M6 6l12 12"],
    eye: ["M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z", "M12 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
    eyeOff: [
      "M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94",
      "M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19",
      "M1 1l22 22"
    ],
    copy: ["M9 9h13v13H9z", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"],
    check: ["M20 6L9 17l-5-5"],
    trash: ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"],
    reset: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"]
  };
  function createToggleRow({ id, title, subtitle, checked, onChange }) {
    const input = el("input", {
      id,
      type: "checkbox",
      onChange: (event) => onChange(event.target.checked)
    });
    input.checked = Boolean(checked);
    const row = el(
      "div",
      { className: "ta-row" },
      el(
        "div",
        { className: "ta-row-text" },
        el("label", { className: "ta-row-title", for: id }, title),
        subtitle ? el("span", { className: "ta-row-sub" }, subtitle) : null
      ),
      el(
        "label",
        { className: "ta-switch", for: id },
        input,
        el("span", { className: "ta-switch-track" }, el("span", { className: "ta-switch-thumb" }))
      )
    );
    return { row, input };
  }
  function createInputRow({ id, label, type = "text", placeholder = "", value = "", onCommit, toggleReveal = false }) {
    const input = el("input", {
      id,
      className: toggleReveal ? "ta-input has-action" : "ta-input",
      type,
      placeholder,
      value,
      spellcheck: "false",
      autocomplete: "off",
      onInput: (event) => onCommit(event.target.value),
      onChange: (event) => onCommit(event.target.value)
    });
    let revealBtn = null;
    if (toggleReveal) {
      let revealed = false;
      revealBtn = el(
        "button",
        {
          type: "button",
          className: "ta-input-action",
          title: "Show / Hide API Key",
          onClick: () => {
            revealed = !revealed;
            input.type = revealed ? "text" : "password";
            revealBtn.replaceChildren(createIcon(revealed ? ICONS.eyeOff : ICONS.eye, { size: 14 }));
          }
        },
        createIcon(ICONS.eye, { size: 14 })
      );
    }
    const row = el(
      "div",
      { className: "ta-field-row" },
      el("label", { className: "ta-field-label", for: id }, label),
      el("div", { className: "ta-input-wrap" }, input, revealBtn)
    );
    return { row, input };
  }
  function createSectionLabel(text) {
    return el("div", { className: "ta-section-label" }, text);
  }

  // src/ui/LiquidGlassUI.js
  var HOST_ID = "twitch-adblock-ui-host";
  var COSMETIC_STYLE_ID = "twitch-adblock-cosmetic-css";
  var QUALITY_OPTIONS = ["chunked", "1080p60", "720p60", "480p30", "160p30", "auto"];
  function formatStageLabel(activeStage) {
    switch (activeStage) {
      case "stage-1-proxy":
        return "Proxy Active";
      case "stage-2-waterfall":
        return "Waterfall";
      case "stage-3-strict":
        return "Strict Filter";
      case "stage-3-muted":
        return "Muted Fallback";
      default:
        return "Idle";
    }
  }
  function formatProxyHealth(proxyStatus) {
    switch (proxyStatus) {
      case "ok":
        return { label: "Connected", tone: "ok" };
      case "fallback":
        return { label: "Fallback", tone: "warn" };
      default:
        return { label: "Disabled", tone: "muted" };
    }
  }
  var LiquidGlassUI = class {
    constructor(bridge) {
      this.bridge = bridge;
      this.isOpen = false;
      this.isDragging = false;
      this.prevIsAdActive = false;
      this.host = null;
      this.shadow = null;
      this.refs = {};
      this.unsubscribe = null;
      this.observer = null;
      this.copyResetTimer = null;
      this.adToastTimer = null;
      this.globalListenersBound = false;
      this.pendingDomAttach = null;
      this.onFullscreenChange = () => {
        this.#syncMountParent();
        if (this.refs.toast?.classList.contains("is-visible")) {
          this.#positionToast();
        }
      };
      this.onResize = () => {
        if (this.refs.toast?.classList.contains("is-visible")) {
          this.#positionToast();
        }
        if (!this.refs.root || this.isDragging) return;
        const { pillRight, pillBottom } = this.bridge.getState().config;
        const clamped = this.#clampPillPosition(pillRight, pillBottom);
        this.refs.root.style.right = `${clamped.right}px`;
        this.refs.root.style.bottom = `${clamped.bottom}px`;
        this.#updatePanelMaxHeight(clamped.bottom);
      };
      this.onKeyDown = (event) => {
        if (event.key === "Escape" && this.isOpen) {
          this.#setOpen(false);
        }
      };
    }
    mount() {
      if (typeof document === "undefined") return;
      this.#ensureCosmeticStyles();
      const attach = () => {
        this.pendingDomAttach = null;
        if (!document.body) return;
        const existing = document.getElementById(HOST_ID);
        if (existing && existing !== this.host) return;
        if (!this.host) {
          this.#buildTree();
        }
        this.#syncMountParent();
        this.#renderState(this.bridge.getState());
        this.#watchSpaRemovals();
        this.#bindGlobalListeners();
      };
      if (document.body) {
        attach();
      } else if (!this.pendingDomAttach) {
        this.pendingDomAttach = attach;
        document.addEventListener("DOMContentLoaded", attach, { once: true });
      }
    }
    destroy({ removeHost = true } = {}) {
      if (typeof document !== "undefined") {
        if (this.pendingDomAttach) {
          document.removeEventListener("DOMContentLoaded", this.pendingDomAttach);
          this.pendingDomAttach = null;
        }
        if (this.globalListenersBound) {
          document.removeEventListener("keydown", this.onKeyDown);
          document.removeEventListener("fullscreenchange", this.onFullscreenChange);
          document.removeEventListener("webkitfullscreenchange", this.onFullscreenChange);
          window.removeEventListener("resize", this.onResize);
          window.visualViewport?.removeEventListener("resize", this.onResize);
          this.globalListenersBound = false;
        }
      }
      if (this.observer) {
        this.observer.disconnect();
        this.observer = null;
      }
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.#clearTimers();
      if (removeHost && this.host) {
        this.host.remove();
        this.host = null;
        this.shadow = null;
        this.refs = {};
      }
      if (removeHost && typeof document !== "undefined") {
        document.getElementById(COSMETIC_STYLE_ID)?.remove();
      }
    }
    #ensureCosmeticStyles() {
      if (document.getElementById(COSMETIC_STYLE_ID)) return;
      const style = document.createElement("style");
      style.id = COSMETIC_STYLE_ID;
      style.textContent = PAGE_COSMETIC_STYLES;
      (document.head || document.documentElement)?.appendChild(style);
    }
    #getMountContainer() {
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      if (fsEl && fsEl.nodeType === 1) {
        return fsEl.tagName === "VIDEO" ? fsEl.parentElement || document.body : fsEl;
      }
      return document.body;
    }
    #syncMountParent() {
      if (!this.host) return;
      const target = this.#getMountContainer();
      if (!target) return;
      if (this.host.parentElement !== target) {
        target.appendChild(this.host);
      }
    }
    #watchSpaRemovals() {
      if (this.observer || !document.body) return;
      this.observer = new MutationObserver(() => {
        if (!this.host) return;
        const target = this.#getMountContainer();
        if (target && (!this.host.isConnected || this.host.parentElement !== target)) {
          target.appendChild(this.host);
        }
      });
      this.observer.observe(document.body, { childList: true });
    }
    #bindGlobalListeners() {
      if (this.globalListenersBound) return;
      document.addEventListener("keydown", this.onKeyDown);
      document.addEventListener("fullscreenchange", this.onFullscreenChange);
      document.addEventListener("webkitfullscreenchange", this.onFullscreenChange);
      window.addEventListener("resize", this.onResize);
      window.visualViewport?.addEventListener("resize", this.onResize);
      this.globalListenersBound = true;
    }
    #getViewportSize() {
      const vv = window.visualViewport;
      return {
        width: vv?.width || window.innerWidth,
        height: vv?.height || window.innerHeight
      };
    }
    #clampPillPosition(right, bottom) {
      const { width, height } = this.#getViewportSize();
      const maxRight = Math.max(12, width - 140);
      const maxBottom = Math.max(12, height - 60);
      return {
        right: Math.min(Math.max(12, Math.round(right)), maxRight),
        bottom: Math.min(Math.max(12, Math.round(bottom)), maxBottom)
      };
    }
    #updatePanelMaxHeight(bottomOffset) {
      if (!this.refs.panel) return;
      const { height } = this.#getViewportSize();
      const maxHeight = Math.max(120, Math.floor(height - bottomOffset - 68));
      this.refs.panel.style.maxHeight = `${maxHeight}px`;
    }
    /**
     * Anchors the live ad-status toast inside the upper-left corner of the active <video>
     * player when visible, falling back to (68px, 24px) if no player rect is available.
     */
    #positionToast() {
      const toast = this.refs.toast;
      if (!toast) return;
      let top = 68;
      let left = 24;
      const video = document.querySelector("video");
      if (video) {
        const rect = video.getBoundingClientRect();
        if (rect.width >= 160 && rect.height >= 90) {
          top = Math.round(rect.top + 16);
          left = Math.round(rect.left + 16);
        }
      }
      const toastWidth = toast.offsetWidth || 240;
      const toastHeight = toast.offsetHeight || 36;
      const clampedTop = Math.min(Math.max(12, top), Math.max(12, window.innerHeight - toastHeight - 12));
      const clampedLeft = Math.min(Math.max(12, left), Math.max(12, window.innerWidth - toastWidth - 12));
      toast.style.top = `${clampedTop}px`;
      toast.style.left = `${clampedLeft}px`;
      toast.style.maxWidth = `${Math.max(160, window.innerWidth - clampedLeft - 12)}px`;
    }
    #clearTimers() {
      if (this.copyResetTimer !== null) {
        clearTimeout(this.copyResetTimer);
        this.copyResetTimer = null;
      }
      if (this.adToastTimer !== null) {
        clearTimeout(this.adToastTimer);
        this.adToastTimer = null;
      }
    }
    #buildTree() {
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.#clearTimers();
      if (this.host) {
        this.host.remove();
        this.host = null;
      }
      this.host = document.createElement("div");
      this.host.id = HOST_ID;
      this.shadow = this.host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = LIQUID_GLASS_STYLES;
      const initial = this.bridge.getState();
      const pillDot = el("span", { className: "ta-pill-dot" });
      const pillCount = el("span", { className: "ta-pill-count" }, "0");
      const pill = el(
        "button",
        {
          type: "button",
          className: "ta-pill",
          title: "Toggle Twitch Adblock Control Center"
        },
        pillDot,
        createIcon(ICONS.shield, { size: 15, className: "ta-pill-icon" }),
        el("span", { className: "ta-pill-label" }, "Adblock"),
        pillCount
      );
      const closeBtn = el(
        "button",
        {
          type: "button",
          className: "ta-close-btn",
          title: "Close",
          onClick: () => this.#setOpen(false)
        },
        createIcon(ICONS.close, { size: 14 })
      );
      const header = el(
        "div",
        { className: "ta-header" },
        el(
          "div",
          { className: "ta-title-wrap" },
          createIcon(ICONS.shield, { size: 17 }),
          el("span", { className: "ta-title" }, "Twitch Adblock"),
          el("span", { className: "ta-version-pill" }, `v${this.bridge.version}`)
        ),
        closeBtn
      );
      const stageDot = el("span", { className: "ta-badge-dot" });
      const stageValue = el("span", {}, "Idle");
      const proxyDot = el("span", { className: "ta-badge-dot" });
      const proxyValue = el("span", {}, "Disabled");
      const adDot = el("span", { className: "ta-badge-dot" });
      const adValue = el("span", {}, "Live Clean");
      const blockedValue = el("span", {}, "0");
      const telemetryCard = el(
        "div",
        { className: "ta-card" },
        el(
          "div",
          { className: "ta-telemetry" },
          el(
            "div",
            { className: "ta-metric" },
            el("span", { className: "ta-metric-label" }, "Pipeline Stage"),
            el("div", { className: "ta-metric-value" }, stageDot, stageValue)
          ),
          el(
            "div",
            { className: "ta-metric" },
            el("span", { className: "ta-metric-label" }, "Manifest Proxy"),
            el("div", { className: "ta-metric-value" }, proxyDot, proxyValue)
          ),
          el(
            "div",
            { className: "ta-metric" },
            el("span", { className: "ta-metric-label" }, "Stream State"),
            el("div", { className: "ta-metric-value" }, adDot, adValue)
          ),
          el(
            "div",
            { className: "ta-metric" },
            el("span", { className: "ta-metric-label" }, "Ads Blocked"),
            el("div", { className: "ta-metric-value" }, blockedValue)
          )
        )
      );
      const enabledToggle = createToggleRow({
        id: "ta-enabled",
        title: "Enable Adblock",
        subtitle: "Master protection across all Twitch players",
        checked: initial.config.enabled,
        onChange: (val) => this.bridge.updateConfig({ enabled: val })
      });
      const masterCard = el("div", { className: "ta-card" }, enabledToggle.row);
      const useProxyToggle = createToggleRow({
        id: "ta-use-proxy",
        title: "Use Manifest Proxy",
        subtitle: "Stage 1 clean master playlist with auto-fallback",
        checked: initial.config.useProxy,
        onChange: (val) => this.bridge.updateConfig({ useProxy: val })
      });
      const proxyUrlInput = createInputRow({
        id: "ta-proxy-url",
        label: "Backend Proxy URL",
        type: "url",
        placeholder: "https://proxy.example.com",
        value: initial.config.proxyUrl,
        onCommit: (val) => this.bridge.updateConfig({ proxyUrl: val })
      });
      const proxyApiKeyInput = createInputRow({
        id: "ta-proxy-key",
        label: "API Key",
        type: "password",
        placeholder: "Optional X-Api-Key",
        value: initial.config.proxyApiKey,
        toggleReveal: true,
        onCommit: (val) => this.bridge.updateConfig({ proxyApiKey: val })
      });
      const proxyCard = el(
        "div",
        { className: "ta-card" },
        useProxyToggle.row,
        proxyUrlInput.row,
        proxyApiKeyInput.row
      );
      const qualityLockToggle = createToggleRow({
        id: "ta-quality-lock",
        title: "Background Quality Forcelock",
        subtitle: "Prevent quality drop when tab is hidden",
        checked: initial.config.qualityForcelock,
        onChange: (val) => this.bridge.updateConfig({ qualityForcelock: val })
      });
      const qualityButtons = QUALITY_OPTIONS.map(
        (quality) => el(
          "button",
          {
            type: "button",
            className: "ta-quality-pill",
            dataset: { quality },
            onClick: () => this.bridge.updateConfig({ preferredQuality: quality })
          },
          quality === "chunked" ? "Source" : quality
        )
      );
      const qualityRow = el(
        "div",
        { className: "ta-field-row" },
        el("span", { className: "ta-field-label" }, "Preferred Quality"),
        el("div", { className: "ta-quality-grid" }, ...qualityButtons)
      );
      const allow2kToggle = createToggleRow({
        id: "ta-allow-2k",
        title: "Allow 2K / HEVC / AV1",
        subtitle: "Disable to force H.264 against Error #4000",
        checked: initial.config.allow2kHevc,
        onChange: (val) => this.bridge.updateConfig({ allow2kHevc: val })
      });
      const strictModeToggle = createToggleRow({
        id: "ta-strict-mode",
        title: "Strict Segment Filter",
        subtitle: "Strip unswapped ad segments & tracking",
        checked: initial.config.strictMode,
        onChange: (val) => this.bridge.updateConfig({ strictMode: val })
      });
      const noBackupButtons = [
        { value: "strict", label: "Strict Strip" },
        { value: "mute-keep", label: "Mute & Keep" }
      ].map(
        ({ value, label }) => el(
          "button",
          {
            type: "button",
            className: "ta-seg-btn",
            dataset: { mode: value },
            onClick: () => this.bridge.updateConfig({ noBackupMode: value })
          },
          label
        )
      );
      const noBackupRow = el(
        "div",
        { className: "ta-field-row" },
        el("span", { className: "ta-field-label" }, "No-Backup Fallback"),
        el("div", { className: "ta-segmented" }, ...noBackupButtons)
      );
      const autoMuteToggle = createToggleRow({
        id: "ta-auto-mute",
        title: "Auto-Mute During Ads",
        subtitle: "Silence player audio during active ad breaks",
        checked: initial.config.autoMuteAds,
        onChange: (val) => this.bridge.updateConfig({ autoMuteAds: val })
      });
      const playbackCard = el(
        "div",
        { className: "ta-card" },
        qualityLockToggle.row,
        qualityRow,
        allow2kToggle.row,
        strictModeToggle.row,
        noBackupRow,
        autoMuteToggle.row
      );
      const debugToggle = createToggleRow({
        id: "ta-debug-logging",
        title: "Debug Logging",
        subtitle: "Record verbose pipeline diagnostics",
        checked: initial.config.debugLogging,
        onChange: (val) => this.bridge.updateConfig({ debugLogging: val })
      });
      const copyLogsBtn = el(
        "button",
        {
          type: "button",
          className: "ta-btn",
          onClick: () => this.#copyLogs()
        },
        createIcon(ICONS.copy, { size: 13 }),
        el("span", {}, "Copy Debug Logs")
      );
      const clearLogsBtn = el(
        "button",
        {
          type: "button",
          className: "ta-btn",
          onClick: () => this.bridge.clearLogs()
        },
        createIcon(ICONS.trash, { size: 13 }),
        el("span", {}, "Clear Logs")
      );
      const resetBtn = el(
        "button",
        {
          type: "button",
          className: "ta-btn ta-btn-destructive",
          onClick: () => this.bridge.resetConfig()
        },
        createIcon(ICONS.reset, { size: 13 }),
        el("span", {}, "Reset to Defaults")
      );
      const diagnosticsCard = el(
        "div",
        { className: "ta-card" },
        debugToggle.row,
        el("div", { className: "ta-actions" }, copyLogsBtn, clearLogsBtn, resetBtn)
      );
      const panel = el(
        "section",
        { className: "ta-panel", role: "dialog", "aria-label": "Twitch Adblock Settings" },
        header,
        el(
          "div",
          { className: "ta-scroll" },
          telemetryCard,
          masterCard,
          createSectionLabel("Manifest Proxy"),
          proxyCard,
          createSectionLabel("Playback & Quality"),
          playbackCard,
          createSectionLabel("Diagnostics"),
          diagnosticsCard
        )
      );
      const toastDot = el("span", { className: "ta-toast-dot" });
      const toastText = el("span", {}, "Blocking Ads");
      const toast = el(
        "div",
        { className: "ta-toast", role: "status", "aria-live": "polite" },
        toastDot,
        createIcon(ICONS.shield, { size: 14 }),
        toastText
      );
      const root = el("div", { className: "ta-root" }, panel, pill);
      this.shadow.append(style, toast, root);
      this.refs = {
        root,
        toast,
        toastDot,
        toastText,
        panel,
        pill,
        pillDot,
        pillCount,
        stageDot,
        stageValue,
        proxyDot,
        proxyValue,
        adDot,
        adValue,
        blockedValue,
        enabledInput: enabledToggle.input,
        useProxyInput: useProxyToggle.input,
        proxyUrlInput: proxyUrlInput.input,
        proxyApiKeyInput: proxyApiKeyInput.input,
        qualityLockInput: qualityLockToggle.input,
        qualityButtons,
        allow2kInput: allow2kToggle.input,
        strictModeInput: strictModeToggle.input,
        noBackupButtons,
        autoMuteInput: autoMuteToggle.input,
        debugInput: debugToggle.input,
        copyLogsBtn
      };
      this.#bindPillDragAndToggle(pill, root);
      this.unsubscribe = this.bridge.subscribe((state) => this.#renderState(state));
    }
    #setOpen(open) {
      this.isOpen = open;
      this.refs.panel.classList.toggle("is-open", open);
    }
    #bindPillDragAndToggle(pill, root) {
      let moved = false;
      let startX = 0;
      let startY = 0;
      let startRight = 20;
      let startBottom = 20;
      let currentRight = 20;
      let currentBottom = 20;
      pill.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        this.isDragging = true;
        moved = false;
        startX = event.clientX;
        startY = event.clientY;
        const rect = root.getBoundingClientRect();
        startRight = Math.max(12, window.innerWidth - rect.right);
        startBottom = Math.max(12, window.innerHeight - rect.bottom);
        currentRight = startRight;
        currentBottom = startBottom;
        pill.setPointerCapture(event.pointerId);
      });
      pill.addEventListener("pointermove", (event) => {
        if (!this.isDragging) return;
        const dx = event.clientX - startX;
        const dy = event.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 5) {
          moved = true;
        }
        if (!moved) return;
        const clamped = this.#clampPillPosition(startRight - dx, startBottom - dy);
        currentRight = clamped.right;
        currentBottom = clamped.bottom;
        root.style.right = `${currentRight}px`;
        root.style.bottom = `${currentBottom}px`;
        this.#updatePanelMaxHeight(currentBottom);
      });
      const endDrag = (event) => {
        if (!this.isDragging) return;
        this.isDragging = false;
        if (pill.hasPointerCapture(event.pointerId)) {
          pill.releasePointerCapture(event.pointerId);
        }
        if (moved) {
          this.bridge.updateConfig({
            pillRight: currentRight,
            pillBottom: currentBottom
          });
        } else {
          this.#setOpen(!this.isOpen);
        }
      };
      pill.addEventListener("pointerup", endDrag);
      pill.addEventListener("pointercancel", endDrag);
    }
    async #copyLogs() {
      const text = this.bridge.exportLogs() || "No log entries recorded yet.";
      try {
        await navigator.clipboard.writeText(text);
        this.#flashCopySuccess();
      } catch {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
        this.#flashCopySuccess();
      }
    }
    #flashCopySuccess() {
      const btn = this.refs.copyLogsBtn;
      btn.classList.add("is-success");
      btn.replaceChildren(createIcon(ICONS.check, { size: 13 }), el("span", {}, "Copied!"));
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = setTimeout(() => {
        btn.classList.remove("is-success");
        btn.replaceChildren(createIcon(ICONS.copy, { size: 13 }), el("span", {}, "Copy Debug Logs"));
      }, 1800);
    }
    #renderState(state) {
      if (!this.refs.panel) return;
      const { config, status } = state;
      if (!config.enabled) {
        this.refs.pillDot.dataset.state = "disabled";
      } else if (status.isAdActive) {
        this.refs.pillDot.dataset.state = "ad";
      } else if (status.proxyStatus === "fallback") {
        this.refs.pillDot.dataset.state = "fallback";
      } else {
        this.refs.pillDot.dataset.state = "ok";
      }
      this.refs.pillCount.textContent = String(status.adsBlockedCount);
      this.refs.stageValue.textContent = formatStageLabel(status.activeStage);
      this.refs.stageDot.dataset.tone = status.activeStage === "idle" ? "muted" : status.activeStage === "stage-1-proxy" ? "accent" : "ok";
      const proxyInfo = formatProxyHealth(status.proxyStatus);
      this.refs.proxyValue.textContent = proxyInfo.label;
      this.refs.proxyDot.dataset.tone = proxyInfo.tone;
      this.refs.adValue.textContent = status.isAdActive ? "Ad Break" : "Live Clean";
      this.refs.adDot.dataset.tone = status.isAdActive ? "warn" : "ok";
      this.refs.blockedValue.textContent = String(status.adsBlockedCount);
      this.refs.enabledInput.checked = config.enabled;
      this.refs.useProxyInput.checked = config.useProxy;
      this.refs.qualityLockInput.checked = config.qualityForcelock;
      this.refs.allow2kInput.checked = config.allow2kHevc;
      this.refs.strictModeInput.checked = config.strictMode;
      this.refs.autoMuteInput.checked = config.autoMuteAds;
      this.refs.debugInput.checked = config.debugLogging;
      if (this.shadow.activeElement !== this.refs.proxyUrlInput) {
        this.refs.proxyUrlInput.value = config.proxyUrl;
      }
      if (this.shadow.activeElement !== this.refs.proxyApiKeyInput) {
        this.refs.proxyApiKeyInput.value = config.proxyApiKey;
      }
      for (const btn of this.refs.qualityButtons) {
        btn.classList.toggle("is-active", btn.dataset.quality === config.preferredQuality);
      }
      for (const btn of this.refs.noBackupButtons) {
        btn.classList.toggle("is-active", btn.dataset.mode === config.noBackupMode);
      }
      if (!this.isDragging) {
        const clamped = this.#clampPillPosition(config.pillRight, config.pillBottom);
        this.refs.root.style.right = `${clamped.right}px`;
        this.refs.root.style.bottom = `${clamped.bottom}px`;
        this.#updatePanelMaxHeight(clamped.bottom);
      }
      const isAdActive = Boolean(status.isAdActive);
      if (isAdActive) {
        if (this.adToastTimer !== null) {
          clearTimeout(this.adToastTimer);
          this.adToastTimer = null;
        }
        const stageLabel = formatStageLabel(status.activeStage);
        const profileSuffix = status.activeProfile ? ` (${status.activeProfile})` : "";
        this.refs.toastDot.dataset.tone = "blocking";
        this.refs.toastText.textContent = stageLabel === "Idle" ? "Blocking Ads" : `Blocking Ads \xB7 ${stageLabel}${profileSuffix}`;
        this.#positionToast();
        this.refs.toast.classList.add("is-visible");
      } else if (this.prevIsAdActive) {
        if (this.adToastTimer !== null) {
          clearTimeout(this.adToastTimer);
        }
        this.refs.toastDot.dataset.tone = "clean";
        this.refs.toastText.textContent = "Ad Break Finished \xB7 Stream Clean";
        this.#positionToast();
        this.refs.toast.classList.add("is-visible");
        this.adToastTimer = setTimeout(() => {
          this.refs.toast?.classList.remove("is-visible");
          this.adToastTimer = null;
        }, 3e3);
      }
      this.prevIsAdActive = isAdActive;
    }
  };
  function mountLiquidGlassUI(bridge) {
    const ui = new LiquidGlassUI(bridge);
    ui.mount();
    return ui;
  }

  // src/main.js
  var pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
  var configStore = new ConfigStore();
  var logger = new Logger({
    maxEntries: 300,
    isDebugEnabled: () => configStore.get().debugLogging
  });
  var nativeFetch = pageWindow.fetch.bind(pageWindow);
  var engine = new AdblockEngine({ configStore, logger, nativeFetch });
  var qualityLock = new QualityLock({ logger });
  var initialConfig = configStore.get();
  qualityLock.setEnabled(initialConfig.enabled && initialConfig.qualityForcelock);
  configStore.subscribe((nextConfig) => {
    qualityLock.setEnabled(nextConfig.enabled && nextConfig.qualityForcelock);
  });
  installHooks({ pageWindow, configStore, engine, logger });
  var bridgeListeners = /* @__PURE__ */ new Set();
  function notifyBridge() {
    const snapshot = getBridgeState();
    for (const listener of bridgeListeners) {
      try {
        listener(snapshot);
      } catch {
      }
    }
  }
  function getBridgeState() {
    return {
      version: "2.0.2",
      config: configStore.get(),
      status: engine.getStatus()
    };
  }
  configStore.subscribe(notifyBridge);
  engine.subscribeStatus(notifyBridge);
  pageWindow.__TWITCH_ADBLOCK__ = Object.freeze({
    version: "2.0.2",
    getState: getBridgeState,
    updateConfig: (patch) => configStore.update(patch),
    resetConfig: () => configStore.reset(),
    subscribe: (listener) => {
      bridgeListeners.add(listener);
      return () => bridgeListeners.delete(listener);
    },
    getLogs: () => logger.getEntries(),
    exportLogs: () => logger.exportText(),
    clearLogs: () => logger.clear()
  });
  mountLiquidGlassUI(pageWindow.__TWITCH_ADBLOCK__);
  logger.info("Core", "Twitch Adblock v2.0.2 core and UI initialized");
})();
